// Tycoon V2 — read-only readiness inspection for the new billing collections.
// Unique indexes are installed only by the guarded migration manifest; the
// application never calls createIndexes() for these collections and financial
// writers fail closed until every identity index is aligned.
import mongoose from 'mongoose';

export const V2_COLLECTIONS = Object.freeze({
  utilityReadings: 'utilityreadings',
  utilityRates: 'utilityrates',
  chargeAdjustments: 'chargeadjustments',
  billingStatements: 'billingstatements',
});

export const V2_REQUIRED_INDEXES = Object.freeze([
  {
    collection: V2_COLLECTIONS.utilityReadings,
    name: 'uniq_utility_reading_idempotency',
    key: { clientId: 1, idempotencyKey: 1 },
    unique: true,
    partialFilterExpression: { idempotencyKey: { $type: 'string' } },
  },
  {
    collection: V2_COLLECTIONS.utilityReadings,
    name: 'uniq_approved_billable_utility_reading',
    key: { clientId: 1, houseId: 1, utilityType: 1, tenancyId: 1, period: 1, kind: 1 },
    unique: true,
    partialFilterExpression: { status: 'APPROVED', kind: { $in: ['REGULAR', 'CLOSING'] } },
  },
  {
    collection: V2_COLLECTIONS.utilityRates,
    name: 'uniq_utility_rate_effective_version',
    key: { clientId: 1, estateId: 1, utilityType: 1, effectiveFromPeriod: 1, version: 1 },
    unique: true,
  },
  {
    collection: V2_COLLECTIONS.chargeAdjustments,
    name: 'uniq_charge_adjustment_client_idempotency',
    key: { clientId: 1, idempotencyKey: 1 },
    unique: true,
  },
  {
    collection: V2_COLLECTIONS.billingStatements,
    name: 'uniq_billing_statement_revision',
    key: { clientId: 1, tenancyId: 1, period: 1, revision: 1 },
    unique: true,
  },
]);

let lastReport = null;

function sameOrderedKey(actual, expected) {
  if (!actual || !expected) return false;
  const a = Object.keys(actual);
  const e = Object.keys(expected);
  if (a.length !== e.length) return false;
  return e.every((field, index) => a[index] === field && actual[field] === expected[field]);
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical).sort((a, b) => String(a).localeCompare(String(b)));
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonical(value[key]);
    return out;
  }
  return value;
}

function samePartial(actual, expected) {
  if (!expected) return actual == null;
  if (!actual) return false;
  return JSON.stringify(canonical(actual)) === JSON.stringify(canonical(expected));
}

function indexAligned(actual, spec) {
  if (!actual) return false;
  return actual.unique === true
    && sameOrderedKey(actual.key, spec.key)
    && samePartial(actual.partialFilterExpression, spec.partialFilterExpression);
}

export async function inspectV2Indexes() {
  if (!mongoose.connection?.db) {
    lastReport = {
      ok: false,
      aligned: false,
      reason: 'no_database_connection',
      collections: {},
      missing: V2_REQUIRED_INDEXES.map((spec) => `${spec.collection}.${spec.name}`),
      misconfigured: [],
      inspectedAt: new Date().toISOString(),
    };
    return lastReport;
  }

  const collections = {};
  const missing = [];
  const misconfigured = [];
  for (const spec of V2_REQUIRED_INDEXES) {
    if (!collections[spec.collection]) {
      collections[spec.collection] = { aligned: true, indexes: [], missing: [], misconfigured: [] };
    }
  }
  for (const spec of V2_REQUIRED_INDEXES) {
    const entry = collections[spec.collection];
    let indexes = [];
    try {
      indexes = await mongoose.connection.db.collection(spec.collection).listIndexes().toArray();
    } catch (err) {
      if (err?.codeName === 'NamespaceNotFound' || /not found/i.test(err?.message || '')) {
        indexes = [];
      } else {
        entry.aligned = false;
        entry.missing.push(spec.name);
        missing.push(`${spec.collection}.${spec.name}`);
        continue;
      }
    }
    entry.indexes = indexes;
    const actual = indexes.find((idx) => idx.name === spec.name) || null;
    if (!actual) {
      entry.aligned = false;
      entry.missing.push(spec.name);
      missing.push(`${spec.collection}.${spec.name}`);
    } else if (!indexAligned(actual, spec)) {
      entry.aligned = false;
      entry.misconfigured.push({
        name: spec.name,
        actual: {
          key: actual.key,
          unique: Boolean(actual.unique),
          partialFilterExpression: actual.partialFilterExpression || null,
        },
        expected: {
          key: spec.key,
          unique: spec.unique,
          partialFilterExpression: spec.partialFilterExpression || null,
        },
      });
      misconfigured.push(`${spec.collection}.${spec.name}`);
    }
  }

  const aligned = missing.length === 0 && misconfigured.length === 0;
  let reason = 'aligned';
  if (missing.length) reason = 'v2_unique_indexes_missing';
  else if (misconfigured.length) reason = 'v2_unique_indexes_misconfigured';

  lastReport = {
    ok: true,
    aligned,
    reason,
    collections: Object.fromEntries(Object.entries(collections).map(([name, entry]) => [name, {
      aligned: entry.aligned,
      missing: entry.missing,
      misconfigured: entry.misconfigured,
    }])),
    missing,
    misconfigured,
    inspectedAt: new Date().toISOString(),
  };
  return lastReport;
}

export function getV2IndexReport() {
  return lastReport;
}

export function areV2IndexesAligned() {
  return Boolean(lastReport?.aligned);
}

export async function refreshV2IndexReadiness() {
  const report = await inspectV2Indexes();
  return report.aligned;
}

export async function assertV2IndexesAligned() {
  const report = await inspectV2Indexes();
  if (!report.aligned) {
    const err = new Error(
      `V2 billing indexes are not aligned (${report.reason}). Run the controlled migration before writing readings, rates, adjustments or statements.`
    );
    err.code = 'V2_BILLING_INDEXES_MISALIGNED';
    err.report = report;
    throw err;
  }
  return report;
}

/** Test helper only. */
export function _setV2IndexReportForTests(report) {
  lastReport = report;
}
