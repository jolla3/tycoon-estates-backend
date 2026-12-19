// Metered utility billing preview/finalize + manual utility charges.
// Only exact BigInt half-up arithmetic is used; snapshots live on RentCharge.
import mongoose from 'mongoose';
import { Estate } from '../models/Estate.js';
import { House } from '../models/House.js';
import { Tenancy } from '../models/Tenancy.js';
import { RentCharge } from '../models/RentCharge.js';
import { HouseBillingConfig } from '../models/HouseBillingConfig.js';
import { utilityReadingService, resolveBillableTenancy } from './utilityReading.service.js';
import { utilityRateService } from './utilityRate.service.js';
import { resolveHouseBillingPlan } from './houseBillingPlan.service.js';
import {
  calculateUtilityChargeCents, readingToUnits, rateToCurrency,
} from '../utils/utilityCalculation.js';
import { requirePositiveSafeCents } from '../utils/moneyInt.js';
import { estateFilterClause } from '../utils/estateFilter.js';
import { dateUtil } from '../utils/date.js';
import { supportsMongoTransactions } from '../config/database.js';
import { Errors } from '../utils/errors.js';
import { ledgerService } from './ledger.service.js';
import { billingStatementService } from './billingStatement.service.js';
import { audit } from './audit.service.js';
import { assertV2IndexesAligned } from '../utils/v2IndexReadiness.js';

const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const UTILITY_TYPES = ['WATER', 'ELECTRICITY'];
const LABELS = { WATER: 'Water', ELECTRICITY: 'Electricity' };
const UNITS = { WATER: 'm³', ELECTRICITY: 'kWh' };

function parsePeriod(value) {
  const p = String(value || '').trim();
  if (!PERIOD_RE.test(p)) throw Errors.InvalidRequest('period must use YYYY-MM format');
  return p;
}

function dueDayFor(house, estate) {
  if (house?.dueDay != null) return house.dueDay;
  if (estate?.defaultDueDay != null) return estate.defaultDueDay;
  return 5;
}

