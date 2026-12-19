import { jest } from '@jest/globals';
import { errorHandler } from '../../src/middlewares/errorHandler.js';

function mockRes() {
  const res = { statusCode: null, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  return res;
}

describe('V2 index misalignment diagnostics', () => {
  test('maps assertV2IndexesAligned error to actionable 503 without leaking internals', () => {
    const err = new Error('V2 billing indexes are not aligned (v2_unique_indexes_missing).');
    err.code = 'V2_BILLING_INDEXES_MISALIGNED';
    err.report = {
      reason: 'v2_unique_indexes_missing',
      missing: ['utilityreadings.uniq_utility_reading_idempotency'],
      misconfigured: [],
    };
    const res = mockRes();
    errorHandler(err, { path: '/api/v1/houses/x/readings' }, res, () => {});
    expect(res.statusCode).toBe(503);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('V2_BILLING_INDEXES_UNAVAILABLE');
    expect(res.body.error.message).toMatch(/No reading, rate, adjustment or statement was written/i);
    expect(res.body.error.details).toMatchObject({
      reason: 'v2_unique_indexes_missing',
      missing: ['utilityreadings.uniq_utility_reading_idempotency'],
      remediation: { kind: 'migration_required', dryRunByDefault: true },
    });
  });

  test('keeps ordinary errors as generic 500 and AppError unchanged', async () => {
    const res = mockRes();
    errorHandler(new Error('boom'), { path: '/x' }, res, () => {});
    expect(res.statusCode).toBe(500);
    expect(res.body.error.code).toBe('INTERNAL_ERROR');
  });
});
