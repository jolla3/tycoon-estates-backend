// Batch 0 auth hardening: session regeneration on login and account-scoped auth throttling.
import '../../setup.js';
import { jest } from '@jest/globals';

const getRedisClient = jest.fn(() => {
  throw new Error('Redis intentionally unavailable in this test');
});
jest.unstable_mockModule('../../../src/config/redis.js', () => ({ getRedisClient }));

const login = jest.fn();
const audit = jest.fn(async () => {});
jest.unstable_mockModule('../../../src/services/auth.service.js', () => ({
  authService: { login, signup: jest.fn() },
}));
jest.unstable_mockModule('../../../src/services/audit.service.js', () => ({ audit }));

const { default: express } = await import('express');
const { default: request } = await import('supertest');
const { authController } = await import('../../../src/controllers/auth.controller.js');
const {
  authRateLimiter,
  authAccountKey,
  BoundedMemoryRateStore,
} = await import('../../../src/middlewares/rateLimiter.js');

describe('session regeneration on login', () => {
  beforeEach(() => {
    login.mockReset();
    audit.mockReset();
  });

  test('login regenerates the session before storing the authenticated user id', async () => {
    const order = [];
    const oldSession = { marker: 'pre-auth' };
    const freshSession = {
      save: jest.fn(async (cb) => { order.push('save'); cb(null); }),
    };
    const req = {
      body: { email: 'owner@example.test', password: 'secret' },
      ip: '127.0.0.1',
      headers: { 'user-agent': 'jest' },
      session: {
        ...oldSession,
        regenerate: jest.fn((cb) => {
          order.push('regenerate');
          req.session = freshSession;
          cb(null);
        }),
      },
    };
    const json = jest.fn();
    const res = { status: jest.fn(() => ({ json })) };
    json.mockImplementation((body) => body);
    const next = jest.fn();
    login.mockResolvedValue({ _id: 'user-1', clientId: 'client-1', role: 'CLIENT_OWNER' });

    await authController.login(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(order).toEqual(['regenerate', 'save']);
    expect(freshSession.userId).toBe('user-1');
    expect(oldSession.userId).toBeUndefined();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'LOGIN', userId: 'user-1' }));
  });

  test('a regeneration failure does not authenticate the session', async () => {
    const req = {
      body: { email: 'owner@example.test', password: 'secret' },
      headers: {},
      ip: '127.0.0.1',
      session: {
        regenerate: jest.fn((cb) => cb(new Error('store down'))),
        save: jest.fn(),
      },
    };
    const next = jest.fn();
    login.mockResolvedValue({ _id: 'user-1', clientId: 'client-1', role: 'CLIENT_OWNER' });

    await authController.login(req, { status: jest.fn() }, next);

    expect(req.session.userId).toBeUndefined();
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: 'store down' }));
  });
});

describe('account-scoped auth throttling with bounded fallback', () => {
  test('keys are hashed normalised email, never raw email, and fall back to IP', () => {
    const a = authAccountKey({ body: { email: '  Alice@Example.COM ' }, ip: '203.0.113.1' });
    const b = authAccountKey({ body: { email: 'alice@example.com' }, ip: '203.0.113.2' });
    expect(a).toBe(b);
    expect(a).toMatch(/^acct:[0-9a-f]{32}$/);
    expect(a).not.toContain('alice');
    expect(authAccountKey({ body: {}, ip: '203.0.113.9' })).toBe('ip:203.0.113.9');
  });

  test('bounded memory store expires windows, refreshes LRU order and caps keys', () => {
    const store = new BoundedMemoryRateStore({ maxKeys: 2 });
    expect(store.increment('a', 60_000).totalHits).toBe(1);
    expect(store.increment('a', 60_000).totalHits).toBe(2);
    store.increment('b', 60_000);
    store.increment('a', 60_000); // refresh a
    store.increment('c', 60_000); // evicts b
    expect(store.buckets.has('b')).toBe(false);
    expect(store.buckets.has('a')).toBe(true);
    expect(store.buckets.has('c')).toBe(true);
    expect(store.buckets.size).toBe(2);
    store.resetKey('a');
    store.decrement('c');
    expect(store.buckets.get('c').totalHits).toBe(0);
    expect(store.increment('d', 0).totalHits).toBe(1);
    expect(store.increment('d', 60_000).totalHits).toBe(1);
  });

  test('fallback enforces the limit per account, not per IP', async () => {
    const app = express();
    app.set('trust proxy', true);
    app.use(express.json());
    app.use(authRateLimiter);
    app.post('/login', (req, res) => res.json({ ok: true, email: req.body.email }));

    for (let i = 0; i < 20; i += 1) {
      const res = await request(app)
        .post('/login')
        .set('X-Forwarded-For', `198.51.100.${i + 1}`)
        .send({ email: i % 2 === 0 ? 'Victim@Example.test' : ' victim@example.test ' });
      expect(res.status).toBe(200);
    }
    const blocked = await request(app)
      .post('/login')
      .set('X-Forwarded-For', '203.0.113.50')
      .send({ email: 'victim@example.test' });
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe('RATE_LIMITED');

    const other = await request(app)
      .post('/login')
      .set('X-Forwarded-For', '203.0.113.50')
      .send({ email: 'someone-else@example.test' });
    expect(other.status).toBe(200);
  });
});
