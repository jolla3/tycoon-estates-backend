// Append-only effective-dated utility rates.
import mongoose from 'mongoose';
import { UtilityRate } from '../models/UtilityRate.js';
import { Estate } from '../models/Estate.js';
import { parseRateMilliCents } from '../utils/utilityCalculation.js';
import { estateFilterClause } from '../utils/estateFilter.js';
import { Errors } from '../utils/errors.js';
import { audit } from './audit.service.js';
import { assertV2IndexesAligned } from '../utils/v2IndexReadiness.js';

const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const UTILITY_TYPES = ['WATER', 'ELECTRICITY'];

function parsePeriod(value) {
  const p = String(value || '').trim();
  if (!PERIOD_RE.test(p)) throw Errors.InvalidRequest('period must use YYYY-MM format');
  return p;
}

function parseRateInput(body) {
  if (body.rateMilliCentsPerUnit !== undefined) {
    const v = Number(body.rateMilliCentsPerUnit);
    if (!Number.isSafeInteger(v) || v <= 0) {
      throw Errors.InvalidRequest('rateMilliCentsPerUnit must be a positive safe integer');
    }
    return v;
  }
  if (body.rate === undefined || body.rate === null || body.rate === '') {
    throw Errors.InvalidRequest('rate is required');
  }
  const v = parseRateMilliCents(body.rate);
  if (v <= 0) throw Errors.InvalidRequest('rate must be greater than zero');
  return v;
}

async function assertEstate(clientId, estateId, estateFilter) {
  const estate = await Estate.findOne({
    _id: estateId, clientId, ...estateFilterClause(estateFilter),
  }).select('_id name').lean();
  if (!estate) throw Errors.EstateNotFound();
  return estate;
}

async function appendVersion(clientId, { estateId, utilityType, rateMilliCentsPerUnit, effectiveFromPeriod, note, actor, estateFilter }) {
  await assertV2IndexesAligned();
  const estate = await assertEstate(clientId, estateId, estateFilter);
  const latest = await UtilityRate.findOne({
    clientId, estateId, utilityType, effectiveFromPeriod,
  }).sort({ version: -1 }).lean();
  const version = (latest?.version || 0) + 1;
  try {
    const doc = await UtilityRate.create({
      clientId,
      estateId,
      utilityType,
      rateMilliCentsPerUnit,
      effectiveFromPeriod,
      version,
      authorId: actor?._id || null,
      note: String(note || '').trim().slice(0, 500),
    });
    await audit({
      clientId,
      estateId,
      userId: actor?._id,
      action: 'UTILITY_RATE_RECORDED',
      resource: 'UtilityRate',
      resourceId: doc._id,
      description: `${utilityType} rate ${rateMilliCentsPerUnit} milli-cents/unit effective ${effectiveFromPeriod} (v${version})`,
      metadata: { utilityType, effectiveFromPeriod, version, rateMilliCentsPerUnit, estateName: estate.name },
    });
    return doc.toObject();
  } catch (err) {
    if (Number(err?.code) === 11000) {
      throw Errors.Conflict('A concurrent utility rate version was recorded; reload and retry');
    }
    throw err;
  }
}

export const utilityRateService = {
  async list(clientId, estateFilter, query = {}) {
    const filter = { clientId, ...estateFilterClause(estateFilter) };
    if (query.estateId) filter.estateId = query.estateId;
    if (query.utilityType) {
      if (!UTILITY_TYPES.includes(query.utilityType)) throw Errors.InvalidRequest('Invalid utilityType');
      filter.utilityType = query.utilityType;
    }
    return UtilityRate.find(filter).sort({ effectiveFromPeriod: -1, version: -1 }).lean();
  },

  async create(clientId, body, estateFilter, actor) {
    const estateId = String(body.estateId || '').trim();
    if (!estateId) throw Errors.InvalidRequest('estateId is required');
    const utilityType = String(body.utilityType || '').toUpperCase();
    if (!UTILITY_TYPES.includes(utilityType)) throw Errors.InvalidRequest('utilityType must be WATER or ELECTRICITY');
    const effectiveFromPeriod = parsePeriod(body.effectiveFromPeriod || body.period);
    const rateMilliCentsPerUnit = parseRateInput(body);
    return appendVersion(clientId, {
      estateId, utilityType, rateMilliCentsPerUnit, effectiveFromPeriod,
      note: body.note, actor, estateFilter,
    });
  },

  /** PUT appends the next version. Existing rate versions are never mutated. */
  async update(clientId, id, body, estateFilter, actor) {
    const existing = await UtilityRate.findOne({
      _id: id, clientId, ...estateFilterClause(estateFilter),
    }).lean();
    if (!existing) throw Errors.NotFound('Utility rate not found');
    const utilityType = body.utilityType ? String(body.utilityType).toUpperCase() : existing.utilityType;
    if (!UTILITY_TYPES.includes(utilityType)) throw Errors.InvalidRequest('Invalid utilityType');
    const effectiveFromPeriod = body.effectiveFromPeriod || body.period
      ? parsePeriod(body.effectiveFromPeriod || body.period)
      : existing.effectiveFromPeriod;
    const rateMilliCentsPerUnit = parseRateInput(body);
    return appendVersion(clientId, {
      estateId: existing.estateId,
      utilityType,
      rateMilliCentsPerUnit,
      effectiveFromPeriod,
      note: body.note ?? existing.note,
      actor,
      estateFilter,
    });
  },

  async resolveForPeriod(clientId, estateId, utilityType, period, { session = null } = {}) {
    const q = UtilityRate.findOne({
      clientId, estateId, utilityType, effectiveFromPeriod: { $lte: period },
    }).sort({ effectiveFromPeriod: -1, version: -1 });
    if (session) q.session(session);
    return q.lean();
  },
};
