#!/usr/bin/env node
/**
 * Re-sync a fixed list of jobs to SAP with the same code path as the portal's
 * "Sync to SAP" and the hourly cron: runBatchSync() → syncJobToSAP() per job.
 * Use it when the jobs to re-sync are known by number (e.g. jobs whose
 * @API_JOB_SCHEDULE rows carry an outdated technician code) and a date-range
 * sync would be too broad or the picker cannot select them.
 *
 *   node --env-file=.env.local scripts/resync-jobs-from-list.mjs <file>                # dry run, no writes
 *   node --env-file=.env.local scripts/resync-jobs-from-list.mjs <file> --backup-only  # save a copy, no sync
 *   node --env-file=.env.local scripts/resync-jobs-from-list.mjs <file> --apply        # back up, then sync to SAP
 *
 * <file>: job numbers separated by commas, spaces or new lines. Lines starting
 * with "#" and month headings such as "October 2026 (428)" are ignored.
 *
 * SAP is logged in with the SAP_B1_* user from the env file, like the cron, with
 * a fresh session per chunk. Before each chunk is synced, --apply saves what the
 * sync can overwrite (portal job + technician rows, SAP activity, SCL5 line,
 * @API_JOB_SCHEDULE rows) to backups/job-resync/<file>-<timestamp>.jsonl, one
 * JSON line per job. If a read fails, the run stops before that chunk.
 *
 * Each job writes one JOB_SYNC_SAP audit entry ("Job Sync Script"). The portal
 * counts a job as synced once its Activity is updated, even if the schedule or
 * service call step after it failed; this script lists those as partial. Failed,
 * partial and not-run job numbers are written next to the input file as
 * <file>.failed.txt so they can be passed back in. Avoid running it alongside a
 * bulk portal sync: parallel schedule writes deadlock in SAP (-2038). Deadlocks
 * are retried, and a job whose schedule write still fails is listed as partial.
 */

import { registerHooks } from 'node:module';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// App modules import each other without extensions (resolved by Next.js).
// Retry those specifiers the way Next does so this script can load them.
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      if (err?.code !== 'ERR_MODULE_NOT_FOUND' && err?.code !== 'ERR_UNSUPPORTED_DIR_IMPORT') throw err;
      const isRelative = specifier.startsWith('./') || specifier.startsWith('../');
      const firstSegment = specifier.split('/')[0];
      const isProjectBare = !isRelative && existsSync(path.join(ROOT, firstSegment));
      if (!isRelative && !isProjectBare) throw err;
      const base = isRelative ? new URL(specifier, context.parentURL) : pathToFileURL(path.join(ROOT, specifier));
      for (const suffix of ['.js', '.mjs', '/index.js']) {
        const candidate = new URL(base.href + suffix);
        if (existsSync(fileURLToPath(candidate))) return nextResolve(candidate.href, context);
      }
      throw err;
    }
  },
});

const USAGE = 'Usage: node --env-file=.env.local scripts/resync-jobs-from-list.mjs <file> [--backup-only | --apply]';
const CHUNK_SIZE = 25; // same as the portal's client-driven sync chunks
const JOB_NUMBER_RE = /^\d{4}-\d{6}(-\d{3})?$/;
const LOOKUP_BATCH = 200;
const LOGOUT_TIMEOUT_MS = 10000;
const SYNC_SOURCE = 'cron'; // AUDIT_SOURCE.CRON: server-side run with the env SAP user
const AUDIT_USER_NAME = 'Job Sync Script';

function parseArgs(argv) {
  const args = argv.slice(2);
  const file = args.find((a) => !a.startsWith('--'));
  return { file, apply: args.includes('--apply'), backupOnly: args.includes('--backup-only') };
}

/** SAP errors are multi-line JSON; keep console lines readable. */
function shorten(message) {
  return String(message ?? '').replace(/\s+/g, ' ').slice(0, 300);
}

function readJobNumbers(file) {
  const tokens = readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join(' ')
    .split(/[\s,]+/)
    .map((t) => t.trim())
    .filter(Boolean);
  return {
    jobNumbers: [...new Set(tokens.filter((t) => JOB_NUMBER_RE.test(t)))],
    // Starts like a job number but isn't one (typo, cut off): report instead of dropping silently.
    malformed: tokens.filter((t) => /^\d{4}-\d/.test(t) && !JOB_NUMBER_RE.test(t)),
  };
}

