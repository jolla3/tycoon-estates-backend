// Auditable manual charge adjustments. DEBIT raises net due; CREDIT reduces
// only up to the current charge balance and carries any excess to Tenant credit
// through the existing immutable credit movement + settlement allocator.
import mongoose from 'mongoose';
import { ChargeAdjustment, ADJUSTMENT_DIRECTIONS, ADJUSTMENT_REASON_CODES } from '../models/ChargeAdjustment.js';
import { RentCharge } from '../models/RentCharge.js';
import { Tenancy } from '../models/Tenancy.js';
import { Tenant } from '../models/Tenant.js';
import { TenantCreditMovement, CREDIT_MOVEMENT_TYPE } from '../models/TenantCreditMovement.js';
import { PaymentAllocation } from '../models/PaymentAllocation.js';
import { ledgerService } from './ledger.service.js';
import { statusAfterPayment } from '../utils/allocation.js';
import { requirePositiveSafeCents } from '../utils/moneyInt.js';
import { estateFilterClause } from '../utils/estateFilter.js';
import { supportsMongoTransactions } from '../config/database.js';
import { Errors } from '../utils/errors.js';
import { audit } from './audit.service.js';
import { settleTenantAccount } from './tenantCredit.service.js';
import { billingStatementService } from './billingStatement.service.js';
import { assertV2IndexesAligned } from '../utils/v2IndexReadiness.js';

function normalizeInput(body = {}) {
  const direction = String(body.direction || '').toUpperCase();
  if (!ADJUSTMENT_DIRECTIONS.includes(direction)) {
    throw Errors.InvalidRequest('direction must be DEBIT or CREDIT');
  }
  const amountCents = requirePositiveSafeCents(body.amountCents, 'amountCents');
  const reasonCode = String(body.reasonCode || '').toUpperCase();
  if (!ADJUSTMENT_REASON_CODES.includes(reasonCode)) {
    throw Errors.InvalidRequest(`reasonCode must be one of ${ADJUSTMENT_REASON_CODES.join(', ')}`);
  }
  const note = String(body.note || '').trim().slice(0, 500);
  const idempotencyKey = String(body.idempotencyKey || '').trim();
  if (!idempotencyKey || idempotencyKey.length > 200) {
    throw Errors.InvalidRequest('idempotencyKey is required');
  }
  return { direction, amountCents, reasonCode, note, idempotencyKey };
}

function sameAdjustment(a, input, chargeId) {
  return a
    && String(a.rentChargeId) === String(chargeId)
    && a.direction === input.direction
    && a.amountCents === input.amountCents
    && a.reasonCode === input.reasonCode
    && (a.note || '') === input.note;
}

