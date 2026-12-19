import {
  UtilityReading,
  UTILITY_READING_INDEXES,
} from '../../src/models/UtilityReading.js';
import { UtilityRate } from '../../src/models/UtilityRate.js';
import { ChargeAdjustment } from '../../src/models/ChargeAdjustment.js';
import { BillingStatement } from '../../src/models/BillingStatement.js';
import { RentCharge } from '../../src/models/RentCharge.js';
import { Estate } from '../../src/models/Estate.js';
import { Tenant } from '../../src/models/Tenant.js';
import { SmsMessage } from '../../src/models/SmsMessage.js';
import {
  V2_REQUIRED_INDEXES,
  _setV2IndexReportForTests,
  areV2IndexesAligned,
} from '../../src/utils/v2IndexReadiness.js';
import { config as v2MigrationConfig } from '../../scripts/migrations/20261218_v2_billing_indexes.js';

const oid = () => '64b7f0a1c2d3e4f5a6b7c8d9';

describe('V2 billing models and additive defaults', () => {
  test('legacy-compatible defaults keep fixed billing and manual SMS mode', () => {
    expect(new RentCharge({ amountDueCents: 1, balanceCents: 1 }).billingMethod).toBe('FIXED');
    expect(new Estate({}).billingSmsMode).toBe('MANUAL');
    expect(new Tenant({}).smsOptOut).toBe(false);
    expect(new SmsMessage({ phoneNumber: '1', message: 'x', idempotencyKey: 'k' }).statementId).toBeNull();
  });

  test('UtilityReading validates scope, reading and status enums', () => {
    const base = {
      clientId: oid(), estateId: oid(), houseId: oid(), tenancyId: oid(),
      utilityType: 'WATER', period: '2026-12', readingMilli: 30250,
    };
    expect(new UtilityReading(base).validateSync()).toBeUndefined();
    expect(new UtilityReading({ ...base, utilityType: 'GAS' }).validateSync()).toBeTruthy();
    expect(new UtilityReading({ ...base, period: '2026-13' }).validateSync()).toBeTruthy();
    expect(new UtilityReading({ ...base, status: 'POSTED' }).validateSync()).toBeTruthy();
    expect(UTILITY_READING_INDEXES.APPROVED_BILLABLE).toBe('uniq_approved_billable_utility_reading');
  });

  test('UtilityRate, ChargeAdjustment and BillingStatement enforce positive and identity fields', () => {
    const rate = new UtilityRate({
      clientId: oid(), estateId: oid(), utilityType: 'ELECTRICITY',
      rateMilliCentsPerUnit: 500, effectiveFromPeriod: '2026-12', version: 1,
    });
    expect(rate.validateSync()).toBeUndefined();
    expect(new UtilityRate({
      clientId: oid(), estateId: oid(), utilityType: 'ELECTRICITY',
      rateMilliCentsPerUnit: 0, effectiveFromPeriod: '2026-12', version: 1,
    }).validateSync()).toBeTruthy();

    const adjustment = new ChargeAdjustment({
      clientId: oid(), estateId: oid(), houseId: oid(), tenancyId: oid(),
      rentChargeId: oid(), period: '2026-12', direction: 'CREDIT',
      amountCents: 100, reasonCode: 'GOODWILL', idempotencyKey: 'adj-1',
    });
    expect(adjustment.validateSync()).toBeUndefined();
    expect(new ChargeAdjustment({
      clientId: oid(), estateId: oid(), houseId: oid(), tenancyId: oid(),
      rentChargeId: oid(), period: '2026-12', direction: 'CREDIT',
      amountCents: 0, reasonCode: 'GOODWILL', idempotencyKey: 'adj-2',
    }).validateSync()).toBeTruthy();

    const statement = new BillingStatement({
      clientId: oid(), estateId: oid(), tenantId: oid(), tenancyId: oid(),
      period: '2026-12', revision: 1,
      lineItems: [{
        rentChargeId: oid(), chargeType: 'WATER', amountDueCents: 100,
        netDueCents: 100, billingMethod: 'METERED',
      }],
    });
    expect(statement.validateSync()).toBeUndefined();
    expect(new BillingStatement({
      clientId: oid(), estateId: oid(), tenantId: oid(), tenancyId: oid(),
      period: '2026-12', revision: 0,
    }).validateSync()).toBeTruthy();
  });

  test('V2 readiness definitions match the manifest-controlled migration', () => {
    _setV2IndexReportForTests({ aligned: false, reason: 'v2_unique_indexes_missing' });
    expect(areV2IndexesAligned()).toBe(false);
    _setV2IndexReportForTests({ aligned: true, reason: 'aligned' });
    expect(areV2IndexesAligned()).toBe(true);
    expect(V2_REQUIRED_INDEXES).toHaveLength(5);
    const migrated = v2MigrationConfig.creates.map((row) => `${row.collection}.${row.name}`);
    expect(migrated.sort()).toEqual(
      V2_REQUIRED_INDEXES.map((row) => `${row.collection}.${row.name}`).sort()
    );
    for (const create of v2MigrationConfig.creates) {
      const spec = V2_REQUIRED_INDEXES.find(
        (row) => row.collection === create.collection && row.name === create.name
      );
      expect(create.key).toEqual(spec.key);
      expect(create.partialFilterExpression).toEqual(spec.partialFilterExpression);
    }
  });
});
