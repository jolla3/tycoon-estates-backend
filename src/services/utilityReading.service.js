// Meter reading capture, approval and correction. Readings belong to a
// house + utility + tenancy + billing cycle; there is no physical meter registry.
import mongoose from 'mongoose';
import {
  UtilityReading, UTILITY_TYPES, READING_KINDS, READING_STATUSES, BASELINE_REASONS,
} from '../models/UtilityReading.js';
import { House } from '../models/House.js';
import { Tenancy } from '../models/Tenancy.js';
import { parseReadingMilli, utilityConsumptionMilli } from '../utils/utilityCalculation.js';
import { estateFilterClause } from '../utils/estateFilter.js';
import { supportsMongoTransactions } from '../config/database.js';
import { Errors } from '../utils/errors.js';
import { audit } from './audit.service.js';
import { dateUtil } from '../utils/date.js';
import { assertV2IndexesAligned } from '../utils/v2IndexReadiness.js';

const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const BILLABLE_KINDS = ['REGULAR', 'CLOSING'];

function parsePeriod(value) {
  const p = String(value || '').trim();
  if (!PERIOD_RE.test(p)) throw Errors.InvalidRequest('period must use YYYY-MM format');
  return p;
}

function parseUtilityType(value) {
  const type = String(value || '').toUpperCase();
  if (!UTILITY_TYPES.includes(type)) throw Errors.InvalidRequest('utilityType must be WATER or ELECTRICITY');
  return type;
}

function parseReadingInput(body) {
  if (body.readingMilli !== undefined) {
    const v = Number(body.readingMilli);
    if (!Number.isSafeInteger(v) || v < 0) {
      throw Errors.InvalidRequest('readingMilli must be a non-negative safe integer');
    }
    return v;
  }
  if (body.reading === undefined || body.reading === null || body.reading === '') {
    throw Errors.InvalidRequest('reading is required (up to 3 decimal places)');
  }
  return parseReadingMilli(body.reading);
}

function parseOptionalPrevious(body) {
  if (body.previousReadingMilli === undefined && body.previousReading === undefined) return null;
  if (body.previousReadingMilli !== undefined) {
    const v = Number(body.previousReadingMilli);
    if (!Number.isSafeInteger(v) || v < 0) throw Errors.InvalidRequest('previousReadingMilli must be a non-negative safe integer');
    return v;
  }
  return parseReadingMilli(body.previousReading);
}

export async function resolveBillableTenancy(clientId, estateId, houseId, tenancyId, period) {
  const monthStart = dateUtil.startOfMonth(period).toDate();
  const monthEnd = dateUtil.startOfMonth(period).add(1, 'month').toDate();
  const base = {
    clientId, estateId, houseId,
    status: { $in: ['ACTIVE', 'CLOSED'] },
    startAt: { $lt: monthEnd },
    $or: [{ endAt: null }, { endAt: { $gt: monthStart } }],
  };
  if (tenancyId) {
    const one = await Tenancy.findOne({ ...base, _id: tenancyId }).lean();
    if (!one) throw Errors.Conflict('Tenancy does not overlap the selected House, Estate and billing period');
    return one;
  }
  const matches = await Tenancy.find(base).sort({ startAt: -1, _id: -1 }).limit(2).lean();
  if (matches.length === 0) throw Errors.Conflict('No eligible Tenancy overlaps this House and billing period');
  if (matches.length > 1) {
    throw Errors.Conflict('More than one Tenancy overlaps this House and billing period; supply tenancyId');
  }
  return matches[0];
}

async function loadScopedHouse(clientId, houseId, estateFilter) {
  const house = await House.findOne({
    _id: houseId, clientId, ...estateFilterClause(estateFilter),
  }).lean();
  if (!house) throw Errors.HouseNotFound();
  return house;
}

async function previousApprovedReading({ clientId, houseId, utilityType, tenancyId, period, excludeIds = [], session = null }) {
  const q = UtilityReading.findOne({
    clientId, houseId, utilityType, tenancyId,
    status: 'APPROVED',
    period: { $lt: period },
    ...(excludeIds.length ? { _id: { $nin: excludeIds } } : {}),
  }).sort({ period: -1, readingAt: -1, createdAt: -1 });
  if (session) q.session(session);
  return q.lean();
}