async function buildUtilityPreview(clientId, estateId, period, estateFilter, session = null) {
  const estateQuery = Estate.findOne({ _id: estateId, clientId, ...estateFilterClause(estateFilter) });
  if (session) estateQuery.session(session);
  const estate = await estateQuery.lean();
  if (!estate) throw Errors.EstateNotFound();

  const monthStart = dateUtil.startOfMonth(period).toDate();
  const monthEnd = dateUtil.startOfMonth(period).add(1, 'month').toDate();
  const tenancyQuery = Tenancy.find({
    clientId, estateId, status: { $in: ['ACTIVE', 'CLOSED'] },
    startAt: { $lt: monthEnd },
    $or: [{ endAt: null }, { endAt: { $gt: monthStart } }],
  }).sort({ houseId: 1, startAt: 1, _id: 1 });
  if (session) tenancyQuery.session(session);
  const tenancies = await tenancyQuery.lean();

  const tenanciesByHouse = new Map();
  for (const t of tenancies) {
    const key = String(t.houseId);
    if (!tenanciesByHouse.has(key)) tenanciesByHouse.set(key, []);
    tenanciesByHouse.get(key).push(t);
  }
  const houseIds = [...tenanciesByHouse.keys()].map((id) => new mongoose.Types.ObjectId(id));
  const houseQuery = House.find({ _id: { $in: houseIds }, clientId, estateId });
  if (session) houseQuery.session(session);
  const houses = await houseQuery.lean();
  const houseById = new Map(houses.map((h) => [String(h._id), h]));

  const existingQuery = RentCharge.find({
    clientId, estateId, period,
    chargeType: { $in: UTILITY_TYPES },
  }).select('tenancyId houseId chargeType billingMethod utilityReadingId amountDueCents');
  if (session) existingQuery.session(session);
  const existingCharges = await existingQuery.lean();
  const existingByTenancyType = new Map();
  for (const c of existingCharges) {
    const key = `${String(c.tenancyId)}::${c.chargeType}`;
    if (!existingByTenancyType.has(key)) existingByTenancyType.set(key, []);
    existingByTenancyType.get(key).push(c);
  }

  const lines = [];
  const conflicts = [];
  const missingReadings = [];
  const missingRates = [];
  const touchedTenancies = new Map();

  for (const [houseKey, houseTenancies] of tenanciesByHouse) {
    const house = houseById.get(houseKey);
    if (!house) continue;
    if (houseTenancies.length > 1) {
      conflicts.push({
        code: 'OVERLAPPING_TENANCIES',
        houseId: house._id,
        houseNumber: house.houseNumber,
        tenancyIds: houseTenancies.map((t) => t._id),
      });
      continue;
    }
    const tenancy = houseTenancies[0];
    let planLines = [];
    try {
      const resolved = await resolveHouseBillingPlan(
        house,
        { kind: 'REGISTRATION', registrationAt: dateUtil.startOfMonth(period).toDate() },
        { session }
      );
      planLines = resolved.lines || [];
    } catch (err) {
      conflicts.push({
        code: 'PLAN_RESOLUTION_CONFLICT',
        houseId: house._id,
        houseNumber: house.houseNumber,
        message: err.message,
      });
      continue;
    }

    for (const utilityType of UTILITY_TYPES) {
      const planLine = planLines.find((line) => line.chargeType === utilityType);
      if (!planLine) continue;
      const billingMethod = planLine.billingMethod || 'FIXED';
      const existing = existingByTenancyType.get(`${String(tenancy._id)}::${utilityType}`) || [];

      if (billingMethod === 'FIXED') {
        const fixedExisting = existing.find((c) => (c.billingMethod || 'FIXED') === 'FIXED');
        lines.push({
          estateId,
          houseId: house._id,
          houseNumber: house.houseNumber,
          tenancyId: tenancy._id,
          tenantId: tenancy.tenantId || null,
          period,
          utilityType,
          billingMethod: 'FIXED',
          unitLabel: planLine.unitLabel || UNITS[utilityType],
          description: planLine.description || `Fixed ${LABELS[utilityType]}`,
          amountDueCents: planLine.amountCents || 0,
          chargeCents: planLine.amountCents || 0,
          alreadyBilled: Boolean(fixedExisting),
          existingChargeId: fixedExisting?._id || null,
          conflict: null,
          chargeable: false,
        });
        continue;
      }

      if (billingMethod === 'MANUAL') {
        lines.push({
          estateId,
          houseId: house._id,
          houseNumber: house.houseNumber,
          tenancyId: tenancy._id,
          tenantId: tenancy.tenantId || null,
          period,
          utilityType,
          billingMethod: 'MANUAL',
          unitLabel: planLine.unitLabel || UNITS[utilityType],
          description: planLine.description || `Manual ${LABELS[utilityType]}`,
          chargeCents: 0,
          requiresManualCharge: true,
          alreadyBilled: false,
          existingChargeId: existing[0]?._id || null,
          conflict: null,
          chargeable: false,
        });
        continue;
      }

      const reading = await utilityReadingService.billableReadingForCycle(
        clientId, { houseId: house._id, utilityType, tenancyId: tenancy._id, period },
        { session }
      );
      if (!reading) {
        missingReadings.push({
          houseId: house._id, houseNumber: house.houseNumber,
          tenancyId: tenancy._id, utilityType,
        });
        continue;
      }
      const rate = await utilityRateService.resolveForPeriod(
        clientId, estateId, utilityType, period, { session }
      );
      if (!rate) {
        missingRates.push({
          houseId: house._id, houseNumber: house.houseNumber,
          tenancyId: tenancy._id, utilityType, readingId: reading._id,
        });
        continue;
      }
      const consumptionMilli = reading.consumptionMilli;
      if (!Number.isSafeInteger(consumptionMilli) || consumptionMilli < 0) {
        conflicts.push({
          code: 'READING_CONSUMPTION_INVALID', houseId: house._id,
          readingId: reading._id, utilityType,
        });
        continue;
      }
      const chargeCents = calculateUtilityChargeCents(
        consumptionMilli, rate.rateMilliCentsPerUnit
      );
      const sameMeterCharge = existing.find((c) =>
        c.billingMethod === 'METERED'
        && String(c.utilityReadingId) === String(reading._id)
        && c.amountDueCents === chargeCents
      );
      const blocking = existing.find((c) => !sameMeterCharge || String(c._id) !== String(sameMeterCharge._id));
      lines.push({
        estateId,
        houseId: house._id,
        houseNumber: house.houseNumber,
        tenancyId: tenancy._id,
        tenantId: tenancy.tenantId || null,
        period,
        utilityType,
        billingMethod: 'METERED',
        unitLabel: planLine.unitLabel || UNITS[utilityType],
        readingId: reading._id,
        readingKind: reading.kind,
        readingMilli: reading.readingMilli,
        previousReadingMilli: reading.previousReadingMilli,
        consumptionMilli,
        consumptionUnits: readingToUnits(consumptionMilli),
        rateId: rate._id,
        rateMilliCentsPerUnit: rate.rateMilliCentsPerUnit,
        rateCurrencyPerUnit: rateToCurrency(rate.rateMilliCentsPerUnit),
        rateEffectiveFromPeriod: rate.effectiveFromPeriod,
        rateVersion: rate.version,
        chargeCents,
        description: `Metered ${LABELS[utilityType]} ${planLine.unitLabel || UNITS[utilityType]}`,
        alreadyBilled: Boolean(sameMeterCharge),
        existingChargeId: sameMeterCharge?._id || blocking?._id || null,
        conflict: blocking ? {
          code: blocking.billingMethod === 'METERED' ? 'DIFFERENT_METERED_CHARGE' : 'NON_METERED_CHARGE_EXISTS',
          chargeId: blocking._id,
          billingMethod: blocking.billingMethod || 'FIXED',
        } : null,
        chargeable: chargeCents > 0 && !blocking,
      });
      if (!touchedTenancies.has(String(tenancy._id))) {
        touchedTenancies.set(String(tenancy._id), {
          tenancyId: tenancy._id, tenantId: tenancy.tenantId || null,
          houseId: house._id, houseNumber: house.houseNumber,
        });
      }
    }
  }

  const totals = lines.reduce((acc, line) => {
    if (!line.conflict && line.billingMethod === 'METERED') {
      acc.chargeableCents += line.chargeCents;
      if (line.consumptionMilli) acc[mobileKey(line.utilityType)] += line.consumptionMilli;
    } else if (!line.conflict && line.billingMethod === 'FIXED') {
      acc.fixedCents += line.chargeCents || 0;
    }
    return acc;
  }, { chargeableCents: 0, fixedCents: 0, WATER: 0, ELECTRICITY: 0 });

  return {
    estateId,
    estateName: estate.name,
    defaultDueDay: estate.defaultDueDay ?? null,
    period,
    lines,
    totals: {
      lineCount: lines.length,
      chargeableCents: totals.chargeableCents,
      fixedCents: totals.fixedCents,
      fixedLineCount: lines.filter((l) => l.billingMethod === 'FIXED').length,
      manualLineCount: lines.filter((l) => l.billingMethod === 'MANUAL').length,
      waterConsumptionMilli: totals.WATER,
      waterConsumptionUnits: readingToUnits(totals.WATER),
      electricityConsumptionMilli: totals.ELECTRICITY,
      electricityConsumptionUnits: readingToUnits(totals.ELECTRICITY),
      conflictCount: lines.filter((l) => l.conflict).length + conflicts.length,
      missingReadingCount: missingReadings.length,
      missingRateCount: missingRates.length,
    },
    conflicts,
    missingReadings,
    missingRates,
  };
}