function describeTargets() {
  const supabaseRef = (process.env.NEXT_PUBLIC_SUPABASE_URL || '').match(/\/\/([a-z0-9]+)\./)?.[1] || '(not set)';
  return {
    supabaseRef,
    sapCompanyDb: process.env.SAP_B1_COMPANY_DB || '(not set)',
    sapBaseUrl: process.env.SAP_SERVICE_LAYER_BASE_URL || '(not set)',
  };
}

async function resolveJobs(supabase, jobNumbers) {
  const rows = [];
  for (let i = 0; i < jobNumbers.length; i += LOOKUP_BATCH) {
    const { data, error } = await supabase
      .from('jobs')
      .select('id, job_number, deleted_at, sap_activity_id')
      .in('job_number', jobNumbers.slice(i, i + LOOKUP_BATCH));
    if (error) throw new Error(`Job lookup failed: ${error.message}`);
    rows.push(...data);
  }
  // If a number has more than one row, the live one wins over a deleted one.
  const byNumber = new Map();
  for (const r of rows) {
    if (!byNumber.has(r.job_number) || !r.deleted_at) byNumber.set(r.job_number, r);
  }
  const found = [...byNumber.values()];
  const missing = jobNumbers.filter((n) => !byNumber.has(n));
  const deleted = found.filter((r) => r.deleted_at).map((r) => r.job_number);
  const notInSap = found.filter((r) => !r.deleted_at && !r.sap_activity_id).map((r) => r.job_number);
  // Keep the input order so progress matches the list the user reviewed.
  const jobs = jobNumbers
    .map((n) => byNumber.get(n))
    .filter((r) => r && !r.deleted_at)
    .map((r) => ({ id: r.id, job_number: r.job_number }));
  return { jobs, missing, deleted, notInSap };
}

/** GET through the app's SAP client (timeouts, retries); null on 404 (deleted in SAP). */
async function sapGet(sapService, sessionCookies, resource) {
  try {
    return await sapService.makeRequest(resource, { quiet: true }, sessionCookies);
  } catch (err) {
    if (/SAP API Error: 404\b/.test(err?.message || '')) return null;
    throw err;
  }
}

/** Best effort: an open session only lingers until SAP's idle timeout. */
async function sapLogout(sapService, sessionCookies) {
  await sapService
    .makeRequest('Logout', { method: 'POST', maxRetries: 0, quiet: true, timeout: LOGOUT_TIMEOUT_MS }, sessionCookies)
    .catch(() => {});
}

/**
 * Everything a re-sync can overwrite for one job, read just before it is synced:
 * the portal job + technician rows, the SAP activity, the job's SCL5 line and the
 * @API_JOB_SCHEDULE rows the sync itself looks up.
 */
async function snapshotJob({ supabase, sapService, sessionCookies, scheduleLookupPath }, job) {
  const { data: portalJob, error } = await supabase
    .from('jobs')
    .select('*, technician_jobs(*), service_call:service_call_id(id, call_number)')
    .eq('id', job.id)
    .single();
  if (error) throw new Error(`Portal read failed for ${job.job_number}: ${error.message}`);

  const activityId = portalJob.sap_activity_id;
  const callNumber = portalJob.service_call?.call_number;
  const get = (resource) => sapGet(sapService, sessionCookies, resource);

  const [activity, serviceCall, schedule] = await Promise.all([
    activityId ? get(`Activities(${activityId})`) : null,
    /^\d+$/.test(String(callNumber ?? ''))
      ? get(`ServiceCalls(${callNumber})?$select=ServiceCallID,CustomerCode,ServiceCallActivities`)
      : null,
    get(scheduleLookupPath(job.job_number, activityId)),
  ]);

  const scl5Line =
    serviceCall?.ServiceCallActivities?.find((line) => String(line.ActivityCode) === String(activityId)) ?? null;

  return {
    job_number: job.job_number,
    job_id: job.id,
    captured_at: new Date().toISOString(),
    portal: { job: portalJob },
    sap: {
      activity,
      service_call: serviceCall ? { ServiceCallID: serviceCall.ServiceCallID, CustomerCode: serviceCall.CustomerCode } : null,
      scl5_line: scl5Line,
      api_job_schedule: schedule?.value ?? [],
    },
  };
}