async function computeReadingAgainstBaseline({
  clientId, houseId, utilityType, tenancyId, period, readingMilli,
  baselineReason, previousReadingMilliInput, excludeIds = [], session = null,
}) {
  const previous = await previousApprovedReading({
    clientId, houseId, utilityType, tenancyId, period, excludeIds, session,
  });
  let previousReadingMilli;
  if (previous) {
    previousReadingMilli = previous.readingMilli;
    if (baselineReason === 'METER_REPLACED' && previousReadingMilliInput != null) {
      previousReadingMilli = previousReadingMilliInput;
    } else if (previousReadingMilliInput != null && previousReadingMilliInput !== previousReadingMilli) {
      throw Errors.Conflict(
        `previousReadingMilli must equal the previous approved reading (${previousReadingMilli}) unless baselineReason is METER_REPLACED`
      );
    }
  } else {
    if (!baselineReason) {
      throw Errors.InvalidRequest('First reading requires baselineReason (INITIAL, METER_REPLACED, MOVE_IN or CORRECTION)');
    }
    previousReadingMilli = previousReadingMilliInput ?? 0;
  }
  const consumptionMilli = utilityConsumptionMilli({ readingMilli, previousReadingMilli });
  return { previousReadingMilli, consumptionMilli, previousReadingId: previous?._id || null };
}

function sameCapture(existing, payload) {
  return existing
    && existing.houseId && String(existing.houseId) === String(payload.houseId)
    && existing.utilityType === payload.utilityType
    && existing.tenancyId && String(existing.tenancyId) === String(payload.tenancyId)
    && existing.period === payload.period
    && existing.readingMilli === payload.readingMilli
    && existing.kind === payload.kind;
}