function mobileKey(type) {
  return type === 'WATER' ? 'WATER' : 'ELECTRICITY';
}

export const utilityBillingService = {
  async preview(clientId, estateFilter, { estateId, period } = {}) {
    const p = parsePeriod(period || dateUtil.currentPeriod());
    if (!estateId) throw Errors.InvalidRequest('estateId is required');
    return buildUtilityPreview(clientId, estateId, p, estateFilter);
  },

  async finalize(clientId, estateFilter, { estateId, period } = {}, actor = {}, reqMeta = {}) {
    await assertV2IndexesAligned();
    if (supportsMongoTransactions() !== true) {
      throw Errors.ServiceUnavailable('MongoDB transactions required for utility finalization');
    }
    const p = parsePeriod(period || dateUtil.currentPeriod());
    if (!estateId) throw Errors.InvalidRequest('estateId is required');
    const session = await mongoose.startSession();
    const createdChargeIds = [];
    const reusedChargeIds = [];
    const conflictLines = [];
    const issuedStatements = [];
    let previewTotals = null;
    try {
      await session.withTransaction(async () => {
        const preview = await buildUtilityPreview(clientId, estateId, p, estateFilter, session);
        previewTotals = preview.totals;
        conflictLines.push(...preview.lines.filter((l) => l.conflict).map((l) => ({
          houseId: l.houseId, houseNumber: l.houseNumber, utilityType: l.utilityType,
          code: l.conflict.code, chargeId: l.conflict.chargeId,
        })), ...preview.conflicts);
        const touchedTenancies = new Map();
        for (const line of preview.lines) {
          if (line.billingMethod !== 'METERED') continue;
          if (line.conflict || line.chargeCents <= 0) continue;
          if (line.alreadyBilled) {
            reusedChargeIds.push(line.existingChargeId);
            continue;
          }
          const house = await House.findOne({
            _id: line.houseId, clientId, estateId,
          }).session(session).lean();
          if (!house) throw Errors.HouseNotFound();
          const lock = await House.updateOne(
            { _id: house._id, clientId, estateId },
            { $inc: { billingConfigRev: 1 } },
            { session }
          );
          if (lock.matchedCount !== 1) throw Errors.Conflict('House billing write point unavailable');
          const dueDate = dateUtil.dueDateFor(p, dueDayFor(house, { defaultDueDay: preview.defaultDueDay }));
          let charge;
          try {
            [charge] = await RentCharge.create([{
              clientId,
              estateId,
              houseId: house._id,
              tenantId: line.tenantId,
              tenancyId: line.tenancyId,
              period: p,
              chargeType: line.utilityType,
              description: line.description,
              amountDueCents: line.chargeCents,
              adjustmentCents: 0,
              adjustmentRev: 0,
              amountPaidCents: 0,
              balanceCents: line.chargeCents,
              status: 'UNPAID',
              dueDate,
              billingMethod: 'METERED',
              utilityType: line.utilityType,
              unitLabel: line.unitLabel || UNITS[line.utilityType],
              utilityReadingId: line.readingId,
              utilityRateId: line.rateId,
              readingMilli: line.readingMilli,
              previousReadingMilli: line.previousReadingMilli,
              consumptionMilli: line.consumptionMilli,
              rateMilliCentsPerUnit: line.rateMilliCentsPerUnit,
              rateEffectiveFromPeriod: line.rateEffectiveFromPeriod,
              rateVersion: line.rateVersion,
              billingSource: house.billingSource || null,
              allocationRev: 0,
            }], { session });
          } catch (err) {
            if (Number(err?.code) === 11000) {
              throw Errors.Conflict(
                `A charge already exists for House ${line.houseNumber} ${line.utilityType} ${p}`
              );
            }
            throw err;
          }
          await ledgerService.postEntry({
            clientId,
            estateId,
            houseId: house._id,
            tenantId: line.tenantId,
            tenancyId: line.tenancyId,
            accountCategory: 'RENT',
            entryType: 'CHARGE',
            amountCents: -Math.abs(line.chargeCents),
            referenceType: 'RentCharge',
            referenceId: charge._id,
            description: `${line.description} ${p}`,
            period: p,
          }, { session });
          createdChargeIds.push(charge._id);
          touchedTenancies.set(String(line.tenancyId), line);
        }

        for (const line of touchedTenancies.values()) {
          const statement = await billingStatementService.issueRevision({
            clientId,
            estateId,
            houseId: line.houseId,
            tenancyId: line.tenancyId,
            tenantId: line.tenantId,
            period: p,
            reason: 'UTILITY_FINALIZED',
            actorId: actor?._id || null,
            session,
          });
          if (statement) {
            issuedStatements.push({
              id: statement._id, tenancyId: statement.tenancyId, revision: statement.revision,
            });
          }
        }
      });
    } finally {
      await session.endSession();
    }
    const result = {
      estateId,
      period: p,
      created: createdChargeIds.length,
      reused: reusedChargeIds.length,
      createdChargeIds,
      reusedChargeIds,
      conflicts: conflictLines,
      statements: issuedStatements,
      totals: previewTotals,
    };
    if (createdChargeIds.length) {
      await audit({
        clientId,
        estateId,
        userId: actor?._id,
        action: 'UTILITY_BILLS_FINALIZED',
        resource: 'RentCharge',
        description: `Finalized ${createdChargeIds.length} metered utility charge(s) for ${p}`,
        metadata: {
          period: p, createdChargeIds, reused: reusedChargeIds.length,
          conflicts: conflictLines.length, statements: issuedStatements,
        },
        ipAddress: reqMeta.ip,
        userAgent: reqMeta.userAgent,
      });
    }
    return result;
  },

  async createManualUtilityCharge(
    clientId, houseId, body = {}, estateFilter = null, actor = {}, reqMeta = {}
  ) {
    await assertV2IndexesAligned();
    if (supportsMongoTransactions() !== true) {
      throw Errors.ServiceUnavailable('MongoDB transactions required for manual utility charges');
    }
    const utilityType = String(body.utilityType || '').toUpperCase();
    if (!UTILITY_TYPES.includes(utilityType)) {
      throw Errors.InvalidRequest('utilityType must be WATER or ELECTRICITY');
    }
    const period = parsePeriod(body.period || dateUtil.currentPeriod());
    const amountCents = requirePositiveSafeCents(body.amountCents, 'amountCents');
    const idempotencyKey = String(body.idempotencyKey || '').trim();
    if (!idempotencyKey || idempotencyKey.length > 200) {
      throw Errors.InvalidRequest('idempotencyKey is required');
    }
    const house = await House.findOne({
      _id: houseId, clientId, ...estateFilterClause(estateFilter),
    }).lean();
    if (!house) throw Errors.HouseNotFound();
    const estate = await Estate.findOne({ _id: house.estateId, clientId }).lean();
    if (!estate) throw Errors.EstateNotFound();
    const tenancy = await resolveBillableTenancy(
      clientId, house.estateId, house._id, body.tenancyId, period
    );
    const customDescription = String(body.description || '').trim().slice(0, 120);
    const description = customDescription
      ? `Manual ${LABELS[utilityType]} - ${customDescription}`
      : `Manual ${LABELS[utilityType]} charge`;
    const note = String(body.note || '').trim().slice(0, 500);
    const dueDate = body.dueDate
      ? new Date(body.dueDate)
      : dateUtil.dueDateFor(period, dueDayFor(house, estate));
    if (Number.isNaN(dueDate.getTime())) throw Errors.InvalidRequest('dueDate is not a valid date');

    const session = await mongoose.startSession();
    let result;
    try {
      await session.withTransaction(async () => {
        const existing = await RentCharge.findOne({
          clientId, houseId: house._id, manualChargeIdempotencyKey: idempotencyKey,
        }).session(session).lean();
        if (existing) {
          if (existing.tenancyId == null || String(existing.tenancyId) !== String(tenancy._id)
            || existing.chargeType !== utilityType || existing.period !== period
            || existing.amountDueCents !== amountCents) {
            throw Errors.Conflict('idempotencyKey was already used for a different manual utility charge');
          }
          result = { charge: existing, reused: true, statement: null };
          return;
        }
        const lock = await House.updateOne(
          { _id: house._id, clientId, estateId: house.estateId },
          { $inc: { billingConfigRev: 1 } },
          { session }
        );
        if (lock.matchedCount !== 1) throw Errors.Conflict('House billing write point unavailable');
        let charge;
        try {
          [charge] = await RentCharge.create([{
            clientId,
            estateId: house.estateId,
            houseId: house._id,
            tenantId: tenancy.tenantId,
            tenancyId: tenancy._id,
            period,
            chargeType: utilityType,
            description,
            amountDueCents: amountCents,
            adjustmentCents: 0,
            adjustmentRev: 0,
            amountPaidCents: 0,
            balanceCents: amountCents,
            status: 'UNPAID',
            dueDate,
            billingMethod: 'MANUAL',
            utilityType,
            unitLabel: UNITS[utilityType],
            manualChargeIdempotencyKey: idempotencyKey,
            manualChargeNote: note,
            billingSource: house.billingSource || null,
            allocationRev: 0,
          }], { session });
        } catch (err) {
          if (Number(err?.code) === 11000) {
            throw Errors.Conflict('A charge with this manual utility identity already exists');
          }
          throw err;
        }
        await ledgerService.postEntry({
          clientId,
          estateId: house.estateId,
          houseId: house._id,
          tenantId: tenancy.tenantId,
          tenancyId: tenancy._id,
          accountCategory: 'RENT',
          entryType: 'CHARGE',
          amountCents: -Math.abs(amountCents),
          referenceType: 'RentCharge',
          referenceId: charge._id,
          description: `${description} ${period}`,
          period,
        }, { session });
        const statement = await billingStatementService.issueRevision({
          clientId,
          estateId: house.estateId,
          houseId: house._id,
          tenancyId: tenancy._id,
          tenantId: tenancy.tenantId,
          period,
          reason: 'MANUAL_UTILITY_CHARGE',
          actorId: actor?._id || null,
          session,
        });
        result = {
          charge: charge.toObject(),
          statement: statement ? { id: statement._id, revision: statement.revision } : null,
          reused: false,
        };
      });
    } finally {
      await session.endSession();
    }
    if (!result.reused) {
      await audit({
        clientId,
        estateId: house.estateId,
        userId: actor?._id,
        action: 'MANUAL_UTILITY_CHARGE_CREATED',
        resource: 'RentCharge',
        resourceId: result.charge._id,
        description: `Manual ${utilityType} utility charge ${amountCents} cents for ${period}`,
        metadata: {
          houseId: house._id, tenancyId: tenancy._id, utilityType, period,
          amountCents, description, statement: result.statement,
        },
        ipAddress: reqMeta.ip,
        userAgent: reqMeta.userAgent,
      });
    }
    return result;
  },
};
