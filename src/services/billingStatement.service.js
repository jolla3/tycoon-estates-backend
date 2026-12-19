// Immutable billing statement revisions + live charge projections on read.
// A statement is created lazily on issue/revise paths; a period with charges but
// no persisted statement is returned as an explicit derived (persisted:false) view.
import mongoose from 'mongoose';
import { BillingStatement } from '../models/BillingStatement.js';
import { RentCharge } from '../models/RentCharge.js';
import { ChargeAdjustment } from '../models/ChargeAdjustment.js';
import { Tenant } from '../models/Tenant.js';
import { Tenancy } from '../models/Tenancy.js';
import { estateFilterClause } from '../utils/estateFilter.js';
import { Errors } from '../utils/errors.js';
import { readingToUnits, rateToCurrency } from '../utils/utilityCalculation.js';
import { assertV2IndexesAligned } from '../utils/v2IndexReadiness.js';

const safe = (v) => (Number.isSafeInteger(v) ? v : 0);

function formatCents(cents) {
  const n = Number.isSafeInteger(cents) ? cents : 0;
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

function calculationTextFor(c) {
  if (c.billingMethod === 'METERED'
    && Number.isSafeInteger(c.consumptionMilli)
    && Number.isSafeInteger(c.rateMilliCentsPerUnit)) {
    const unit = c.unitLabel || (c.utilityType === 'WATER' ? 'm³' : 'kWh');
    return `${readingToUnits(c.consumptionMilli)} ${unit} × ${rateToCurrency(c.rateMilliCentsPerUnit)} = ${formatCents(
      (c.amountDueCents || 0) + (c.adjustmentCents || 0)
    )}`;
  }
  if (c.billingMethod === 'MANUAL') {
    return `Manual assessment: ${formatCents((c.amountDueCents || 0) + (c.adjustmentCents || 0))}`;
  }
  return `Fixed charge: ${formatCents((c.amountDueCents || 0) + (c.adjustmentCents || 0))}`;
}

function lineFromCharge(c) {
  const amountDueCents = safe(c.amountDueCents);
  const adjustmentCents = safe(c.adjustmentCents);
  const netDueCents = amountDueCents + adjustmentCents;
  const paidCents = safe(c.amountPaidCents);
  const balanceCents = Number.isSafeInteger(c.balanceCents)
    ? c.balanceCents
    : netDueCents - paidCents;
  return {
    rentChargeId: c._id,
    chargeType: c.chargeType || 'RENT',
    description: c.description || '',
    billingMethod: c.billingMethod || 'FIXED',
    amountDueCents,
    adjustmentCents,
    netDueCents,
    paidCents,
    balanceCents,
    status: c.status || null,
    dueDate: c.dueDate || null,
    period: c.period,
    utilityType: c.utilityType || null,
    unitLabel: c.unitLabel || null,
    readingMilli: c.readingMilli ?? null,
    previousReadingMilli: c.previousReadingMilli ?? null,
    consumptionMilli: c.consumptionMilli ?? null,
    rateMilliCentsPerUnit: c.rateMilliCentsPerUnit ?? null,
    rateEffectiveFromPeriod: c.rateEffectiveFromPeriod ?? null,
    rateVersion: c.rateVersion ?? null,
    calculationText: calculationTextFor(c),
  };
}

function snapshotLine(line) {
  return {
    rentChargeId: line.rentChargeId,
    chargeType: line.chargeType || 'RENT',
    description: line.description || '',
    billingMethod: line.billingMethod || 'FIXED',
    amountDueCents: safe(line.amountDueCents),
    adjustmentCents: safe(line.adjustmentCents),
    netDueCents: safe(line.netDueCents),
    paidCents: safe(line.paidCents),
    balanceCents: safe(line.balanceCents),
    status: line.status || null,
    dueDate: line.dueDate || null,
    utilityType: line.utilityType || null,
    unitLabel: line.unitLabel || null,
    readingMilli: line.readingMilli ?? null,
    previousReadingMilli: line.previousReadingMilli ?? null,
    consumptionMilli: line.consumptionMilli ?? null,
    rateMilliCentsPerUnit: line.rateMilliCentsPerUnit ?? null,
    rateEffectiveFromPeriod: line.rateEffectiveFromPeriod ?? null,
    rateVersion: line.rateVersion ?? null,
    calculationText: line.calculationText || '',
  };
}

/** Immutable snapshot amounts/labels stay authoritative; live paid/balance overlay from charges. */
function overlayLiveLine(snapshot, live) {
  if (!live) return snapshot;
  const paidCents = safe(live.amountPaidCents);
  const balanceCents = Number.isSafeInteger(live.balanceCents)
    ? live.balanceCents
    : snapshot.netDueCents - paidCents;
  return {
    ...snapshot,
    paidCents,
    balanceCents,
    status: live.status || snapshot.status || null,
  };
}

function totalsForLines(lines) {
  return lines.reduce((acc, line) => {
    acc.billedCents += line.amountDueCents || 0;
    acc.adjustmentsCents += line.adjustmentCents || 0;
    acc.netDueCents += line.netDueCents || 0;
    acc.paidCents += line.paidCents || 0;
    acc.balanceCents += line.balanceCents || 0;
    return acc;
  }, { billedCents: 0, adjustmentsCents: 0, netDueCents: 0, paidCents: 0, balanceCents: 0 });
}

function tenantSummary(lines) {
  const totals = totalsForLines(lines);
  return {
    ...totals,
    status: totals.balanceCents > 0 ? 'OPEN' : 'SETTLED',
  };
}

function revisionMeta(statement) {
  return {
    id: statement._id,
    revision: statement.revision,
    reason: statement.reason || null,
    issuedAt: statement.createdAt || null,
    issuedBy: statement.issuedBy || null,
    totals: statement.totals || null,
  };
}

async function liveChargesForPeriod(clientId, tenancyId, period, session = null) {
  const q = RentCharge.find({ clientId, tenancyId, period }).sort({ chargeType: 1, _id: 1 });
  if (session) q.session(session);
  return q.lean();
}

async function adjustmentsForPeriod(clientId, tenancyId, period, session = null) {
  const q = ChargeAdjustment.find({ clientId, tenancyId, period }).sort({ createdAt: 1, _id: 1 });
  if (session) q.session(session);
  return q.lean();
}

function adjustmentView(a) {
  return {
    id: a._id,
    rentChargeId: a.rentChargeId,
    direction: a.direction,
    amountCents: a.amountCents,
    appliedChargeCents: a.appliedChargeCents,
    creditCarryCents: a.creditCarryCents,
    reasonCode: a.reasonCode,
    note: a.note || '',
    createdAt: a.createdAt,
  };
}

function statementView({
  clientId, estateId, houseId, tenantId, tenancyId, period,
  statement = null, currentStatement = null, charges = [], adjustments = [], revisions = [],
}) {
  const liveById = new Map((charges || []).map((c) => [String(c._id), c]));
  let lines;
  if (statement) {
    lines = (statement.lineItems || []).map((line) => {
      const snap = snapshotLine(line);
      return overlayLiveLine(snap, liveById.get(String(snap.rentChargeId)));
    });
  } else {
    lines = (charges || []).map((c) => lineFromCharge(c));
  }
  const totals = tenantSummary(lines);
  const current = currentStatement || statement;
  const linkedAdjustmentIds = new Set((statement?.adjustmentIds || []).map(String));
  const linkedAdjustments = statement
    ? (adjustments || []).filter((a) => linkedAdjustmentIds.has(String(a._id)))
    : (adjustments || []);
  const adjustmentRows = linkedAdjustments.map(adjustmentView);
  return {
    statementId: statement?._id || null,
    statementKey: statement?.statementKey || null,
    tenantId,
    tenancyId,
    estateId,
    houseId,
    period,
    revision: statement?.revision || 0,
    latestRevision: current?.revision || 0,
    previousStatementId: statement?.previousStatementId || null,
    reason: statement?.reason || 'DERIVED',
    persisted: Boolean(statement),
    issuedAt: statement?.createdAt || null,
    issuedBy: statement?.issuedBy || null,
    dueDate: statement?.dueDate || lines.find((line) => line.dueDate)?.dueDate || null,
    lineItems: lines,
    totals,
    snapshotTotals: statement?.totals || null,
    balanceCents: totals.balanceCents,
    status: totals.status,
    adjustmentIds: statement
      ? (statement.adjustmentIds || [])
      : (adjustments || []).map((a) => a._id),
    adjustments: adjustmentRows,
    revisions: revisions.map(revisionMeta),
    currentRevision: current?.revision || 0,
  };
}

export const billingStatementService = {
  async issueRevision({
    clientId, estateId, houseId = null, tenancyId, tenantId, period,
    reason = 'REVISED', actorId = null, session,
  }) {
    if (!session) {
      throw Errors.ServiceUnavailable('BillingStatement issuance requires a MongoDB transaction');
    }
    await assertV2IndexesAligned();
    const tenancy = await Tenancy.findOne({ _id: tenancyId, clientId, estateId }).session(session).lean();
    if (!tenancy) throw Errors.NotFound('Tenancy not found for billing statement');
    const resolvedTenantId = tenantId || tenancy.tenantId;
    const resolvedHouseId = houseId || tenancy.houseId;
    const charges = await liveChargesForPeriod(clientId, tenancyId, period, session);
    if (!charges.length) return null;
    const adjustments = await adjustmentsForPeriod(clientId, tenancyId, period, session);
    const latest = await BillingStatement.findOne({ clientId, tenancyId, period })
      .sort({ revision: -1 }).session(session).lean();
    const lines = charges.map(lineFromCharge);
    const totals = totalsForLines(lines);
    const revision = (latest?.revision || 0) + 1;
    const dueDates = charges
      .map((c) => (c.dueDate ? new Date(c.dueDate) : null))
      .filter((d) => d && !Number.isNaN(d.getTime()))
      .sort((a, b) => a - b);
    try {
      const [created] = await BillingStatement.create([{
        clientId,
        estateId,
        houseId: resolvedHouseId,
        tenantId: resolvedTenantId,
        tenancyId,
        period,
        revision,
        statementKey: `${String(clientId)}:${String(tenancyId)}:${period}:r${revision}`,
        dueDate: dueDates[0] || null,
        previousStatementId: latest?._id || null,
        reason: String(reason || 'REVISED').slice(0, 200),
        lineItems: lines,
        chargeIds: charges.map((c) => c._id),
        adjustmentIds: adjustments.map((a) => a._id),
        totals,
        issuedBy: actorId || null,
      }], { session });
      return created.toObject ? created.toObject() : created;
    } catch (err) {
      if (Number(err?.code) === 11000) {
        throw Errors.Conflict('A concurrent billing statement revision was issued; retry the operation');
      }
      throw err;
    }
  },

  async listForTenant(clientId, estateFilter, tenantId) {
    const tenant = await Tenant.findOne({
      _id: tenantId, clientId, ...estateFilterClause(estateFilter),
    }).lean();
    if (!tenant) throw Errors.TenantNotFound();
    const tenancies = await Tenancy.find({
      clientId, estateId: tenant.estateId, tenantId: tenant._id,
      status: { $in: ['ACTIVE', 'CLOSED'] },
    }).sort({ _id: 1 }).lean();
    const tenancyIds = tenancies.map((t) => t._id);
    if (!tenancyIds.length) {
      return { tenantId: tenant._id, items: [], total: 0, periods: [] };
    }
    const [charges, statements, allAdjustments] = await Promise.all([
      RentCharge.find({ clientId, tenancyId: { $in: tenancyIds } }).sort({ period: -1, chargeType: 1 }).lean(),
      BillingStatement.find({ clientId, tenancyId: { $in: tenancyIds } }).sort({ period: -1, revision: -1 }).lean(),
      ChargeAdjustment.find({ clientId, tenancyId: { $in: tenancyIds } }).sort({ createdAt: 1 }).lean(),
    ]);
    const chargeGroups = new Map();
    for (const c of charges) {
      const key = `${String(c.tenancyId)}::${c.period}`;
      if (!chargeGroups.has(key)) chargeGroups.set(key, []);
      chargeGroups.get(key).push(c);
    }
    const statementGroups = new Map();
    for (const s of statements) {
      const key = `${String(s.tenancyId)}::${s.period}`;
      if (!statementGroups.has(key)) statementGroups.set(key, []);
      statementGroups.get(key).push(s);
    }
    const adjByKey = new Map();
    for (const a of allAdjustments) {
      const key = `${String(a.tenancyId)}::${a.period}`;
      if (!adjByKey.has(key)) adjByKey.set(key, []);
      adjByKey.get(key).push(a);
    }
    const keys = new Set([...chargeGroups.keys(), ...statementGroups.keys()]);
    const periods = new Set();
    const items = [];
    for (const key of keys) {
      const [tenancyId, period] = key.split('::');
      const groupCharges = chargeGroups.get(key) || [];
      const groupStatements = (statementGroups.get(key) || []).sort((a, b) => b.revision - a.revision);
      const latest = groupStatements[0] || null;
      const tenancy = tenancies.find((t) => String(t._id) === tenancyId);
      periods.add(period);
      items.push(statementView({
        clientId, estateId: tenant.estateId, houseId: tenancy?.houseId || null,
        tenantId: tenant._id, tenancyId, period,
        statement: latest, currentStatement: latest,
        charges: groupCharges, adjustments: adjByKey.get(key) || [],
        revisions: groupStatements,
      }));
    }
    items.sort((a, b) => (a.period < b.period ? 1 : a.period > b.period ? -1
      : String(a.tenancyId).localeCompare(String(b.tenancyId))));
    return {
      tenantId: tenant._id,
      items,
      total: items.length,
      periods: [...periods].sort().reverse(),
    };
  },

  async getById(clientId, estateFilter, statementId) {
    const statement = await BillingStatement.findOne({
      _id: statementId, clientId, ...estateFilterClause(estateFilter),
    }).lean();
    if (!statement) throw Errors.NotFound('Billing statement not found');
    const [charges, adjustments, revisions] = await Promise.all([
      liveChargesForPeriod(clientId, statement.tenancyId, statement.period),
      adjustmentsForPeriod(clientId, statement.tenancyId, statement.period),
      BillingStatement.find({
        clientId, tenancyId: statement.tenancyId, period: statement.period,
      }).sort({ revision: -1 }).lean(),
    ]);
    const latest = revisions[0] || statement;
    const view = statementView({
      clientId, estateId: statement.estateId, houseId: statement.houseId,
      tenantId: statement.tenantId, tenancyId: statement.tenancyId,
      period: statement.period, statement, currentStatement: latest,
      charges, adjustments, revisions,
    });
    return {
      ...view,
      current: statementView({
        clientId, estateId: statement.estateId, houseId: statement.houseId,
        tenantId: statement.tenantId, tenancyId: statement.tenancyId,
        period: statement.period, statement: latest, currentStatement: latest,
        charges, adjustments, revisions,
      }),
      revisionHistory: revisions.map(revisionMeta),
    };
  },
};
