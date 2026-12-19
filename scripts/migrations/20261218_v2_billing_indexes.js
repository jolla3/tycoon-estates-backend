/**
 * Tycoon V2 billing collection indexes.
 *
 * Creates the migration-controlled unique indexes for UtilityReading,
 * UtilityRate, ChargeAdjustment and BillingStatement. Runtime writers fail
 * closed until these indexes are aligned (src/utils/v2IndexReadiness.js).
 *
 * Default: dry-run. --execute requires the safe-target allowlists in
 * lib/g5MigrationGuard.js. Not executed by the implementation task.
 */
import { runIndexMigration, dupGroups } from './lib/g5MigrationGuard.js';
import { V2_REQUIRED_INDEXES, inspectV2Indexes } from '../../src/utils/v2IndexReadiness.js';

const byName = (collection, name) => {
  const spec = V2_REQUIRED_INDEXES.find((row) => row.collection === collection && row.name === name);
  if (!spec) throw new Error(`Missing V2 index spec ${collection}.${name}`);
  return {
    collection: spec.collection,
    name: spec.name,
    key: { ...spec.key },
    unique: true,
    ...(spec.partialFilterExpression ? { partialFilterExpression: { ...spec.partialFilterExpression } } : {}),
  };
};

export const config = {
  title: 'v2_billing_indexes',
  creates: [
    byName('utilityreadings', 'uniq_utility_reading_idempotency'),
    byName('utilityreadings', 'uniq_approved_billable_utility_reading'),
    byName('utilityrates', 'uniq_utility_rate_effective_version'),
    byName('chargeadjustments', 'uniq_charge_adjustment_client_idempotency'),
    byName('billingstatements', 'uniq_billing_statement_revision'),
  ],
  drops: [],
  preflight: async (db) => [
    {
      check: 'duplicate_utility_reading_idempotency',
      samples: await dupGroups(
        db, 'utilityreadings',
        { idempotencyKey: { $type: 'string' } },
        { c: '$clientId', k: '$idempotencyKey' }
      ),
    },
    {
      check: 'duplicate_approved_billable_reading',
      samples: await dupGroups(
        db, 'utilityreadings',
        { status: 'APPROVED', kind: { $in: ['REGULAR', 'CLOSING'] } },
        { c: '$clientId', h: '$houseId', u: '$utilityType', t: '$tenancyId', p: '$period', k: '$kind' }
      ),
    },
    {
      check: 'duplicate_utility_rate_effective_version',
      samples: await dupGroups(
        db, 'utilityrates', {},
        { c: '$clientId', e: '$estateId', u: '$utilityType', p: '$effectiveFromPeriod', v: '$version' }
      ),
    },
    {
      check: 'duplicate_charge_adjustment_idempotency',
      samples: await dupGroups(
        db, 'chargeadjustments', {},
        { c: '$clientId', k: '$idempotencyKey' }
      ),
    },
    {
      check: 'duplicate_billing_statement_revision',
      samples: await dupGroups(
        db, 'billingstatements', {},
        { c: '$clientId', t: '$tenancyId', p: '$period', r: '$revision' }
      ),
    },
  ],
  verify: async () => {
    const report = await inspectV2Indexes();
    if (report.aligned) return [];
    const detail = [
      ...(report.missing || []).map((name) => `missing ${name}`),
      ...(report.misconfigured || []).map((name) => `misconfigured ${name}`),
    ];
    return detail.length ? detail : [report.reason || 'V2 billing indexes not aligned'];
  },
};

if (import.meta.url === `file://${process.argv[1]}`) {
  runIndexMigration(config).catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
}
