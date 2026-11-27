import { uniqueActiveTechnicianJobs } from './uniqueActiveTechnicianJobs';
import { resolveJobDisplayAddress } from './resolveJobDisplayAddress';
import { fetchTechnicianJobsByJobIds } from './jobListSummary';
import { CUSTOMER_LOCATION_DISPLAY_SELECT } from '../scheduler/schedulerQueries';
import { formatSingaporeTime, getSingaporeUtcDayRange } from '../utils/singaporeDateTime';
import { paginatedSelect } from '../supabase/listQueryHelpers';
import {
  fetchCustomerJobIndex,
  resolveCustomerJobIdsForSearch,
} from './customerJobHistorySearch';

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Normalize YYYY-MM-DD query values; invalid or empty → null. */
export function normalizeJobHistoryDateParam(value) {
  const s = String(value || '').trim();
  if (!YMD_RE.test(s)) return null;
  return s;
}

/** Flat job columns for customer history list (no nested technician_jobs). */
export const CUSTOMER_JOB_HISTORY_LIST_SELECT = `
  id,
  job_number,
  title,
  description,
  status,
  priority,
  scheduled_start,
  scheduled_end,
  location_id,
  customer_id,
  created_at,
  customer:customer_id(customer_name, customer_code),
  location:location_id(location_name, id)
`;

async function fetchJobScheduleByJobId(supabase, jobIds) {
  const scheduleByJobId = {};
  if (!jobIds.length) return scheduleByJobId;

  const chunkSize = 100;
  for (let i = 0; i < jobIds.length; i += chunkSize) {
    const idBatch = jobIds.slice(i, i + chunkSize);
    const { data: scheduleRows, error } = await supabase
      .from('job_schedule')
      .select('job_id, address, dur, dur_type')
      .in('job_id', idBatch);

    if (error) {
      console.warn('job_schedule fetch:', error.message);
      continue;
    }

    for (const row of scheduleRows || []) {
      if (row.job_id && !scheduleByJobId[row.job_id]) {
        scheduleByJobId[row.job_id] = {
          address: row.address || null,
          dur: row.dur ?? null,
          dur_type: row.dur_type ?? null,
        };
      }
    }
  }

  return scheduleByJobId;
}

const CUSTOMER_LOCATIONS_CACHE_TTL_MS = 60_000;
const customerLocationsCache = new Map();

function getCachedCustomerLocations(customerUUID) {
  const entry = customerLocationsCache.get(customerUUID);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    customerLocationsCache.delete(customerUUID);
    return null;
  }
  return entry.value;
}

function setCachedCustomerLocations(customerUUID, locations) {
  customerLocationsCache.set(customerUUID, {
    value: locations,
    expiresAt: Date.now() + CUSTOMER_LOCATIONS_CACHE_TTL_MS,
  });
}

async function fetchCustomerLocations(supabase, customerUUID) {
  if (!customerUUID) return [];

  const cached = getCachedCustomerLocations(customerUUID);
  if (cached) return cached;

  const { data, error } = await supabase
    .from('customer_location')
    .select(CUSTOMER_LOCATION_DISPLAY_SELECT)
    .eq('customer_id', customerUUID)
    .order('site_id', { ascending: true });

  if (error) {
    console.warn('customer_location fetch:', error.message);
    return [];
  }

  const locations = data || [];
  setCachedCustomerLocations(customerUUID, locations);
  return locations;
}

export function formatCustomerJobHistoryRow(
  job,
  { scheduleByJobId = {}, customerLocations = [], technicianJobsByJobId = {} } = {}
) {
  const technicianJobs = technicianJobsByJobId[job.id] ?? [];
  const assignedWorkers = uniqueActiveTechnicianJobs(technicianJobs).map((tj) => ({
    workerId: tj.technician?.id || tj.technician_id,
    technician: tj.technician,
  }));

  let scheduledStart = null;
  let scheduledEnd = null;
  let appointmentTime = null;

  if (job.scheduled_start) {
    scheduledStart = new Date(job.scheduled_start);
    appointmentTime = formatSingaporeTime(job.scheduled_start, { hour12: true });
    if (job.scheduled_end) {
      scheduledEnd = new Date(job.scheduled_end);
    }
  }

  const scheduleMeta = scheduleByJobId[job.id];
  let durationHours = null;
  const durRaw = scheduleMeta?.dur;
  const durDecimal = durRaw != null && durRaw !== '' ? parseFloat(durRaw) : null;
  if (typeof durDecimal === 'number' && !isNaN(durDecimal) && durDecimal > 0) {
    durationHours = Math.round(durDecimal * 10) / 10;
  } else if (scheduledStart && scheduledEnd) {
    const durationMs = scheduledEnd - scheduledStart;
    durationHours = Math.round((durationMs / (1000 * 60 * 60)) * 10) / 10;
  }

  const appointmentTimeEnd = scheduledEnd
    ? formatSingaporeTime(job.scheduled_end, { hour12: true })
    : null;

  const locationRecord = job.location
    ? { locationName: job.location.location_name, id: job.location.id }
    : null;

  const displayAddress = resolveJobDisplayAddress(
    { ...job, location: locationRecord },
    { scheduleAddress: scheduleMeta?.address, customerLocations }
  );

  return {
    id: job.id,
    jobNumber: job.job_number,
    title: job.title,
    jobDescription: job.description,
    jobStatus: job.status,
    startDate: scheduledStart,
    endDate: scheduledEnd,
    appointmentTime,
    appointmentTimeEnd,
    estimatedDurationHours: durationHours,
    location: displayAddress
      ? { locationName: displayAddress, id: job.location?.id || null }
      : locationRecord,
    assignedWorkers,
    priority: job.priority,
    needsAifmAddress: !displayAddress && /\[AIFM:[^\]]+\]/.test(job.description || ''),
  };
}

