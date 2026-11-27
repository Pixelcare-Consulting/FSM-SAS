import {
  applyMultiTokenIlikeFilters,
  parseSearchTokens,
  runWithConcurrency,
} from '../supabase/listQueryHelpers.js';
import { getSingaporeUtcDayRange } from '../utils/singaporeDateTime.js';
import { partitionSearchTokens } from './searchDateTokens.js';

/** Rows per range request when reading a full result set. */
const PAGE_SIZE = 1000;
/** IDs per `.in()` filter, keeps PostgREST GET URLs well under size limits. */
const ID_CHUNK_SIZE = 100;

const JOB_DIRECT_SEARCH_FIELDS = [
  'job_number',
  'title',
  'status',
  'description',
];

const CUSTOMER_JOB_INDEX_SELECT = 'id, location_id, created_at, scheduled_start';

function chunk(values, size = ID_CHUNK_SIZE) {
  const chunks = [];
  for (let i = 0; i < values.length; i += size) {
    chunks.push(values.slice(i, i + size));
  }
  return chunks;
}

/** Read every row of a query by range pages. `buildQuery` must return a fresh query each call. */
async function selectAll(buildQuery) {
  const rows = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await buildQuery().range(from, from + PAGE_SIZE - 1);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < PAGE_SIZE) return rows;
  }
}

/** Run one query per ID chunk and merge the rows. */
async function selectByIdChunks(ids, buildQuery) {
  if (ids.length === 0) return [];
  const results = await runWithConcurrency(
    chunk(ids).map((idBatch) => () => selectAll(() => buildQuery(idBatch))),
    4
  );
  return results.flat();
}

/**
 * Lightweight index of a customer's active jobs, used to scope search lookups
 * and to filter, sort and paginate matched jobs without large `.in()` URLs.
 *
 * @returns {Promise<Array<{ id: string, location_id: string | null, created_at: string, scheduled_start: string | null }>>}
 */
export async function fetchCustomerJobIndex(supabase, customerUUID) {
  return selectAll(() =>
    supabase
      .from('jobs')
      .select(CUSTOMER_JOB_INDEX_SELECT)
      .is('deleted_at', null)
      .eq('customer_id', customerUUID)
      .order('id', { ascending: true })
  );
}

/**
 * Resolve customer-scoped job IDs for Job History search across jobs, locations,
 * schedule addresses, technicians, and scheduled dates.
 * Returns null when search is empty, [] when nothing matches, or string[] of job IDs.
 *
 * Every lookup is scoped to the customer's own jobs. Searching other tables globally
 * and capping the result drops this customer's matches when the term is common
 * (e.g. a building name shared by hundreds of sites).
 *
 * @param {import('@supabase/supabase-js').SupabaseClient} supabase
 * @param {string} customerUUID
 * @param {string} searchQuery
 * @param {{ jobIndex?: Awaited<ReturnType<typeof fetchCustomerJobIndex>> }} [options]
 * @returns {Promise<null | string[]>}
 */
export async function resolveCustomerJobIdsForSearch(
  supabase,
  customerUUID,
  searchQuery,
  { jobIndex } = {}
) {
  const tokens = parseSearchTokens(searchQuery);
  if (tokens.length === 0) return null;

  const index = jobIndex ?? (await fetchCustomerJobIndex(supabase, customerUUID));
  if (index.length === 0) return [];

  const { dateTokens, textTokens } = partitionSearchTokens(tokens);

  let matched = index;

  if (dateTokens.length > 0) {
    matched = filterIndexByDates(matched, dateTokens);
    if (matched.length === 0) return [];
  }

  if (textTokens.length > 0) {
    const textIds = await resolveTextJobIds(supabase, customerUUID, matched, textTokens);
    matched = matched.filter((row) => textIds.has(row.id));
  }

  return matched.map((row) => row.id);
}

/** Every date token must fall on the job's scheduled_start day (Asia/Singapore). */
function filterIndexByDates(index, dateTokens) {
  const ranges = dateTokens.map((ymd) => getSingaporeUtcDayRange(ymd));
  return index.filter((row) => {
    if (!row.scheduled_start) return false;
    const t = new Date(row.scheduled_start).getTime();
    return ranges.every(({ start, end }) => t >= start.getTime() && t <= end.getTime());
  });
}

async function resolveTextJobIds(supabase, customerUUID, index, tokens) {
  const lookups = [
    () => resolveJobIdsFromJobsDirect(supabase, customerUUID, tokens),
    () => resolveJobIdsFromLocation(supabase, index, tokens),
    () => resolveJobIdsFromScheduleAddress(supabase, index, tokens),
    () => resolveJobIdsFromTechnician(supabase, index, tokens),
  ];

  const results = await runWithConcurrency(lookups, 4);
  const idSet = new Set();
  for (const ids of results) {
    for (const id of ids) {
      if (id) idSet.add(id);
    }
  }
  return idSet;
}

async function resolveJobIdsFromJobsDirect(supabase, customerUUID, tokens) {
  const rows = await selectAll(() =>
    applyMultiTokenIlikeFilters(
      supabase
        .from('jobs')
        .select('id')
        .is('deleted_at', null)
        .eq('customer_id', customerUUID)
        .order('id', { ascending: true }),
      tokens,
      JOB_DIRECT_SEARCH_FIELDS
    )
  );
  return rows.map((row) => row.id);
}

async function resolveJobIdsFromLocation(supabase, index, tokens) {
  const locationIds = [...new Set(index.map((row) => row.location_id).filter(Boolean))];
  const locations = await selectByIdChunks(locationIds, (idBatch) =>
    applyMultiTokenIlikeFilters(
      supabase.from('locations').select('id').in('id', idBatch).order('id', { ascending: true }),
      tokens,
      ['location_name']
    )
  );

  const matchedLocationIds = new Set(locations.map((loc) => loc.id));
  return index.filter((row) => matchedLocationIds.has(row.location_id)).map((row) => row.id);
}

async function resolveJobIdsFromScheduleAddress(supabase, index, tokens) {
  const schedules = await selectByIdChunks(
    index.map((row) => row.id),
    (idBatch) =>
      applyMultiTokenIlikeFilters(
        supabase
          .from('job_schedule')
          .select('job_id')
          .in('job_id', idBatch)
          .order('job_id', { ascending: true }),
        tokens,
        ['address']
      )
  );
  return schedules.map((row) => row.job_id);
}

async function resolveJobIdsFromTechnician(supabase, index, tokens) {
  const technicians = await selectAll(() =>
    applyMultiTokenIlikeFilters(
      supabase.from('technicians').select('id').order('id', { ascending: true }),
      tokens,
      ['full_name', 'sap_tech_code']
    )
  );
  if (technicians.length === 0) return [];

  const technicianIds = new Set(technicians.map((t) => t.id));
  const assignments = await selectByIdChunks(
    index.map((row) => row.id),
    (idBatch) =>
      supabase
        .from('technician_jobs')
        .select('job_id, technician_id')
        .in('job_id', idBatch)
        .is('deleted_at', null)
        .order('id', { ascending: true })
  );

  return assignments
    .filter((row) => technicianIds.has(row.technician_id))
    .map((row) => row.job_id);
}
