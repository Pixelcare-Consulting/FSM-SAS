import assert from 'node:assert/strict';

import { resolveCustomerJobIdsForSearch } from '../lib/jobs/customerJobHistorySearch.js';
import {
  parseSearchDateToken,
  partitionSearchTokens,
} from '../lib/jobs/searchDateTokens.js';

/**
 * Minimal in-memory PostgREST fake: supports the filter methods the search uses
 * (eq, is, in, gte, lte, or with ilike, order, range) and enforces a max page size
 * like the real API, so capped/unscoped lookups show up as missing results.
 */
const MAX_ROWS = 1000;

function ilikeMatches(value, pattern) {
  const needle = pattern.replace(/^%|%$/g, '').replace(/\\([%_\\])/g, '$1').toLowerCase();
  return String(value ?? '').toLowerCase().includes(needle);
}

function parseOr(arg) {
  return arg.split(',').map((part) => {
    const [field, op, ...rest] = part.split('.');
    assert.equal(op, 'ilike', `unsupported or() operator: ${op}`);
    return { field, pattern: rest.join('.') };
  });
}

function createFakeSupabase(tables) {
  return {
    from(table) {
      const rows = tables[table];
      if (!rows) throw new Error(`Unexpected table: ${table}`);
      const predicates = [];
      const builder = {
        select() { return builder; },
        order() { return builder; },
        eq(col, val) { predicates.push((r) => r[col] === val); return builder; },
        is(col, val) { predicates.push((r) => (r[col] ?? null) === val); return builder; },
        in(col, vals) {
          assert.ok(vals.length <= 100, `.in(${col}) with ${vals.length} ids exceeds chunk size`);
          const set = new Set(vals);
          predicates.push((r) => set.has(r[col]));
          return builder;
        },
        gte(col, val) { predicates.push((r) => r[col] != null && r[col] >= val); return builder; },
        lte(col, val) { predicates.push((r) => r[col] != null && r[col] <= val); return builder; },
        or(arg) {
          const clauses = parseOr(arg);
          predicates.push((r) => clauses.some(({ field, pattern }) => ilikeMatches(r[field], pattern)));
          return builder;
        },
        range(from, to) {
          const size = Math.min(to - from + 1, MAX_ROWS);
          const data = rows.filter((r) => predicates.every((p) => p(r))).slice(from, from + size);
          return Promise.resolve({ data, error: null });
        },
      };
      return builder;
    },
  };
}

const CUSTOMER = 'cust-target';
const OTHER = 'cust-other';

// Date token parsing.
assert.equal(parseSearchDateToken('26/05/2026'), '2026-05-26', 'parses DD/MM/YYYY');
assert.equal(parseSearchDateToken('26-05-2026'), '2026-05-26', 'parses DD-MM-YYYY');
assert.equal(parseSearchDateToken('26.05.2026'), '2026-05-26', 'parses DD.MM.YYYY');
assert.equal(parseSearchDateToken('2026-05-26'), '2026-05-26', 'parses YYYY-MM-DD');
assert.equal(parseSearchDateToken('william'), null, 'non-date token returns null');

const partitioned = partitionSearchTokens(['26/05/2026', 'william']);
assert.deepEqual(partitioned.dateTokens, ['2026-05-26'], 'partitions date tokens');
assert.deepEqual(partitioned.textTokens, ['william'], 'partitions text tokens');

// Fixture: target customer has jobs matching via each source; another customer has
// many more rows sharing the same address/location term.
const jobs = [
  { id: 'j-desc', customer_id: CUSTOMER, description: 'Service at MILLENIA WALK', scheduled_start: '2026-05-26T02:00:00.000Z' },
  { id: 'j-loc', customer_id: CUSTOMER, location_id: 'loc-target', scheduled_start: '2026-05-27T02:00:00.000Z' },
  { id: 'j-sched', customer_id: CUSTOMER, scheduled_start: '2026-05-26T05:00:00.000Z' },
  { id: 'j-tech', customer_id: CUSTOMER, scheduled_start: '2026-05-26T06:00:00.000Z' },
  { id: 'j-none', customer_id: CUSTOMER, description: 'unrelated', scheduled_start: '2026-05-26T07:00:00.000Z' },
  { id: 'j-deleted', customer_id: CUSTOMER, description: 'millenia', deleted_at: '2026-01-01T00:00:00Z' },
];
const locations = [{ id: 'loc-target', location_name: 'Millenia Walk #02-12' }];
const jobSchedule = [{ job_id: 'j-sched', address: '9 Raffles Blvd, Millenia Walk' }];

for (let i = 0; i < 1500; i += 1) {
  jobs.push({ id: `other-${i}`, customer_id: OTHER, location_id: `other-loc-${i}` });
  locations.push({ id: `other-loc-${i}`, location_name: `Millenia Tower unit ${i}` });
  jobSchedule.push({ job_id: `other-${i}`, address: `Millenia Walk unit ${i}` });
}

const tables = {
  jobs,
  locations,
  job_schedule: jobSchedule,
  technicians: [{ id: 'tech-william', full_name: 'William Tan', sap_tech_code: 'C6' }],
  technician_jobs: [
    { id: 'tj-1', job_id: 'j-tech', technician_id: 'tech-william' },
    { id: 'tj-2', job_id: 'j-none', technician_id: 'tech-william', deleted_at: '2026-01-01T00:00:00Z' },
  ],
};
const supabase = createFakeSupabase(tables);
const sorted = (ids) => [...ids].sort();

// Empty search returns null.
assert.equal(await resolveCustomerJobIdsForSearch(supabase, CUSTOMER, '   '), null, 'empty search returns null');

// Regression: common term shared by thousands of other customers' rows must still
// return every matching job for this customer (desc, location, schedule address).
assert.deepEqual(
  sorted(await resolveCustomerJobIdsForSearch(supabase, CUSTOMER, 'millenia')),
  ['j-desc', 'j-loc', 'j-sched'],
  'location/address matches are scoped to the customer, not capped globally'
);

// Technician search ignores soft-deleted assignments.
assert.deepEqual(
  await resolveCustomerJobIdsForSearch(supabase, CUSTOMER, 'William'),
  ['j-tech'],
  'technician search resolves active assignments only'
);

// Date-only search uses the Singapore day on scheduled_start.
assert.deepEqual(
  sorted(await resolveCustomerJobIdsForSearch(supabase, CUSTOMER, '26/05/2026')),
  ['j-desc', 'j-none', 'j-sched', 'j-tech'],
  'date search matches Singapore calendar day'
);

// Mixed date + text intersects.
assert.deepEqual(
  sorted(await resolveCustomerJobIdsForSearch(supabase, CUSTOMER, '26/05/2026 millenia')),
  ['j-desc', 'j-sched'],
  'mixed date + text intersects'
);

// No match returns [].
assert.deepEqual(await resolveCustomerJobIdsForSearch(supabase, CUSTOMER, 'nomatch'), [], 'no-match returns []');

// Customer with no jobs returns [] without further lookups.
assert.deepEqual(await resolveCustomerJobIdsForSearch(supabase, 'cust-empty', 'millenia'), [], 'empty customer returns []');

console.log('customerJobHistorySearch tests passed');