/**
 * Error of a step that failed after the Activity update, or null. syncJobToSAP
 * still reports success then; for this re-sync the schedule rows are the point.
 */
function followUpError(result) {
  const errors = [];
  const schedule = result?.incentiveResult?.schedule;
  if (schedule && schedule.ok === false) {
    errors.push(`schedule rows not updated: ${schedule.error || schedule.reason || 'unknown error'}`);
  }
  const serviceCall = result?.serviceCall;
  if (serviceCall && serviceCall.ok === false && !serviceCall.skipped) {
    errors.push(`service call line not updated: ${serviceCall.error || serviceCall.reason || 'unknown error'}`);
  }
  return errors.length ? errors.join('; ') : null;
}

async function main() {
  const { file, apply, backupOnly } = parseArgs(process.argv);
  if (apply && backupOnly) {
    console.error('Use either --apply or --backup-only, not both.');
    process.exit(1);
  }
  if (!file) {
    console.error(USAGE);
    process.exit(1);
  }

  const { jobNumbers, malformed } = readJobNumbers(file);
  if (!jobNumbers.length) {
    console.error(`No job numbers found in ${file}`);
    process.exit(1);
  }

  const { getSupabaseAdmin } = await import('../lib/supabase/server.js');
  const supabase = getSupabaseAdmin();
  const targets = describeTargets();
  const { jobs, missing, deleted, notInSap } = await resolveJobs(supabase, jobNumbers);

  console.log(`Supabase project : ${targets.supabaseRef}`);
  console.log(`SAP company DB   : ${targets.sapCompanyDb} (${targets.sapBaseUrl})`);
  console.log(`Job numbers read : ${jobNumbers.length}`);
  if (malformed.length) console.log(`Malformed, skip  : ${malformed.length} ${malformed.join(', ')}`);
  console.log(`To sync          : ${jobs.length}`);
  if (missing.length) console.log(`Not in portal    : ${missing.length} ${missing.join(', ')}`);
  if (deleted.length) console.log(`Deleted, skipped : ${deleted.length} ${deleted.join(', ')}`);
  if (notInSap.length) console.log(`Never synced     : ${notInSap.length} (will be created in SAP) ${notInSap.join(', ')}`);

  if (!apply && !backupOnly) {
    console.log('\nDry run only. Add --backup-only to save a copy, or --apply to back up and sync.');
    return;
  }

  const { default: sapService, loginSessionCookiesFromEnvironment } = await import('../lib/services/sapService.js');
  const { runBatchSync, SYNC_CONCURRENCY } = await import('../lib/jobs/syncJobsBatch.js');
  const { logJobSyncResult } = await import('../lib/services/auditLog.js');
  const { buildApiJobScheduleLookupEndpoint, buildJobScheduleCode, getApiJobScheduleEntityName } = await import(
    '../lib/services/sapJobIncentivePush.js'
  );
  // The same lookup upsertApiJobScheduleRow runs before it writes: Name = <job>__<activity> or U_JobNo = <job>.
  const scheduleLookupPath = (jobNumber, activityId) =>
    buildApiJobScheduleLookupEndpoint(getApiJobScheduleEntityName(), {
      name: buildJobScheduleCode(jobNumber, activityId),
      jobNo: jobNumber,
    });

  const failed = []; // sync failed, or never ran
  const partial = []; // synced, but a step after the Activity update failed
  const processedIds = new Set();
  let synced = 0;

  // Called once per job that ran, whatever the outcome; all counting happens here.
  const onAudit = (row, result) => {
    processedIds.add(row.id);
    if (!result.success) {
      failed.push({ job_number: row.job_number, error: result.error || 'Unknown error' });
      console.log(`  FAILED ${row.job_number}: ${shorten(result.error || 'Unknown error')}`);
    } else {
      synced++;
      const stepError = followUpError(result);
      if (stepError) {
        partial.push({ job_number: row.job_number, error: stepError });
        console.log(`  PARTIAL ${row.job_number}: ${shorten(stepError)}`);
      }
    }
    logJobSyncResult({
      req: null,
      jobId: row.id,
      jobNumber: result.job_number ?? row.job_number,
      result,
      source: SYNC_SOURCE,
      userName: AUDIT_USER_NAME,
    });
  };

  const started = Date.now();
  const chunkCount = Math.ceil(jobs.length / CHUNK_SIZE);
  const runStamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(ROOT, 'backups', 'job-resync');
  mkdirSync(backupDir, { recursive: true });
  const backupFile = path.join(backupDir, `${path.basename(file, path.extname(file))}-${runStamp}.jsonl`);
  console.log(`Backup file      : ${path.relative(ROOT, backupFile)}`);
  console.log(
    backupOnly
      ? `\nBacking up ${jobs.length} job(s), no sync…`
      : `\nSyncing ${jobs.length} job(s) in ${chunkCount} chunk(s), ${SYNC_CONCURRENCY} at a time…`
  );

  for (let c = 0; c < chunkCount; c++) {
    const chunk = jobs.slice(c * CHUNK_SIZE, (c + 1) * CHUNK_SIZE);
    const notRunFromHere = (reason) =>
      jobs
        .slice(c * CHUNK_SIZE)
        .filter((j) => !processedIds.has(j.id))
        .map((j) => ({ job_number: j.job_number, error: `not run: ${reason}` }));

    // A fresh SAP session per chunk: a long run would otherwise outlive the session timeout.
    const login = await loginSessionCookiesFromEnvironment();
    if (!login?.ok || !login.cookies) {
      console.error(`SAP login failed before chunk ${c + 1}: ${login?.error || 'unknown error'}`);
      failed.push(...notRunFromHere('SAP login failed'));
      break;
    }
    const sessionCookies = login.cookies;

    try {
      // Back up the chunk before writing anything; a failed read stops the run here.
      try {
        for (const job of chunk) {
          const snapshot = await snapshotJob({ supabase, sapService, sessionCookies, scheduleLookupPath }, job);
          appendFileSync(backupFile, JSON.stringify(snapshot) + '\n');
        }
      } catch (err) {
        console.error(`Backup failed before chunk ${c + 1}, nothing in this chunk was synced: ${shorten(err.message)}`);
        failed.push(...notRunFromHere('backup failed'));
        break;
      }

      if (backupOnly) {
        console.log(`Chunk ${c + 1}/${chunkCount}: ${chunk.length} backed up`);
        continue;
      }

      const before = { synced, partial: partial.length, failed: failed.length };
      try {
        await runBatchSync({ supabase, sessionCookies, jobs: chunk, onAudit });
      } catch (err) {
        // runBatchSync catches per-job errors, so this is the status lookup it runs before any job starts.
        console.error(`Chunk ${c + 1} stopped before syncing: ${shorten(err.message)}`);
        failed.push(...notRunFromHere(err.message));
        break;
      }
      const elapsedMin = ((Date.now() - started) / 60000).toFixed(1);
      console.log(
        `Chunk ${c + 1}/${chunkCount}: ${synced - before.synced} synced (${partial.length - before.partial} partial), ` +
          `${failed.length - before.failed} failed (${elapsedMin} min)`
      );
    } finally {
      await sapLogout(sapService, sessionCookies);
    }
  }

  const minutes = ((Date.now() - started) / 60000).toFixed(1);
  if (backupOnly) {
    console.log(`\nDone: backup only, nothing synced (${minutes} min). ${path.relative(ROOT, backupFile)}`);
    if (failed.length) console.log(`Stopped early: ${failed.length} job(s) not backed up.`);
    return;
  }

  console.log(`\nDone: ${synced} synced (${partial.length} partial), ${failed.length} failed or not run, ${minutes} min.`);
  if (partial.length) {
    console.log('\nSynced, but a step after the Activity update failed:');
    partial.forEach((p) => console.log(`  ${p.job_number}: ${shorten(p.error)}`));
  }
  if (failed.length) {
    console.log('\nFailed or not run:');
    failed.forEach((f) => console.log(`  ${f.job_number}: ${shorten(f.error)}`));
  }
  const retry = [...failed, ...partial];
  if (retry.length) {
    const out = `${file}.failed.txt`;
    writeFileSync(out, retry.map((f) => f.job_number).join('\n') + '\n');
    console.log(`\n${retry.length} job number(s) written to ${out} (pass it back in to retry).`);
  }
  // Audit writes are fire-and-forget in logJobSyncResult; give them a moment to finish.
  await new Promise((resolve) => setTimeout(resolve, 3000));
}

main().catch((err) => {
  console.error(err?.stack || err);
  process.exit(1);
});