export const chargeAdjustmentService = {
  validateInput: normalizeInput,

  async create(clientId, { chargeId, body, estateFilter = null, actor, reqMeta = {} }) {
    await assertV2IndexesAligned();
    if (supportsMongoTransactions() !== true) {
      throw Errors.ServiceUnavailable('MongoDB transactions required for charge adjustments');
    }
    const input = normalizeInput(body);
    const session = await mongoose.startSession();
    let result;
    try {
      await session.withTransaction(async () => {
        const charge = await RentCharge.findOne({
          _id: chargeId, clientId, ...estateFilterClause(estateFilter),
        }).session(session);
        if (!charge) throw Errors.NotFound('RentCharge not found');

        const tenancy = await Tenancy.findOne({
          _id: charge.tenancyId, clientId, estateId: charge.estateId,
          houseId: charge.houseId, status: { $in: ['ACTIVE', 'CLOSED'] },
        }).session(session).lean();
        if (!tenancy) throw Errors.Conflict('RentCharge tenancy is outside the adjustment scope');

        const existing = await ChargeAdjustment.findOne({
          clientId, idempotencyKey: input.idempotencyKey,
        }).session(session).lean();
        if (existing) {
          if (!sameAdjustment(existing, input, charge._id)) {
            throw Errors.Conflict('idempotencyKey was already used with different adjustment details');
          }
          result = {
            adjustment: existing,
            reused: true,
            statement: existing.statementId
              ? { id: existing.statementId, revision: existing.statementRevision }
              : null,
          };
          return;
        }

        const locked = await RentCharge.findOneAndUpdate(
          {
            _id: charge._id, clientId, estateId: charge.estateId,
            houseId: charge.houseId, tenancyId: charge.tenancyId,
          },
          { $inc: { allocationRev: 1, adjustmentRev: 1 } },
          { session, new: true }
        );
        if (!locked) throw Errors.Conflict('RentCharge left scope during adjustment');

        const paidRows = await PaymentAllocation.aggregate([
          { $match: { rentChargeId: locked._id } },
          { $group: { _id: null, total: { $sum: '$amountCents' } } },
        ]).session(session);
        const paidCents = paidRows[0]?.total || 0;
        const currentNetDue = locked.amountDueCents + (locked.adjustmentCents || 0);
        const currentBalance = currentNetDue - paidCents;
        const currentCreditCents = Math.max(0, currentBalance);

        let appliedChargeCents = 0;
        let creditCarryCents = 0;
        let newAdjustmentCents = locked.adjustmentCents || 0;

        if (input.direction === 'DEBIT') {
          if (!Number.isSafeInteger(currentNetDue + input.amountCents)) {
            throw Errors.Conflict('Adjustment would overflow the charge net due amount');
          }
          appliedChargeCents = input.amountCents;
          newAdjustmentCents += input.amountCents;
        } else {
          appliedChargeCents = Math.min(input.amountCents, currentCreditCents);
          creditCarryCents = input.amountCents - appliedChargeCents;
          newAdjustmentCents -= appliedChargeCents;
        }

        const [adjustment] = await ChargeAdjustment.create([{
          clientId,
          estateId: locked.estateId,
          houseId: locked.houseId,
          tenancyId: locked.tenancyId,
          tenantId: locked.tenantId || tenancy.tenantId || null,
          rentChargeId: locked._id,
          period: locked.period,
          direction: input.direction,
          amountCents: input.amountCents,
          appliedChargeCents,
          creditCarryCents,
          reasonCode: input.reasonCode,
          note: input.note,
          idempotencyKey: input.idempotencyKey,
          status: 'POSTED',
          createdBy: actor?._id || null,
        }], { session });

        // Ledger movement: DEBIT is a negative adjustment against the tenant;
        // CREDIT posts only the portion actually absorbed by the charge.
        if (appliedChargeCents > 0) {
          const ledgerAmount = input.direction === 'DEBIT'
            ? -Math.abs(appliedChargeCents)
            : Math.abs(appliedChargeCents);
          const posted = await ledgerService.postEntry({
            clientId,
            estateId: locked.estateId,
            houseId: locked.houseId,
            tenantId: locked.tenantId || tenancy.tenantId || null,
            tenancyId: locked.tenancyId,
            accountCategory: 'RENT',
            entryType: 'MANUAL_ADJUSTMENT',
            amountCents: ledgerAmount,
            referenceType: 'ChargeAdjustment',
            referenceId: adjustment._id,
            description: `${input.direction} adjustment ${locked.chargeType} ${locked.period}: ${input.reasonCode}`,
            period: locked.period,
          }, { session });
          if (!posted?.entry?._id) throw Errors.Conflict('Adjustment ledger movement was not created');
          // Persist the exact ledger link without mutating business fields.
          await ChargeAdjustment.collection.updateOne(
            { _id: adjustment._id },
            { $set: { ledgerEntryId: posted.entry._id } },
            { session }
          );
          adjustment.ledgerEntryId = posted.entry._id;
        }

        const netDue = locked.amountDueCents + newAdjustmentCents;
        const balance = netDue - paidCents;
        if (!Number.isSafeInteger(netDue) || !Number.isSafeInteger(balance)) {
          throw Errors.Conflict('Charge projection overflow after adjustment');
        }
        locked.adjustmentCents = newAdjustmentCents;
        locked.amountPaidCents = paidCents;
        locked.balanceCents = balance;
        locked.status = statusAfterPayment(netDue, paidCents);
        await locked.save({ session });

        // Excess CREDIT becomes Tenant credit via the immutable movement ledger,
        // then the existing allocator applies it to other eligible obligations.
        if (creditCarryCents > 0) {
          const tenantLock = await Tenant.findOneAndUpdate(
            { _id: adjustment.tenantId, clientId },
            { $inc: { creditRev: 1 } },
            { session, new: true }
          );
          if (!tenantLock) throw Errors.Conflict('Tenant credit account could not be locked');
          const [movement] = await TenantCreditMovement.create([{
            clientId,
            estateId: locked.estateId,
            tenantId: adjustment.tenantId,
            movementType: CREDIT_MOVEMENT_TYPE.ADJUSTMENT,
            amountCents: creditCarryCents,
            tenancyId: locked.tenancyId,
            rentChargeId: locked._id,
            idempotencyKey: `charge_adjustment:${input.idempotencyKey}`,
            creditRevAtWrite: tenantLock.creditRev,
            description: `Adjustment credit carry ${input.reasonCode}`,
          }], { session });
          await ChargeAdjustment.collection.updateOne(
            { _id: adjustment._id },
            { $set: { creditMovementId: movement._id } },
            { session }
          );
          adjustment.creditMovementId = movement._id;
          await settleTenantAccount({
            clientId,
            estateId: locked.estateId,
            tenantId: adjustment.tenantId,
            session,
          });
        }

        const statement = await billingStatementService.issueRevision({
          clientId,
          estateId: locked.estateId,
          houseId: locked.houseId,
          tenancyId: locked.tenancyId,
          tenantId: locked.tenantId || tenancy.tenantId || null,
          period: locked.period,
          reason: `CHARGE_ADJUSTMENT:${input.direction}:${input.reasonCode}`,
          actorId: actor?._id || null,
          session,
        });

        if (statement) {
          await ChargeAdjustment.collection.updateOne(
            { _id: adjustment._id },
            { $set: { statementId: statement._id, statementRevision: statement.revision } },
            { session }
          );
          adjustment.statementId = statement._id;
          adjustment.statementRevision = statement.revision;
        }
        result = {
          adjustment: typeof adjustment.toObject === 'function' ? adjustment.toObject() : adjustment,
          statement: statement ? { id: statement._id, revision: statement.revision } : null,
          reused: false,
        };
      });
    } catch (err) {
      if (Number(err?.code) === 11000 && err?.keyPattern?.idempotencyKey) {
        const existing = await ChargeAdjustment.findOne({
          clientId, idempotencyKey: input.idempotencyKey,
        }).lean();
        if (existing) {
          if (!sameAdjustment(existing, input, existing.rentChargeId)) {
            throw Errors.Conflict('idempotencyKey was already used with different adjustment details');
          }
          result = {
            adjustment: existing,
            reused: true,
            statement: existing.statementId
              ? { id: existing.statementId, revision: existing.statementRevision }
              : null,
          };
        } else {
          throw err;
        }
      } else {
        throw err;
      }
    } finally {
      await session.endSession();
    }

    if (!result.reused) {
      await audit({
        clientId,
        estateId: result.adjustment.estateId,
        userId: actor?._id,
        action: `CHARGE_ADJUSTMENT_${input.direction}`,
        resource: 'ChargeAdjustment',
        resourceId: result.adjustment._id,
        description: `${input.direction} adjustment ${input.amountCents} cents on charge ${chargeId} (${input.reasonCode})`,
        metadata: {
          rentChargeId: chargeId,
          direction: input.direction,
          amountCents: input.amountCents,
          appliedChargeCents: result.adjustment.appliedChargeCents,
          creditCarryCents: result.adjustment.creditCarryCents,
          statement: result.statement,
        },
        ipAddress: reqMeta.ip,
        userAgent: reqMeta.userAgent,
      });
    }
    return result;
  },

  async listForCharge(clientId, chargeId, estateFilter = null) {
    const charge = await RentCharge.findOne({
      _id: chargeId, clientId, ...estateFilterClause(estateFilter),
    }).select('_id estateId').lean();
    if (!charge) throw Errors.NotFound('RentCharge not found');
    return ChargeAdjustment.find({ clientId, estateId: charge.estateId, rentChargeId: charge._id })
      .sort({ createdAt: -1, _id: -1 }).lean();
  },

};
