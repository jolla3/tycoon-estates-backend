import '../setup.js';
import { jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';

const requireProductCalls = [];

jest.unstable_mockModule('../../src/middlewares/authenticate.js', () => ({
  authenticate: (req, _res, next) => { req.currentUser = { _id: 'user-1', role: 'CLIENT_OWNER' }; next(); },
}));
jest.unstable_mockModule('../../src/middlewares/clientContext.js', () => ({
  clientContext: (req, _res, next) => { req.clientId = 'client-1'; req.estateFilter = null; next(); },
}));
jest.unstable_mockModule('../../src/middlewares/requireProduct.js', () => ({
  requireProduct: (product) => {
    requireProductCalls.push(product);
    return (req, res, next) => {
      if (req.headers['x-deny-product'] === product) {
        return res.status(403).json({ error: 'PRODUCT_NOT_ENTITLED', product });
      }
      return next();
    };
  },
}));

const { errorHandler } = await import('../../src/middlewares/errorHandler.js');
const { default: reportRoutes } = await import('../../src/routes/report.routes.js');
const { reportService } = await import('../../src/services/report.service.js');

const app = express();
app.use(express.json());
app.use('/api/v1/reports', reportRoutes);
app.use(errorHandler);

afterEach(() => jest.restoreAllMocks());

describe('Reports V2 capability-gated routes', () => {
  test('utilities report is exposed without product gate', async () => {
    const spy = jest.spyOn(reportService, 'utilities').mockResolvedValue({ period: '2026-12', byUtilityType: {} });
    const res = await request(app).get('/api/v1/reports/utilities?period=2026-12');
    expect(res.status).toBe(200);
    expect(spy).toHaveBeenCalledWith('client-1', null, '2026-12');
    expect(res.body.data.period).toBe('2026-12');
  });

  test('dashboard, payments and sms reports forward period query scope', async () => {
    const dashSpy = jest.spyOn(reportService, 'dashboard').mockResolvedValue({ period: '2026-12', insights: [] });
    const paySpy = jest.spyOn(reportService, 'payments').mockResolvedValue([]);
    const smsSpy = jest.spyOn(reportService, 'sms').mockResolvedValue({ period: '2026-12', total: 0 });

    const dash = await request(app).get('/api/v1/reports/dashboard?period=2026-12');
    expect(dash.status).toBe(200);
    expect(dashSpy).toHaveBeenCalledWith('client-1', null, '2026-12');

    const payments = await request(app).get('/api/v1/reports/payments?period=2026-12&limit=25');
    expect(payments.status).toBe(200);
    expect(paySpy).toHaveBeenCalledWith('client-1', null, expect.objectContaining({ period: '2026-12', limit: '25' }));

    const sms = await request(app).get('/api/v1/reports/sms?period=2026-12');
    expect(sms.status).toBe(200);
    expect(smsSpy).toHaveBeenCalledWith('client-1', null, expect.objectContaining({ period: '2026-12' }));
  });

  test('mpesa and banking reports use requireProduct and deny unentitled clients', async () => {
    jest.spyOn(reportService, 'mpesa').mockResolvedValue({ period: '2026-12' });
    jest.spyOn(reportService, 'banking').mockResolvedValue({ period: '2026-12' });

    const mpesaDenied = await request(app).get('/api/v1/reports/mpesa').set('x-deny-product', 'MPESA');
    expect(mpesaDenied.status).toBe(403);
    expect(mpesaDenied.body.product).toBe('MPESA');

    const bankingDenied = await request(app).get('/api/v1/reports/banking').set('x-deny-product', 'BANKING');
    expect(bankingDenied.status).toBe(403);
    expect(bankingDenied.body.product).toBe('BANKING');

    const mpesaOk = await request(app).get('/api/v1/reports/mpesa?period=2026-12');
    expect(mpesaOk.status).toBe(200);
    const bankingOk = await request(app).get('/api/v1/reports/banking?period=2026-12');
    expect(bankingOk.status).toBe(200);
    expect(requireProductCalls).toEqual(['MPESA', 'BANKING']);
  });
});
