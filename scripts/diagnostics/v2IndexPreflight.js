/**
 * Read-only V2 billing index preflight diagnostics.
 *
 * Safe to run at any time: it never creates/drops indexes and never runs the
 * guarded migration. It reports:
 *   1. Required unique index alignment for the V2 billing collections.
 *   2. Duplicate groups that would block index creation (limited samples).
 *   3. Redis readiness separately (Redis is not the financial source of truth).
 *
 * Output never includes MONGODB_URI, credentials, or connection hosts.
 */
import mongoose from 'mongoose';
import { inspectV2Indexes, V2_REQUIRED_INDEXES } from '../../src/utils/v2IndexReadiness.js';
import { checkRedisHealth, disconnectRedis } from '../../src/config/redis.js';

const DUP_PREFLIGHT = [
  {
    check: 'duplicate_utility_reading_idempotency',
    collection: 'utilityreadings',
    match: { idempotencyKey: { $type: 'string' } },
    group: { c: '$clientId', k: '$idempotencyKey' },
  },
  {
    check: 'duplicate_approved_billable_reading',
    collection: 'utilityreadings',
    match: { status: 'APPROVED', kind: { $in: ['REGULAR', 'CLOSING'] } },
    group: { c: '$clientId', h: '$houseId', u: '$utilityType', t: '$tenancyId', p: '$period', k: '$kind' },
  },
  {
    check: 'duplicate_utility_rate_effective_version',
    collection: 'utilityrates',
    match: {},
    group: { c: '$clientId', e: '$estateId', u: '$utilityType', p: '$effectiveFromPeriod', v: '$version' },
  },
  {
    check: 'duplicate_charge_adjustment_idempotency',
    collection: 'chargeadjustments',
    match: {},
    group: { c: '$clientId', k: '$idempotencyKey' },
  },
  {
    check: 'duplicate_billing_statement_revision',
    collection: 'billingstatements',
    match: {},
    group: { c: '$clientId', t: '$tenancyId', p: '$period', r: '$revision' },
  },
];

async function duplicateGroups(db, spec) {
  try {
    const rows = await db.collection(spec.collection).aggregate([
      { $match: spec.match },
      { $group: { _id: spec.group, count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
      { $limit: 20 },
    ]).toArray();
    return { ...spec, duplicateGroupCount: rows.length, groups: rows };
  } catch (err) {
    if (err?.codeName === 'NamespaceNotFound') {
      return { ...spec, duplicateGroupCount: 0, groups: [], collectionMissing: true };
    }
    return { ...spec, error: err.message, duplicateGroupCount: null, groups: [] };
  }
}

async function main() {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error('MONGODB_URI is not configured; cannot inspect MongoDB indexes.');
    process.exitCode = 1;
    return;
  }

  const report = {
    mode: 'read_only_preflight',
    migrationExecuted: false,
    v2Indexes: null,
    duplicates: [],
    redis: null,
  };

  await mongoose.connect(uri, { serverSelectionTimeoutMS: 8000 });
  try {
    const db = mongoose.connection.db;
    report.database = db.databaseName;
    report.v2Indexes = await inspectV2Indexes();
    report.duplicates = await Promise.all(
      DUP_PREFLIGHT.map((spec) => duplicateGroups(db, spec))
    );
    report.requiredIndexes = V2_REQUIRED_INDEXES.map((spec) => ({
      collection: spec.collection,
      name: spec.name,
      unique: spec.unique,
    }));
  } finally {
    await mongoose.disconnect();
  }

  try {
    report.redis = await checkRedisHealth(750);
  } catch (err) {
    report.redis = { status: 'unhealthy', error: err.message || 'unavailable' };
  } finally {
    try { await disconnectRedis(); } catch { /* ignore */ }
  }

  const blockingDuplicates = report.duplicates.filter((d) => (d.duplicateGroupCount ?? 0) > 0);
  report.summary = {
    indexesAligned: Boolean(report.v2Indexes?.aligned),
    indexReason: report.v2Indexes?.reason || null,
    missingIndexes: report.v2Indexes?.missing || [],
    misconfiguredIndexes: report.v2Indexes?.misconfigured || [],
    blockingDuplicateChecks: blockingDuplicates.map((d) => d.check),
    duplicateCheckErrors: report.duplicates.filter((d) => d.error).map((d) => d.check),
    redisHealthy: report.redis?.status === 'healthy',
    migrationExecuted: false,
  };

  // Never print credentials; only the database name and diagnostic results.
  console.log(JSON.stringify(report, null, 2));
  if (!report.summary.indexesAligned || blockingDuplicates.length > 0 || report.summary.duplicateCheckErrors.length > 0) {
    process.exitCode = 2;
  }
}

main().catch((err) => {
  console.error(JSON.stringify({ mode: 'read_only_preflight', error: err.message, migrationExecuted: false }));
  process.exitCode = 1;
});