export const utilityReadingService = {
  async list(clientId, estateFilter, query = {}) {
    const filter = { clientId, ...estateFilterClause(estateFilter) };
    if (query.estateId) filter.estateId = query.estateId;
    if (query.houseId) filter.houseId = query.houseId;
    if (query.tenancyId) filter.tenancyId = query.tenancyId;
    if (query.period) filter.period = parsePeriod(query.period);
    if (query.utilityType) filter.utilityType = parseUtilityType(query.utilityType);
    if (query.status) {
      const status = String(query.status).toUpperCase();
      if (!READING_STATUSES.includes(status)) throw Errors.InvalidRequest('Invalid status');
      filter.status = status;
    }
    return UtilityReading.find(filter).sort({ period: -1, utilityType: 1, createdAt: -1 }).lean();
  },

  async listForHouse(clientId, houseId, estateFilter, query = {}) {
    await loadScopedHouse(clientId, houseId, estateFilter);
    return this.list(clientId, estateFilter, { ...query, houseId });
  },

  async capture(clientId, houseId, body, estateFilter, actor) {
    await assertV2IndexesAligned();
    const house = await loadScopedHouse(clientId, houseId, estateFilter);
    const utilityType = parseUtilityType(body.utilityType);
    const period = parsePeriod(body.period);
    const readingMilli = parseReadingInput(body);
    const kind = String(body.kind || 'REGULAR').toUpperCase();
    if (!['REGULAR', 'CLOSING', 'OPENING', 'RESET'].includes(kind)) {
      throw Errors.InvalidRequest('kind must be REGULAR, CLOSING, OPENING or RESET');
    }
    const baselineReasonRaw = body.baselineReason ? String(body.baselineReason).toUpperCase() : null;
    if (baselineReasonRaw && !BASELINE_REASONS.includes(baselineReasonRaw)) {
      throw Errors.InvalidRequest(`baselineReason must be one of ${BASELINE_REASONS.join(', ')}`);
    }
    const previousInput = parseOptionalPrevious(body);
    const tenancy = await resolveBillableTenancy(
      clientId, house.estateId, house._id, body.tenancyId, period
    );
    const idempotencyKey = body.idempotencyKey ? String(body.idempotencyKey).trim().slice(0, 200) : null;
    if (idempotencyKey) {
      const existing = await UtilityReading.findOne({ clientId, idempotencyKey }).lean();
      if (existing) {
        if (!sameCapture(existing, {
          houseId: house._id, utilityType, tenancyId: tenancy._id, period, readingMilli, kind,
        })) {
          throw Errors.Conflict('idempotencyKey was already used for a different reading');
        }
        return { reading: existing, reused: true };
      }
    }
    const readingAt = body.readingAt ? new Date(body.readingAt) : new Date();
    if (Number.isNaN(readingAt.getTime())) throw Errors.InvalidRequest('readingAt is not a valid date');
    const payload = {
      clientId,
      estateId: house.estateId,
      houseId: house._id,
      utilityType,
      tenancyId: tenancy._id,
      period,
      kind,
      status: 'RECORDED',
      readingMilli,
      previousReadingMilli: previousInput,
      baselineReason: baselineReasonRaw || (kind === 'RESET' ? 'METER_REPLACED' : null),
      readingAt,
      note: String(body.note || '').trim().slice(0, 500),
      idempotencyKey,
      recordedBy: actor?._id || null,
    };
    try {
      const doc = await UtilityReading.create(payload);
      await audit({
        clientId,
        estateId: house.estateId,
        userId: actor?._id,
        action: 'UTILITY_READING_RECORDED',
        resource: 'UtilityReading',
        resourceId: doc._id,
        description: `Recorded ${utilityType} reading ${readingMilli} milli-units for ${period}`,
        metadata: { houseId: house._id, tenancyId: tenancy._id, period, utilityType, kind, readingMilli },
      });
      return { reading: doc.toObject(), reused: false };
    } catch (err) {
      if (Number(err?.code) === 11000 && idempotencyKey) {
        const existing = await UtilityReading.findOne({ clientId, idempotencyKey }).lean();
        if (existing) return { reading: existing, reused: true };
      }
      throw err;
    }
  },

  async approve(clientId, id, estateFilter, actor) {
    await assertV2IndexesAligned();
    if (supportsMongoTransactions() !== true) {
      throw Errors.ServiceUnavailable('MongoDB transactions required for reading approval');
    }
    const session = await mongoose.startSession();
    let approved;
    try {
      await session.withTransaction(async () => {
        const reading = await UtilityReading.findOne({
          _id: id, clientId, ...estateFilterClause(estateFilter),
        }).session(session);
        if (!reading) throw Errors.NotFound('Utility reading not found');
        if (reading.status !== 'RECORDED') {
          throw Errors.Conflict(`Only RECORDED readings can be approved (current status ${reading.status})`);
        }
        if (reading.kind === 'CORRECTION' && !reading.supersedesId) {
          throw Errors.InvalidRequest('CORRECTION reading must reference the superseded reading');
        }
        const tenancy = await Tenancy.findOne({
          _id: reading.tenancyId, clientId, estateId: reading.estateId, houseId: reading.houseId,
          status: { $in: ['ACTIVE', 'CLOSED'] },
        }).session(session).lean();
        if (!tenancy) throw Errors.Conflict('Reading tenancy is outside the House/Estate scope');

        let superseded = null;
        let effectiveKind = reading.kind;
        if (reading.kind === 'CORRECTION') {
          superseded = await UtilityReading.findOne({
            _id: reading.supersedesId, clientId, estateId: reading.estateId,
            houseId: reading.houseId, utilityType: reading.utilityType,
            tenancyId: reading.tenancyId, period: reading.period,
          }).session(session);
          if (!superseded) throw Errors.Conflict('Superseded reading is outside the correction scope');
          if (!['APPROVED', 'RECORDED'].includes(superseded.status)) {
            throw Errors.Conflict(`Cannot supersede a ${superseded.status} reading`);
          }
          effectiveKind = superseded.kind;
        }
        if (BILLABLE_KINDS.includes(effectiveKind)) {
          const duplicate = await UtilityReading.findOne({
            clientId, houseId: reading.houseId, utilityType: reading.utilityType,
            tenancyId: reading.tenancyId, period: reading.period, kind: effectiveKind,
            status: 'APPROVED',
            _id: { $nin: [reading._id, ...(superseded ? [superseded._id] : [])] },
          }).session(session).lean();
          if (duplicate) {
            throw Errors.Conflict('An approved billable reading already exists for this House/utility/tenancy/period');
          }
        }
        const excludeIds = superseded ? [superseded._id, reading._id] : [reading._id];
        const computed = await computeReadingAgainstBaseline({
          clientId,
          houseId: reading.houseId,
          utilityType: reading.utilityType,
          tenancyId: reading.tenancyId,
          period: reading.period,
          readingMilli: reading.readingMilli,
          baselineReason: reading.baselineReason,
          previousReadingMilliInput: reading.previousReadingMilli,
          excludeIds,
          session,
        });
        reading.previousReadingMilli = computed.previousReadingMilli;
        reading.consumptionMilli = computed.consumptionMilli;
        reading.status = 'APPROVED';
        reading.approvedBy = actor?._id || null;
        reading.approvedAt = new Date();
        await reading.save({ session });
        if (superseded) {
          superseded.status = 'SUPERSEDED';
          superseded.supersededById = reading._id;
          await superseded.save({ session });
        }
        approved = reading.toObject();
      });
    } finally {
      await session.endSession();
    }
    await audit({
      clientId,
      estateId: approved.estateId,
      userId: actor?._id,
      action: 'UTILITY_READING_APPROVED',
      resource: 'UtilityReading',
      resourceId: approved._id,
      description: `Approved ${approved.kind} ${approved.utilityType} reading for ${approved.period}`,
      metadata: {
        houseId: approved.houseId, tenancyId: approved.tenancyId,
        readingMilli: approved.readingMilli, previousReadingMilli: approved.previousReadingMilli,
        consumptionMilli: approved.consumptionMilli, supersedesId: approved.supersedesId || null,
      },
    });
    return approved;
  },

  async reject(clientId, id, body, estateFilter, actor) {
    await assertV2IndexesAligned();
    const reading = await UtilityReading.findOne({
      _id: id, clientId, ...estateFilterClause(estateFilter),
    });
    if (!reading) throw Errors.NotFound('Utility reading not found');
    if (reading.status !== 'RECORDED') {
      throw Errors.Conflict(`Only RECORDED readings can be rejected (current status ${reading.status})`);
    }
    reading.status = 'REJECTED';
    reading.rejectedBy = actor?._id || null;
    reading.rejectedAt = new Date();
    reading.reason = String(body.reason || '').trim().slice(0, 500);
    await reading.save();
    await audit({
      clientId,
      estateId: reading.estateId,
      userId: actor?._id,
      action: 'UTILITY_READING_REJECTED',
      resource: 'UtilityReading',
      resourceId: reading._id,
      description: `Rejected ${reading.utilityType} reading for ${reading.period}`,
      metadata: { reason: reading.reason },
    });
    return reading.toObject();
  },

  async correct(clientId, id, body, estateFilter, actor) {
    await assertV2IndexesAligned();
    const original = await UtilityReading.findOne({
      _id: id, clientId, ...estateFilterClause(estateFilter),
    }).lean();
    if (!original) throw Errors.NotFound('Utility reading not found');
    if (!['RECORDED', 'APPROVED'].includes(original.status)) {
      throw Errors.Conflict(`Cannot correct a ${original.status} reading`);
    }
    if (original.kind === 'CORRECTION') {
      throw Errors.InvalidRequest('Correct the superseded regular reading instead of chaining corrections');
    }
    const readingMilli = parseReadingInput(body);
    const readingAt = body.readingAt ? new Date(body.readingAt) : new Date();
    if (Number.isNaN(readingAt.getTime())) throw Errors.InvalidRequest('readingAt is not a valid date');
    const idempotencyKey = body.idempotencyKey ? String(body.idempotencyKey).trim().slice(0, 200) : null;
    const doc = await UtilityReading.create({
      clientId,
      estateId: original.estateId,
      houseId: original.houseId,
      utilityType: original.utilityType,
      tenancyId: original.tenancyId,
      period: original.period,
      kind: 'CORRECTION',
      status: 'RECORDED',
      readingMilli,
      previousReadingMilli: parseOptionalPrevious(body) ?? original.previousReadingMilli ?? null,
      baselineReason: 'CORRECTION',
      readingAt,
      note: String(body.note || body.reason || '').trim().slice(0, 500),
      reason: String(body.reason || 'CORRECTION').trim().slice(0, 500),
      supersedesId: original._id,
      idempotencyKey,
      recordedBy: actor?._id || null,
    });
    await audit({
      clientId,
      estateId: original.estateId,
      userId: actor?._id,
      action: 'UTILITY_READING_CORRECTION_RECORDED',
      resource: 'UtilityReading',
      resourceId: doc._id,
      description: `Correction recorded for ${original.utilityType} reading ${original._id}`,
      metadata: { supersedesId: original._id, readingMilli },
    });
    return doc.toObject();
  },

  async billableReadingForCycle(clientId, { houseId, utilityType, tenancyId, period }, { session = null } = {}) {
    const q = UtilityReading.find({
      clientId, houseId, utilityType, tenancyId, period,
      status: 'APPROVED', kind: { $in: BILLABLE_KINDS },
    }).sort({ kind: -1, approvedAt: -1, _id: -1 });
    if (session) q.session(session);
    const rows = await q.lean();
    if (!rows.length) return null;
    // Prefer a closing boundary reading when present; otherwise the regular cycle reading.
    return rows.find((r) => r.kind === 'CLOSING') || rows.find((r) => r.kind === 'REGULAR') || rows[0];
  },
};
