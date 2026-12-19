// Batch 0 security foundations: strict CSRF double-submit and production docs gating.
import '../../setup.js';

process.env.FRONTEND_URL = 'https://app.example.test';

const { jest } = await import('@jest/globals');
const { default: express } = await import('express');
const { default: cookieParser } = await import('cookie-parser');
const { default: request } = await import('supertest');

const { issueCsrfCookie, csrfProtection } = await import('../../../src/middlewares/csrf.js');
const { apiDocsAllowed, resolveFrontendUrl } = await import('../../../src/config/environment.js');
const { checkSessionStoreReady } = await import('../../../src/app.js');

const ALLOWED = 'https://app.example.test';
const FOREIGN = 'https://evil.example.test';

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(issueCsrfCookie);
  app.get('/health', (_req, res) => res.json({ status: 'ok' }));
  app.get('/ready', (_req, res) => res.json({ status: 'ready' }));
  app.use('/api/v1', csrfProtection);
  app.get('/api/v1/ping', (_req, res) => res.json({ ok: true }));
  app.post('/api/v1/auth/login', (_req, res) => res.json({ ok: true }));
  app.post('/api/v1/deposits/:tenantId/pay', (_req, res) => res.json({ ok: true }));
  return app;
}

async function prime(app) {
  const res = await request(app).get('/api/v1/ping');
  const cookie = (res.headers['set-cookie'] || []).find((c) => c.startsWith('csrf-token='));
  const token = cookie.split(';')[0].split('=')[1];
  return { cookieHeader: `csrf-token=${token}`, token };
}

describe('strict CSRF double-submit', () => {
  test('matching cookie and header succeeds with or without a trusted Origin', async () => {
    const app = buildApp();
    const { cookieHeader, token } = await prime(app);
    const withOrigin = await request(app)
      .post('/api/v1/deposits/t1/pay')
      .set('Origin', ALLOWED)
      .set('Cookie', cookieHeader)
      .set('X-CSRF-Token', token)
      .send({});
    expect(withOrigin.status).toBe(200);
    const noOrigin = await request(app)
      .post('/api/v1/deposits/t1/pay')
      .set('Cookie', cookieHeader)
      .set('X-CSRF-Token', token)
      .send({});
    expect(noOrigin.status).toBe(200);
  });

  test('allow-listed Origin plus CSRF cookie but no header is rejected', async () => {
    const app = buildApp();
    const { cookieHeader } = await prime(app);
    const res = await request(app)
      .post('/api/v1/deposits/t1/pay')
      .set('Origin', ALLOWED)
      .set('Cookie', cookieHeader)
      .send({});
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
  });

  test('header without cookie, cookie without header and mismatched pair are rejected', async () => {
    const app = buildApp();
    const { cookieHeader, token } = await prime(app);
    const headerOnly = await request(app)
      .post('/api/v1/deposits/t1/pay')
      .set('X-CSRF-Token', token)
      .send({});
    expect(headerOnly.status).toBe(403);
    const cookieOnly = await request(app)
      .post('/api/v1/deposits/t1/pay')
      .set('Cookie', cookieHeader)
      .send({});
    expect(cookieOnly.status).toBe(403);
    const mismatch = await request(app)
      .post('/api/v1/deposits/t1/pay')
      .set('Cookie', cookieHeader)
      .set('X-CSRF-Token', `${token}-other`)
      .send({});
    expect(mismatch.status).toBe(403);
  });

  test('untrusted Origin is rejected even with valid CSRF pair', async () => {
    const app = buildApp();
    const { cookieHeader, token } = await prime(app);
    const res = await request(app)
      .post('/api/v1/deposits/t1/pay')
      .set('Origin', FOREIGN)
      .set('Cookie', cookieHeader)
      .set('X-CSRF-Token', token)
      .send({});
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
  });

  test('login remains exempt; public probes never set a CSRF cookie', async () => {
    const app = buildApp();
    const login = await request(app).post('/api/v1/auth/login').send({ email: 'a@b.test' });
    expect(login.status).toBe(200);
    for (const path of ['/health', '/ready']) {
      const probe = await request(app).get(path);
      expect(probe.status).toBe(200);
      expect(probe.headers['set-cookie']).toBeUndefined();
      expect(probe.headers['x-csrf-token']).toBeUndefined();
    }
  });
});

describe('production config and docs exposure', () => {
  test('FRONTEND_URL validation fails closed in production and normalizes origins', () => {
    expect(resolveFrontendUrl({ production: false, raw: '' })).toBe('http://localhost:5173');
    expect(() => resolveFrontendUrl({ production: true, raw: '' })).toThrow(/FRONTEND_URL is required/);
    expect(() => resolveFrontendUrl({ production: true, raw: 'http://app.example.test' })).toThrow(/https/);
    expect(() => resolveFrontendUrl({ production: true, raw: 'https://localhost:3000' })).toThrow(/public https/);
    expect(() => resolveFrontendUrl({ production: true, raw: 'https://app.example.test/path' })).toThrow(/bare/);
    expect(() => resolveFrontendUrl({ production: true, raw: 'https://user:pass@app.example.test' })).toThrow(/bare/);
    expect(resolveFrontendUrl({ production: true, raw: 'https://app.example.test/' }))
      .toBe('https://app.example.test');
    expect(resolveFrontendUrl({ production: false, raw: 'http://localhost:3000, https://app.example.test' }))
      .toBe('http://localhost:3000,https://app.example.test');
  });

  test('API docs are hidden in production unless explicitly enabled', () => {
    expect(apiDocsAllowed({ production: true, enabled: false })).toBe(false);
    expect(apiDocsAllowed({ production: true, enabled: true })).toBe(true);
    expect(apiDocsAllowed({ production: false, enabled: false })).toBe(true);
  });

  test('session-store readiness probe resolves true only when Mongo is answerable', async () => {
    expect(await checkSessionStoreReady(null)).toBe(false);
    expect(await checkSessionStoreReady({})).toBe(false);
    expect(await checkSessionStoreReady({
      collectionP: Promise.resolve({ findOne: async () => null }),
    })).toBe(true);
    expect(await checkSessionStoreReady({
      collectionP: Promise.resolve({ findOne: async () => { throw new Error('down'); } }),
    })).toBe(false);
    const timeoutResult = await checkSessionStoreReady({
      collectionP: Promise.resolve({ findOne: () => new Promise(() => {}) }),
    }, 20);
    expect(timeoutResult).toBe(false);
  });

  test('readiness reports financial indexes and session store state', async () => {
    const fs = await import('node:fs');
    const source = fs.readFileSync(new URL('../../../src/app.js', import.meta.url), 'utf8');
    expect(source).toContain('const financialIndexes = areFinancialIndexesReady()');
    expect(source).toContain('const sessionStoreReady = await checkSessionStoreReady(app.locals.sessionStore)');
    expect(source).toContain('const ready = mongo && redis && financialIndexes && sessionStoreReady');
  });
});

// Keep jest imported for future extension without lint noise.
void jest;
