/**
 * HTTP-level regressions for:
 *  - GET /api/v1/payments exact validated query (no over-broad rejection),
 *  - the three transaction-guarded V2 billing endpoints, proving route wiring
 *    and actionable 503 responses when MongoDB transactions are unavailable
 *    while successful responses pass through when the dependency is ready.
 * No database is used; middleware, readiness probes and services are stubbed.
 */
import '../../setup.js';
import { jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';

const CLIENT = new mongoose.Types.ObjectId();
const USER = new mongoose.Types.ObjectId();
const ESTATE = new mongoose.Types.ObjectId();
const READING = new mongoose.Types.ObjectId();

let transactionsSupported = false;
const auditMock = jest.fn(async () => {});

jest.unstable_mockModule('../../../src/middlewares/authenticate.js', () => ({
  authenticate: (req, _res, next) => {
    req.currentUser = { _id: USER, role: 'CLIENT_OWNER' };
    next();
  },
}));
jest.unstable_mockModule('../../../src/middlewares/clientContext.js', () => ({
  clientContext: (req, _res, next) => {
    req.clientId = CLIENT;
    req.estateFilter = null;
    next();
  },
}));
jest.unstable_mockModule('../../../src/services/audit.service.js', () => ({
  audit: auditMock,
  auditRequired: auditMock,
  listAuditLogs: jest.fn(async () => []),
}));
jest.unstable_mockModule('../../../src/config/database.js', () => ({
  supportsMongoTransactions: () => transactionsSupported,
}));
jest.unstable_mockModule('../../../src/utils/v2IndexReadiness.js', () => ({
  assertV2IndexesAligned: jest.fn(async () => {}),
}));
jest.unstable_mockModule('../../../src/utils/billingIndexReadiness.js', () => ({
  assertBillingIndexesAligned: jest.fn(async () => {}),
}));

const { errorHandler } = await import('../../../src/middlewares/errorHandler.js');
const { default: paymentRoutes } = await import('../../../src/routes/payment.routes.js');
const { default: billingRoutes } = await import('../../../src/routes/billing.routes.js');
const { default: billingWorkflowRoutes } = await import('../../../src/routes/billingWorkflow.routes.js');
const { paymentService } = await import('../../../src/services/payment.service.js');
const { rentService } = await import('../../../src/services/rent.service.js');
const { utilityReadingService } = await import('../../../src/services/utilityReading.service.js');
const { utilityBillingService } = await import('../../../src/services/utilityBilling.service.js');
const { Estate } = await import('../../../src/models/Estate.js');

const app = express();
app.use(express.json());
app.use('/api/v1/payments', paymentRoutes);
app.use('/api/v1/billing', billingRoutes);
app.use('/api/v1', billingWorkflowRoutes);
app.use(errorHandler);

afterEach(() => {
  transactionsSupported = false;
  jest.restoreAllMocks();
  auditMock.mockClear();
});

describe('Payments list query contract', () => {
  const exactQuery = 'page=1&limit=20&sort=NEWEST&allocation=ALL&reconciliation=ALL&period=2026-12&startDate=2026-12-01&endDate=2026-12-31';

  test('accepts the exact December 2026 Money In query and preserves every filter', async () => {
    const payload = {
      items: [],
      pagination: { page: 1, limit: 20, total: 0, totalPages: 0 },
    };
    const spy = jest.spyOn(paymentService, 'list').mockResolvedValue(payload);
    const res = await request(app).get(`/api/v1/payments?${exactQuery}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual(payload);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][2]).toMatchObject({
      page: 1,
      limit: 20,
      sort: 'NEWEST',
      allocation: 'ALL',
      reconciliation: 'ALL',
      period: '2026-12',
      startDate: '2026-12-01',
      endDate: '2026-12-31',
    });
  });

  test('still rejects unknown parameters and malformed dates', async () => {
    const spy = jest.spyOn(paymentService, 'list').mockResolvedValue({ items: [], pagination: {} });
    const unknown = await request(app).get(`/api/v1/payments?${exactQuery}&unexpected=1`);
    expect(unknown.status).toBe(422);
    const badDate = await request(app).get('/api/v1/payments?startDate=2026-13-40');
    expect(badDate.status).toBe(422);
    const badPeriod = await request(app).get('/api/v1/payments?period=2026-13');
    expect(badPeriod.status).toBe(422);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('Transaction-guarded V2 billing routes', () => {
  const chain = (result) => {
    const c = {
      lean: () => c,
      sort: () => c,
      skip: () => c,
      limit: () => c,
      then: (resolve, reject) => Promise.resolve(result).then(resolve, reject),
    };
    return c;
  };

  test('POST /billing/generate returns 503 when transactions are unavailable, 200 when ready', async () => {
    jest.spyOn(Estate, 'find').mockReturnValue(chain([{ _id: ESTATE, name: 'Estate' }]));
    transactionsSupported = false;
    const unavailable = await request(app)
      .post('/api/v1/billing/generate')
      .send({ estateId: String(ESTATE), period: '2026-12' });
    expect(unavailable.status).toBe(503);
    expect(unavailable.body.error.code).toBe('SERVICE_UNAVAILABLE');
    expect(transactionsSupported).toBe(false);

    transactionsSupported = true;
    const generated = {
      period: '2026-12', chargePeriods: ['2026-12'], created: 0, estates: [],
    };
    const spy = jest.spyOn(rentService, 'generateForClient').mockResolvedValue(generated);
    const ok = await request(app)
      .post('/api/v1/billing/generate')
      .send({ estateId: String(ESTATE), period: '2026-12' });
    expect(ok.status).toBe(200);
    expect(ok.body.data).toEqual(generated);
    expect(spy).toHaveBeenCalledWith(CLIENT, expect.objectContaining({
      estateId: String(ESTATE), period: '2026-12', estateFilter: null,
    }));
  });

  test('POST /readings/:id/approve returns 503 without transactions and 200 when ready', async () => {
    jest.spyOn(utilityReadingService, 'approve').mockRestore();
    const actualApprove = utilityReadingService.approve;
    transactionsSupported = false;
    const unavailable = await request(app)
      .post(`/api/v1/readings/${READING}/approve`)
      .send({});
    expect(unavailable.status).toBe(503);
    expect(unavailable.body.error.code).toBe('SERVICE_UNAVAILABLE');
    expect(unavailable.body.error.message).toMatch(/transactions required/i);

    const approved = { _id: READING, status: 'APPROVED' };
    const spy = jest.spyOn(utilityReadingService, 'approve').mockResolvedValue(approved);
    const ok = await request(app)
      .post(`/api/v1/readings/${READING}/approve`)
      .send({});
    expect(ok.status).toBe(200);
    expect(ok.body.data).toEqual({ _id: String(READING), status: 'APPROVED' });
    expect(spy).toHaveBeenCalledWith(CLIENT, String(READING), null, expect.objectContaining({ _id: USER }));
    expect(typeof actualApprove).toBe('function');
  });

  test('POST /billing/utilities/finalize returns 503 without transactions and 200 when ready', async () => {
    jest.spyOn(utilityBillingService, 'finalize').mockRestore();
    transactionsSupported = false;
    const unavailable = await request(app)
      .post('/api/v1/billing/utilities/finalize')
      .send({ estateId: String(ESTATE), period: '2026-12' });
    expect(unavailable.status).toBe(503);
    expect(unavailable.body.error.code).toBe('SERVICE_UNAVAILABLE');
    expect(unavailable.body.error.message).toMatch(/transactions required/i);

    transactionsSupported = true;
    const result = { estateId: String(ESTATE), period: '2026-12', created: 0 };
    const spy = jest.spyOn(utilityBillingService, 'finalize').mockResolvedValue(result);
    const ok = await request(app)
      .post('/api/v1/billing/utilities/finalize')
      .send({ estateId: String(ESTATE), period: '2026-12' });
    expect(ok.status).toBe(200);
    expect(ok.body.data).toEqual(result);
    expect(spy).toHaveBeenCalledWith(
      CLIENT, null, expect.objectContaining({ estateId: String(ESTATE), period: '2026-12' }),
      expect.objectContaining({ _id: USER }), expect.any(Object)
    );
  });

  test('finalize requires a valid estateId before reaching the service', async () => {
    const spy = jest.spyOn(utilityBillingService, 'finalize').mockResolvedValue({});
    const res = await request(app).post('/api/v1/billing/utilities/finalize').send({});
    expect(res.status).toBe(422);
    expect(spy).not.toHaveBeenCalled();
  });
});
