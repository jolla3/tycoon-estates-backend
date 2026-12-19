// Batch 0 estate scoping: staff can only connect/reference banking records in their scope.
import '../../setup.js';
import { jest } from '@jest/globals';

const bankService = {
  list: jest.fn(),
  connectAccount: jest.fn(),
  sync: jest.fn(),
  importStatement: jest.fn(),
};
const audit = jest.fn(async () => {});
jest.unstable_mockModule('../../../src/services/bank.service.js', () => ({ bankService }));
jest.unstable_mockModule('../../../src/services/audit.service.js', () => ({ audit }));

const bankConnection = {
  _id: 'conn-1', clientId: 'client-1', provider: 'COOP', status: 'active',
  credentialVersion: 1, authMeta: {}, createdAt: new Date(), updatedAt: new Date(),
};
const bankConnectionFind = jest.fn();
const bankConnectionFindOne = jest.fn();
const bankAccountDistinct = jest.fn();
const bankAccountExists = jest.fn();
jest.unstable_mockModule('../../../src/models/BankConnection.js', () => ({
  BankConnection: {
    find: bankConnectionFind,
    findOne: bankConnectionFindOne,
    findById: jest.fn(),
  },
  sanitizeBankConnection: jest.fn((doc) => doc),
}));
jest.unstable_mockModule('../../../src/models/BankAccount.js', () => ({
  BankAccount: { distinct: bankAccountDistinct, exists: bankAccountExists },
}));
jest.unstable_mockModule('../../../src/services/banking/bank.factory.js', () => ({
  assertProviderOperational: jest.fn(),
  createBankProviderForConnection: jest.fn(),
}));
jest.unstable_mockModule('../../../src/services/banking/secretsManager.js', () => ({
  allocateCredentialsRef: jest.fn(),
  putConnectionSecret: jest.fn(),
  getConnectionSecret: jest.fn(),
  deleteConnectionSecret: jest.fn(),
}));
jest.unstable_mockModule('../../../src/config/logger.js', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn() },
}));

const { isEstateInScope } = await import('../../../src/utils/estateFilter.js');
const { connectionService } = await import('../../../src/services/connection.service.js');
const { bankController } = await import('../../../src/controllers/bank.controller.js');

function fakeRes() {
  const json = jest.fn();
  const res = { status: jest.fn(() => ({ json })), json };
  return res;
}

beforeEach(() => {
  bankService.list.mockReset();
  bankService.connectAccount.mockReset();
  audit.mockReset();
  bankConnectionFind.mockReset();
  bankConnectionFindOne.mockReset();
  bankAccountDistinct.mockReset();
  bankAccountExists.mockReset();
});

describe('isEstateInScope', () => {
  test('unrestricted allows; restricted accepts string/array matches only', () => {
    expect(isEstateInScope(null, 'e1')).toBe(true);
    expect(isEstateInScope([], 'e1')).toBe(false);
    expect(isEstateInScope(['e1', 'e2'], 'e2')).toBe(true);
    expect(isEstateInScope(['e1'], 'e2')).toBe(false);
    expect(isEstateInScope('e1', 'e1')).toBe(true);
    expect(isEstateInScope('e1', 'e2')).toBe(false);
    expect(isEstateInScope('e1', null)).toBe(false);
  });
});

describe('bankController.connect and list estate scope', () => {
  test('rejects missing estateId before calling the bank service', async () => {
    const req = { body: { provider: 'COOP' }, clientId: 'client-1', estateFilter: ['e1'], currentUser: { _id: 'u1' }, headers: {} };
    const next = jest.fn();
    await bankController.connect(req, fakeRes(), next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ code: 'INVALID_REQUEST', status: 422 }));
    expect(bankService.connectAccount).not.toHaveBeenCalled();
  });

  test('rejects estateId outside the caller estate scope', async () => {
    const req = { body: { estateId: 'e2', provider: 'COOP' }, clientId: 'client-1', estateFilter: ['e1'], currentUser: { _id: 'u1' }, headers: {} };
    const next = jest.fn();
    await bankController.connect(req, fakeRes(), next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ code: 'ESTATE_NOT_FOUND', status: 404 }));
    expect(bankService.connectAccount).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  test('connects only within scope and strips estateId from service options', async () => {
    bankService.connectAccount.mockResolvedValue({ _id: 'acc-1', id: 'acc-1' });
    const req = {
      body: { estateId: 'e1', provider: 'COOP', accountNumber: '123', connectionId: 'conn-1' },
      clientId: 'client-1', estateFilter: ['e1'], currentUser: { _id: 'u1' }, headers: {}, ip: '127.0.0.1',
    };
    const res = fakeRes();
    const next = jest.fn();
    await bankController.connect(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(bankService.connectAccount).toHaveBeenCalledWith('client-1', 'e1', {
      provider: 'COOP', accountNumber: '123', connectionId: 'conn-1',
    });
    expect(res.status).toHaveBeenCalledWith(201);
  });

  test('list passes the enforced estate filter through', async () => {
    bankService.list.mockResolvedValue([]);
    const req = { clientId: 'client-1', estateFilter: ['e1'] };
    const next = jest.fn();
    await bankController.list(req, fakeRes(), next);
    expect(next).not.toHaveBeenCalled();
    expect(bankService.list).toHaveBeenCalledWith('client-1', ['e1']);
  });
});

describe('connectionService estate-scoped reads', () => {
  test('list restricts connections to those linked to a scoped BankAccount', async () => {
    const sort = jest.fn(async () => [bankConnection]);
    bankConnectionFind.mockReturnValue({ sort });
    bankAccountDistinct.mockResolvedValue(['conn-1']);

    const rows = await connectionService.list('client-1', ['e1']);

    expect(bankAccountDistinct).toHaveBeenCalledWith('connectionId', {
      clientId: 'client-1', estateId: { $in: ['e1'] }, connectionId: { $ne: null },
    });
    expect(bankConnectionFind).toHaveBeenCalledWith({ clientId: 'client-1', _id: { $in: ['conn-1'] } });
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe('conn-1');
  });

  test('list without a filter does not query BankAccount and returns all client connections', async () => {
    const sort = jest.fn(async () => [bankConnection]);
    bankConnectionFind.mockReturnValue({ sort });
    await connectionService.list('client-1', null);
    expect(bankAccountDistinct).not.toHaveBeenCalled();
    expect(bankConnectionFind).toHaveBeenCalledWith({ clientId: 'client-1' });
  });

  test('get returns NotFound when the connection has no account in scope', async () => {
    bankConnectionFindOne.mockResolvedValue(bankConnection);
    bankAccountExists.mockResolvedValue(null);
    await expect(connectionService.get('client-1', 'conn-1', ['e1']))
      .rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
    expect(bankAccountExists).toHaveBeenCalledWith({
      clientId: 'client-1', connectionId: 'conn-1', estateId: { $in: ['e1'] },
    });
  });

  test('get returns the connection when an account is in scope and enforces clientId', async () => {
    bankConnectionFindOne.mockResolvedValue(bankConnection);
    bankAccountExists.mockResolvedValue({ _id: 'acc-1' });
    await expect(connectionService.get('client-1', 'conn-1', ['e1'])).resolves.toBe(bankConnection);
    expect(bankConnectionFindOne).toHaveBeenCalledWith({ _id: 'conn-1', clientId: 'client-1' });
  });
});