function applyScheduledDateRange(query, dateFrom, dateTo) {
  let q = query;
  if (dateFrom) {
    q = q.gte('scheduled_start', getSingaporeUtcDayRange(dateFrom).start.toISOString());
  }
  if (dateTo) {
    q = q.lte('scheduled_start', getSingaporeUtcDayRange(dateTo).end.toISOString());
  }
  return q;
}

function isWithinScheduledDateRange(scheduledStart, dateFrom, dateTo) {
  if (!dateFrom && !dateTo) return true;
  if (!scheduledStart) return false;
  const t = new Date(scheduledStart).getTime();
  if (dateFrom && t < getSingaporeUtcDayRange(dateFrom).start.getTime()) return false;
  if (dateTo && t > getSingaporeUtcDayRange(dateTo).end.getTime()) return false;
  return true;
}

const PAGE_ROW_CHUNK_SIZE = 100;

/**
 * Search results are filtered, sorted and paginated over the customer's job index,
 * then only the current page's rows are loaded. This avoids passing every matched
 * job ID through one `.in()` filter (large customers can match hundreds).
 */
async function fetchSearchedJobsPage(supabase, customerUUID, { search, page, limit, dateFrom, dateTo }) {
  const jobIndex = await fetchCustomerJobIndex(supabase, customerUUID);
  const matchedIds = new Set(
    (await resolveCustomerJobIdsForSearch(supabase, customerUUID, search, { jobIndex })) ?? []
  );

  const matchedRows = jobIndex
    .filter((row) => matchedIds.has(row.id))
    .filter((row) => isWithinScheduledDateRange(row.scheduled_start, dateFrom, dateTo))
    .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());

  const pageIds = matchedRows.slice((page - 1) * limit, page * limit).map((row) => row.id);
  if (pageIds.length === 0) {
    return { data: [], totalCount: matchedRows.length };
  }

  const rowsById = new Map();
  for (let i = 0; i < pageIds.length; i += PAGE_ROW_CHUNK_SIZE) {
    const { data, error } = await supabase
      .from('jobs')
      .select(CUSTOMER_JOB_HISTORY_LIST_SELECT)
      .in('id', pageIds.slice(i, i + PAGE_ROW_CHUNK_SIZE));
    if (error) throw error;
    for (const row of data || []) rowsById.set(row.id, row);
  }

  return {
    data: pageIds.map((id) => rowsById.get(id)).filter(Boolean),
    totalCount: matchedRows.length,
  };
}

/**
 * Paginated customer job history for HistoryTab.
 * Optional dateFrom/dateTo (YYYY-MM-DD) filter on scheduled_start in Asia/Singapore.
 */
export async function fetchCustomerJobHistoryPage(supabase, customerUUID, options = {}) {
  const page = Math.max(1, Number(options.page) || 1);
  const limit = Math.min(Math.max(1, Number(options.limit) || 20), 200);
  const search = String(options.search || '').trim();

  let dateFrom = normalizeJobHistoryDateParam(options.dateFrom);
  let dateTo = normalizeJobHistoryDateParam(options.dateTo);
  if (dateFrom && dateTo && dateFrom > dateTo) {
    const swap = dateFrom;
    dateFrom = dateTo;
    dateTo = swap;
  }

  const { data, totalCount } = search
    ? await fetchSearchedJobsPage(supabase, customerUUID, { search, page, limit, dateFrom, dateTo })
    : await paginatedSelect(supabase, 'jobs', CUSTOMER_JOB_HISTORY_LIST_SELECT, {
        page,
        limit,
        order: { column: 'created_at', ascending: false },
        filters: (query) => applyScheduledDateRange(query.eq('customer_id', customerUUID), dateFrom, dateTo),
      });

  const jobIds = (data || []).map((job) => job.id).filter(Boolean);
  const [scheduleByJobId, customerLocations, technicianJobsByJobId] = await Promise.all([
    fetchJobScheduleByJobId(supabase, jobIds),
    fetchCustomerLocations(supabase, customerUUID),
    fetchTechnicianJobsByJobIds(supabase, jobIds),
  ]);

  const jobs = (data || []).map((job) =>
    formatCustomerJobHistoryRow(job, {
      scheduleByJobId,
      customerLocations,
      technicianJobsByJobId,
    })
  );

  return {
    jobs,
    totalCount,
    page,
    limit,
    fetchedAt: new Date().toISOString(),
  };
}
