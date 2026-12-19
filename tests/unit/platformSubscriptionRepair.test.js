import '../setup.js';
import { jest } from '@jest/globals';
import mongoose from 'mongoose';
import { Client } from '../../src/models/Client.js';
import { Subscription } from '../../src/models/Subscription.js';
import { AuditLog } from '../../src/models/AuditLog.js';
import { platformService } from '../../src/services/platform.service.js';
import { subscriptionService } from '../../src/services/subscription.service.js';
import { Errors } from '../../src/utils/errors.js';

const clientId = '64b7f0a1c2d3e4f5a6b7c8d9';
const actor = { _id: new mongoose.Types.ObjectId(), role: 'SUPER_ADMIN' };
const makeSession = () => ({
  withTransaction: async (cb) => cb(),
  endSession: jest.fn(async () => {}),
});
const leanChain = (value) => {
  const chain = {
    select: () => chain,
    session: () => chain,
    lean: async () => value,
  };
  return chain;
};

afterEach(() => jest.restoreAllMocks());

describe('Platform missing-subscription repair', () => {
  test('creates a missing subscription transactionally with required audit', async () => {
    const session = makeSession();
    jest.spyOn(mongoose, 'startSession').mockResolvedValue(session);
    jest.spyOn(Client, 'findById').mockReturnValue(leanChain({ _id: clientId, name: 'Acme' }));
    jest.spyOn(Subscription, 'findOne').mockReturnValue(leanChain(null));
    const created = {
      _id: new mongoose.Types.ObjectId(), clientId, plan: 'basic', status: 'active',
      products: ['BANKING'], startDate: new Date('2026-12-01'), endDate: null,
      assignedByUserId: actor._id, lastChangedByUserId: actor._id,
      createdAt: new Date(), toObject() { return { ...created }; },
    };
    const createSpy = jest.spyOn(subscriptionService, 'createForManager').mockResolvedValue(created);
    const auditSpy = jest.spyOn(AuditLog, 'create').mockResolvedValue([]);

    const result = await platformService.repairClientSubscription(
      clientId, { plan: 'basic', products: ['BANKING'] }, actor, { ip: '127.0.0.1' }
    );

    expect(createSpy).toHaveBeenCalledWith(
      clientId,
      { plan: 'basic', products: ['BANKING'] },
      actor,
      { session }
    );
    expect(auditSpy).toHaveBeenCalledTimes(1);
    const auditDoc = auditSpy.mock.calls[0][0][0];
    expect(auditDoc.action).toBe('SUBSCRIPTION_REPAIRED_BY_MANAGER');
    expect(result.repaired).toBe(true);
    expect(result.products).toEqual(['BANKING']);
    expect(session.endSession).toHaveBeenCalled();
  });

  test('refuses to overwrite an existing subscription row', async () => {
    const session = makeSession();
    jest.spyOn(mongoose, 'startSession').mockResolvedValue(session);
    jest.spyOn(Client, 'findById').mockReturnValue(leanChain({ _id: clientId, name: 'Acme' }));
    jest.spyOn(Subscription, 'findOne').mockReturnValue(leanChain({ _id: new mongoose.Types.ObjectId() }));
    const createSpy = jest.spyOn(subscriptionService, 'createForManager');

    await expect(
      platformService.repairClientSubscription(clientId, {}, actor, {})
    ).rejects.toMatchObject({ code: Errors.Conflict('x').code });
    expect(createSpy).not.toHaveBeenCalled();
    expect(session.endSession).toHaveBeenCalled();
  });
});
