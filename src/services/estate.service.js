// src/services/estate.service.js
import { Estate } from '../models/Estate.js';
import { House } from '../models/House.js';
import { Tenant } from '../models/Tenant.js';
import { RentCharge } from '../models/RentCharge.js';
import { Tenancy } from '../models/Tenancy.js';
import { Payment } from '../models/Payment.js';
import { UtilityReading } from '../models/UtilityReading.js';
import { UtilityRate } from '../models/UtilityRate.js';
import { HouseBillingConfig } from '../models/HouseBillingConfig.js';
import { BillingStatement } from '../models/BillingStatement.js';
import { ChargeAdjustment } from '../models/ChargeAdjustment.js';
import { PaymentAllocation } from '../models/PaymentAllocation.js';
import { AuditLog } from '../models/AuditLog.js';
import { Errors } from '../utils/errors.js';
import { estateFilterClause } from '../utils/estateFilter.js';
import { dateUtil } from '../utils/date.js';

const SENSITIVE_METADATA_KEY = /secret|token|password|credential|api[-_]?key|authorization|phone/i;

function safeActivityMetadata(metadata) {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const out = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (SENSITIVE_METADATA_KEY.test(key)) continue;
    if (value == null) continue;
    if (typeof value === 'string') out[key] = value.slice(0, 240);
    else if (typeof value === 'number' || typeof value === 'boolean') out[key] = value;
  }
  return Object.keys(out).length ? out : null;
}

function emptyChargeTotals() {
  return { billedCents: 0, paidCents: 0, outstandingCents: 0, chargeCount: 0 };
}

function sumCharges(rows) {
  const totals = emptyChargeTotals();
  for (const c of rows) {
    totals.billedCents += (c.amountDueCents || 0) + (c.adjustmentCents || 0);
    totals.paidCents += c.amountPaidCents || 0;
    totals.outstandingCents += Math.max(c.balanceCents || 0, 0);
    totals.chargeCount += 1;
  }
  return totals;
}

function activityMoney(cents) {
  return `KES ${((cents || 0) / 100).toFixed(2)}`;
}

export const estateService = {
  create: (clientId, data) => Estate.create({ ...data, clientId }),

  async list(clientId, estateFilter) {
    const estates = await Estate.find({
      clientId,
      isActive: true,
      ...estateFilterClause(estateFilter),
    }).lean();
    if (!estates.length) return [];

    const estateIds = estates.map((e) => e._id);
    const period = dateUtil.currentPeriod();

    const [allHouses, tenants, periodCharges, openCharges, typeCounts] = await Promise.all([
      House.find({ clientId, estateId: { $in: estateIds } }).lean(),
      Tenant.find({ clientId, estateId: { $in: estateIds }, status: 'active' }).lean(),
      RentCharge.find({ clientId, estateId: { $in: estateIds }, period }).lean(),
      RentCharge.find({
        clientId,
        estateId: { $in: estateIds },
        status: { $in: ['UNPAID', 'PARTIAL'] },
      }).lean(),
      House.aggregate([
        { $match: { clientId, estateId: { $in: estateIds }, isActive: { $ne: false }, houseTypeId: { $ne: null } } },
        { $group: { _id: { estateId: '$estateId', houseTypeId: '$houseTypeId' }, count: { $sum: 1 } } },
      ]),
    ]);

    const byEstate = (rows, idKey = 'estateId') => {
      const m = new Map();
      for (const r of rows) {
        const k = String(r[idKey] || r._id?.estateId || r.estateId);
        if (!m.has(k)) m.set(k, []);
        m.get(k).push(r);
      }
      return m;
    };

    const houses = allHouses.filter((h) => h.isActive !== false);
    const housesBy = byEstate(houses);
    const allHousesBy = byEstate(allHouses);
    const tenantsBy = byEstate(tenants);
    const chargesBy = byEstate(periodCharges);
    const openBy = byEstate(openCharges);

    const typeCountByEstate = new Map();
    for (const row of typeCounts) {
      const eid = String(row._id.estateId);
      typeCountByEstate.set(eid, (typeCountByEstate.get(eid) || 0) + 1);
    }

    return estates.map((e) => {
      const eid = String(e._id);
      const hs = housesBy.get(eid) || [];
      const allHs = allHousesBy.get(eid) || [];
      const ts = tenantsBy.get(eid) || [];
      const cs = chargesBy.get(eid) || [];
      const os = openBy.get(eid) || [];
      let occupied = 0;
      let vacant = 0;
      let unclassified = 0;
      for (const h of hs) {
        if (h.status === 'occupied') occupied += 1;
        else vacant += 1;
        if (!h.houseTypeId) unclassified += 1;
      }
      let billed = 0;
      let collected = 0;
      let outstandingPeriod = 0;
      for (const c of cs) {
        billed += (c.amountDueCents || 0) + (c.adjustmentCents || 0);
        collected += c.amountPaidCents || 0;
        outstandingPeriod += Math.max(c.balanceCents || 0, 0);
      }
      let openOutstanding = 0;
      for (const c of os) openOutstanding += Math.max(c.balanceCents || 0, 0);
      const collectionRate =
        billed > 0 ? Math.round((collected / billed) * 1000) / 10 : null;
      return {
        ...e,
        metrics: {
          houseCount: hs.length,
          activeHouseCount: hs.length,
          inactiveHouseCount: allHs.length - hs.length,
          totalHouseCount: allHs.length,
          occupiedHouses: occupied,
          vacantHouses: vacant,
          unclassifiedHouses: unclassified,
          tenantCount: ts.length,
          houseTypeCount: typeCountByEstate.get(eid) || 0,
          period,
          billedCents: billed,
          collectedCents: collected,
          outstandingCents: outstandingPeriod,
          openOutstandingCents: openOutstanding,
          collectionRatePercent: collectionRate,
        },
      };
    });
  },

  async get(clientId, estateId, estateFilter = null) {
    const estate = await Estate.findOne({
      _id: estateId,
      clientId,
      ...estateFilterClause(estateFilter),
    });
    if (!estate) throw Errors.EstateNotFound();
    return estate;
  },

  async update(clientId, estateId, updates, estateFilter = null) {
    const allowed = {};
    if (updates.name !== undefined) allowed.name = updates.name;
    if (updates.address !== undefined) allowed.address = updates.address;
    if (updates.defaultDueDay !== undefined) allowed.defaultDueDay = updates.defaultDueDay;
    if (typeof updates.isActive === 'boolean') allowed.isActive = updates.isActive;
    const estate = await Estate.findOneAndUpdate(
      { _id: estateId, clientId, ...estateFilterClause(estateFilter) },
      allowed,
      { new: true }
    );
    if (!estate) throw Errors.EstateNotFound();
    return estate;
  },

  /**
   * Operational summary for the estate workspace.
   * Metrics computed only from live House / Tenant / RentCharge data.
   */
  async workspace(clientId, estateId, estateFilter = null) {
    const estate = await this.get(clientId, estateId, estateFilter);
    const period = dateUtil.currentPeriod();
    const { HouseType } = await import('../models/HouseType.js');

    const [allHouses, allTenants, charges, openCharges, tenancies, readings, rates, recentPayments, billingConfigs, auditActivity, statements, adjustments, allocations] = await Promise.all([
      House.find({ clientId, estateId }).lean(),
      Tenant.find({ clientId, estateId }).lean(),
      RentCharge.find({ clientId, estateId, period }).lean(),
      RentCharge.find({ clientId, estateId, status: { $in: ['UNPAID', 'PARTIAL'] } }).lean(),
      Tenancy.find({ clientId, estateId }).sort({ startAt: -1 }).limit(80).lean(),
      UtilityReading.find({ clientId, estateId }).sort({ period: -1, createdAt: -1 }).limit(100).lean(),
      UtilityRate.find({ clientId, estateId }).sort({ effectiveFromPeriod: -1, version: -1 }).limit(24).lean(),
      Payment.find({ clientId, estateId, status: 'CONFIRMED', origin: { $ne: 'CREDIT' } })
        .sort({ paymentDate: -1 }).limit(12).lean(),
      HouseBillingConfig.find({ clientId, estateId }).lean(),
      AuditLog.find({ clientId, estateId }).sort({ createdAt: -1 }).limit(60).lean(),
      BillingStatement.find({ clientId, estateId }).sort({ createdAt: -1 }).limit(20).lean(),
      ChargeAdjustment.find({ clientId, estateId }).sort({ createdAt: -1 }).limit(20).lean(),
      PaymentAllocation.find({ clientId, estateId }).sort({ createdAt: -1 }).limit(20).lean(),
    ]);

    const houses = allHouses.filter((h) => h.isActive !== false);
    const tenants = allTenants.filter((t) => t.status === 'active');
    const houseById = new Map(allHouses.map((h) => [String(h._id), h]));
    const tenantById = new Map(allTenants.map((t) => [String(t._id), t]));

    let occupied = 0;
    let vacant = 0;
    for (const h of houses) {
      if (h.status === 'occupied') occupied += 1;
      else vacant += 1;
    }

    let billedCents = 0;
    let collectedCents = 0;
    let outstandingCents = 0;
    for (const c of charges) {
      billedCents += (c.amountDueCents || 0) + (c.adjustmentCents || 0);
      collectedCents += c.amountPaidCents || 0;
      outstandingCents += Math.max(c.balanceCents || 0, 0);
    }

    let openOutstandingCents = 0;
    let overdueOpenCents = 0;
    const now = new Date();
    for (const c of openCharges) {
      const bal = Math.max(c.balanceCents || 0, 0);
      openOutstandingCents += bal;
      if (c.dueDate && new Date(c.dueDate) < now) overdueOpenCents += bal;
    }
    const collectionRatePercent = billedCents > 0
      ? Math.round((collectedCents / billedCents) * 1000) / 10
      : null;
    const occupancyRatePercent = houses.length > 0
      ? Math.round((occupied / houses.length) * 1000) / 10
      : null;

    // HouseType breakdown (real counts + period financials from RentCharge)
    const typeIds = [...new Set(houses.map((h) => h.houseTypeId).filter(Boolean).map(String))];
    const types = typeIds.length
      ? await HouseType.find({ _id: { $in: typeIds }, clientId }).lean()
      : [];
    const typeMap = new Map(types.map((t) => [String(t._id), t]));

    const byType = new Map();
    for (const h of houses) {
      const key = h.houseTypeId ? String(h.houseTypeId) : '__none__';
      if (!byType.has(key)) {
        byType.set(key, {
          houseTypeId: h.houseTypeId || null,
          name: h.houseTypeId ? typeMap.get(String(h.houseTypeId))?.name || 'Unknown' : 'Unclassified',
          houseCount: 0,
          occupied: 0,
          vacant: 0,
          billedCents: 0,
          collectedCents: 0,
          outstandingCents: 0,
        });
      }
      const row = byType.get(key);
      row.houseCount += 1;
      if (h.status === 'occupied') row.occupied += 1;
      else row.vacant += 1;
    }
    const houseIdToType = new Map(houses.map((h) => [String(h._id), h.houseTypeId ? String(h.houseTypeId) : '__none__']));
    for (const c of charges) {
      const tk = houseIdToType.get(String(c.houseId)) || '__none__';
      const row = byType.get(tk);
      if (!row) continue;
      row.billedCents += (c.amountDueCents || 0) + (c.adjustmentCents || 0);
      row.collectedCents += c.amountPaidCents || 0;
      row.outstandingCents += Math.max(c.balanceCents || 0, 0);
    }

    const unclassifiedHouses = houses.filter((h) => !h.houseTypeId).length;

    // Inventory snapshot for the estate operations hub (all houses, including inactive).
    const activeTenantByHouse = new Map();
    const activeTenancyHouse = new Map();
    for (const t of tenancies) {
      if (t.status === 'ACTIVE') activeTenancyHouse.set(String(t.houseId), t);
    }
    for (const h of allHouses) {
      if (h.tenantId) activeTenantByHouse.set(String(h._id), h.tenantId);
    }

    const inventory = {
      totalHouses: allHouses.length,
      activeHouses: houses.length,
      inactiveHouses: allHouses.length - houses.length,
      occupiedHouses: occupied,
      vacantHouses: vacant,
      unclassifiedHouses,
      houses: allHouses
        .slice()
        .sort((a, b) => String(a.houseNumber).localeCompare(String(b.houseNumber)))
        .slice(0, 200)
        .map((h) => {
          const tenantId = activeTenantByHouse.get(String(h._id)) || activeTenancyHouse.get(String(h._id))?.tenantId;
          const tenant = tenantId ? tenantById.get(String(tenantId)) : null;
          const ht = h.houseTypeId ? typeMap.get(String(h.houseTypeId)) : null;
          const houseCharges = charges.filter((c) => String(c.houseId) === String(h._id));
          let houseOutstanding = 0;
          for (const c of houseCharges) houseOutstanding += Math.max(c.balanceCents || 0, 0);
          return {
            _id: h._id,
            houseNumber: h.houseNumber,
            status: h.status,
            isActive: h.isActive !== false,
            houseTypeId: h.houseTypeId || null,
            houseTypeName: ht?.name || null,
            tenantId: tenant?._id || null,
            tenantName: tenant?.name || null,
            currentPeriodOutstandingCents: houseOutstanding,
          };
        }),
    };

    // Tenant/movement snapshot.
    const tenantRows = tenants
      .slice()
      .sort((a, b) => String(a.name).localeCompare(String(b.name)))
      .slice(0, 200)
      .map((t) => {
        const h = t.houseId ? houseById.get(String(t.houseId)) : null;
        return {
          _id: t._id,
          name: t.name,
          phone: t.phone || null,
          status: t.status,
          houseId: h?._id || null,
          houseNumber: h?.houseNumber || null,
          moveInDate: t.moveInDate || null,
        };
      });

    const movementEvents = [];
    for (const t of tenancies) {
      const tenant = tenantById.get(String(t.tenantId));
      const house = houseById.get(String(t.houseId));
      if (!tenant || !house) continue;
      movementEvents.push({
        id: `${String(t._id)}:in`,
        type: 'MOVE_IN',
        status: t.status,
        occurredAt: t.startAt,
        tenancyId: t._id,
        tenantId: t.tenantId,
        tenantName: tenant.name,
        houseId: t.houseId,
        houseNumber: house.houseNumber,
        closeReason: null,
      });
      if (t.endAt) {
        movementEvents.push({
          id: `${String(t._id)}:out`,
          type: 'MOVE_OUT',
          status: t.status,
          occurredAt: t.endAt,
          tenancyId: t._id,
          tenantId: t.tenantId,
          tenantName: tenant.name,
          houseId: t.houseId,
          houseNumber: house.houseNumber,
          closeReason: t.closeReason || null,
        });
      }
    }
    movementEvents.sort((a, b) => new Date(b.occurredAt) - new Date(a.occurredAt));

    // Utility/readings snapshot for the current period. Only WATER and
    // ELECTRICITY charge types are utilities; OTHER (e.g. litter) and RENT are
    // never presented as utility charges.
    const presentChargeTypes = [...new Set(charges.map((c) => c.chargeType).filter(Boolean))];
    const breakdownTypes = [...new Set(['RENT', 'WATER', 'ELECTRICITY', 'OTHER', ...presentChargeTypes])];
    const chargeBreakdown = breakdownTypes.map((chargeType) => ({
      chargeType,
      ...sumCharges(charges.filter((c) => c.chargeType === chargeType)),
    }));

    const isUtilityCharge = (c) => c.chargeType === 'WATER' || c.chargeType === 'ELECTRICITY';
    const utilityCharges = charges.filter(isUtilityCharge);
    const utilityTotals = sumCharges(utilityCharges);
    const otherTotals = sumCharges(charges.filter((c) => c.chargeType === 'OTHER'));

    const readingRows = readings.map((r) => {
      const h = houseById.get(String(r.houseId));
      const t = tenantById.get(String(r.tenancyId));
      return {
        _id: r._id,
        houseId: r.houseId,
        houseNumber: h?.houseNumber || null,
        tenancyId: r.tenancyId,
        tenantName: t?.name || null,
        utilityType: r.utilityType,
        period: r.period,
        kind: r.kind,
        status: r.status,
        readingMilli: r.readingMilli,
        previousReadingMilli: r.previousReadingMilli ?? null,
        consumptionMilli: r.consumptionMilli ?? null,
        readingAt: r.readingAt || null,
        createdAt: r.createdAt,
      };
    });

    const mapRate = (r) => r ? ({
      _id: r._id,
      utilityType: r.utilityType,
      rateMilliCentsPerUnit: r.rateMilliCentsPerUnit,
      effectiveFromPeriod: r.effectiveFromPeriod,
      version: r.version,
    }) : null;
    const latestRateByType = {};
    for (const r of rates) {
      if (!latestRateByType[r.utilityType]) latestRateByType[r.utilityType] = r;
    }
    const activeHouseIds = new Set(houses.map((h) => String(h._id)));
    const activeBillingConfigs = billingConfigs.filter(
      (c) => c.isActive !== false && activeHouseIds.has(String(c.houseId))
    );
    const utilityByType = {};
    for (const type of ['WATER', 'ELECTRICITY']) {
      const totals = sumCharges(charges.filter((c) => c.chargeType === type));
      const typeReadings = readingRows.filter((r) => r.utilityType === type);
      utilityByType[type] = {
        utilityType: type,
        ...totals,
        approvedReadings: typeReadings.filter((r) => r.status === 'APPROVED').length,
        pendingReadings: typeReadings.filter((r) => r.status === 'RECORDED').length,
        rejectedReadings: typeReadings.filter((r) => r.status === 'REJECTED').length,
        readingCount: typeReadings.length,
        latestRate: mapRate(latestRateByType[type]),
        meteredConfigHouseCount: new Set(
          activeBillingConfigs
            .filter((c) => c.chargeType === type && c.billingMethod === 'METERED')
            .map((c) => String(c.houseId))
        ).size,
      };
    }

    const utilities = {
      // Estate workspace utilities snapshot covers the selected/current period only.
      scope: 'current_period',
      period,
      billedCents: utilityTotals.billedCents,
      paidCents: utilityTotals.paidCents,
      outstandingCents: utilityTotals.outstandingCents,
      chargeCount: utilityTotals.chargeCount,
      pendingReadings: readingRows.filter((r) => r.status === 'RECORDED').length,
      approvedReadings: readingRows.filter((r) => r.status === 'APPROVED').length,
      rejectedReadings: readingRows.filter((r) => r.status === 'REJECTED').length,
      byType: utilityByType,
      other: { chargeType: 'OTHER', ...otherTotals },
      rates: rates.map(mapRate),
      ratesByType: {
        WATER: mapRate(latestRateByType.WATER),
        ELECTRICITY: mapRate(latestRateByType.ELECTRICITY),
      },
      readings: readingRows.slice(0, 40),
    };

    const recentPaymentRows = recentPayments.map((p) => {
      const h = p.houseId ? houseById.get(String(p.houseId)) : null;
      const t = p.tenantId ? tenantById.get(String(p.tenantId)) : null;
      return {
        _id: p._id,
        origin: p.origin,
        status: p.status,
        amountCents: p.amountCents,
        paymentDate: p.paymentDate,
        paymentReference: p.paymentReference || null,
        tenderMethod: p.tenderMethod || null,
        houseId: p.houseId || null,
        houseNumber: h?.houseNumber || null,
        tenantId: p.tenantId || null,
        tenantName: t?.name || null,
        period: p.period || null,
      };
    });

    // Estate-scoped activity feed. Audit events are merged with real
    // persisted domain records (tenancy moves, statement revisions, charge
    // adjustments, allocations and approved readings) that are not always
    // mirrored into AuditLog. Nothing is synthesized without a stored record.
    const auditActivityRows = auditActivity.map((a) => ({
      _id: `audit:${String(a._id)}`,
      action: a.action,
      resource: a.resource || null,
      resourceId: a.resourceId ? String(a.resourceId) : null,
      description: a.description || null,
      metadata: safeActivityMetadata(a.metadata),
      createdAt: a.createdAt,
    }));
    const tenancyTenantByTenancy = new Map(tenancies.map((t) => [String(t._id), String(t.tenantId)]));
    const tenancyHouseByTenancy = new Map(tenancies.map((t) => [String(t._id), String(t.houseId)]));
    const movementActivityRows = movementEvents.map((m) => ({
      _id: `tenancy:${m.id}`,
      action: m.type === 'MOVE_IN' ? 'TENANCY_STARTED' : 'TENANCY_ENDED',
      resource: 'Tenancy',
      resourceId: String(m.tenancyId),
      description: m.type === 'MOVE_IN'
        ? `${m.tenantName} moved into House ${m.houseNumber}`
        : `${m.tenantName} moved out of House ${m.houseNumber}${m.closeReason ? ` (${m.closeReason})` : ''}`,
      metadata: {
        houseId: String(m.houseId),
        tenantId: String(m.tenantId),
        tenancyId: String(m.tenancyId),
        status: m.status,
        ...(m.closeReason ? { closeReason: m.closeReason } : {}),
      },
      createdAt: m.occurredAt,
    }));
    const statementActivityRows = statements.map((s) => ({
      _id: `statement:${String(s._id)}`,
      action: s.revision > 1 ? 'STATEMENT_REVISED' : 'STATEMENT_ISSUED',
      resource: 'BillingStatement',
      resourceId: String(s._id),
      description: `Statement revision ${s.revision} for ${s.period}${s.reason ? ` (${s.reason})` : ''}`,
      metadata: {
        period: s.period,
        revision: s.revision,
        ...(s.reason ? { reason: s.reason } : {}),
        ...(s.houseId ? { houseId: String(s.houseId) } : {}),
        ...(s.tenantId ? { tenantId: String(s.tenantId) } : {}),
        ...(s.tenancyId ? { tenancyId: String(s.tenancyId) } : {}),
        ...(s.totals?.netDueCents != null ? { netDueCents: s.totals.netDueCents } : {}),
        ...(s.totals?.balanceCents != null ? { balanceCents: s.totals.balanceCents } : {}),
      },
      createdAt: s.createdAt,
    }));
    const adjustmentActivityRows = adjustments.map((a) => ({
      _id: `adjustment:${String(a._id)}`,
      action: 'CHARGE_ADJUSTED',
      resource: 'ChargeAdjustment',
      resourceId: String(a._id),
      description: `${a.direction === 'CREDIT' ? 'Credit' : 'Debit'} adjustment of ${activityMoney(a.amountCents)} for ${a.period} (${a.reasonCode})`,
      metadata: {
        period: a.period,
        direction: a.direction,
        amountCents: a.amountCents,
        reasonCode: a.reasonCode,
        ...(a.houseId ? { houseId: String(a.houseId) } : {}),
        ...(a.tenantId ? { tenantId: String(a.tenantId) } : {}),
        ...(a.tenancyId ? { tenancyId: String(a.tenancyId) } : {}),
      },
      createdAt: a.createdAt,
    }));
    const allocationActivityRows = allocations.map((a) => {
      const tenancyId = a.tenancyId ? String(a.tenancyId) : null;
      const houseId = tenancyId ? tenancyHouseByTenancy.get(tenancyId) : null;
      const tenantId = tenancyId ? tenancyTenantByTenancy.get(tenancyId) : null;
      return {
        _id: `allocation:${String(a._id)}`,
        action: 'PAYMENT_ALLOCATED',
        resource: 'PaymentAllocation',
        resourceId: String(a._id),
        description: `Allocated ${activityMoney(a.amountCents)} to ${a.chargeType} charge for ${a.period}`,
        metadata: {
          period: a.period,
          chargeType: a.chargeType,
          amountCents: a.amountCents,
          ...(tenancyId ? { tenancyId } : {}),
          ...(houseId ? { houseId } : {}),
          ...(tenantId ? { tenantId } : {}),
        },
        createdAt: a.createdAt,
      };
    });
    const approvedReadingActivityRows = readings
      .filter((r) => r.status === 'APPROVED' && r.approvedAt)
      .map((r) => ({
        _id: `reading-approved:${String(r._id)}`,
        action: 'UTILITY_READING_APPROVED',
        resource: 'UtilityReading',
        resourceId: String(r._id),
        description: `${r.utilityType} reading approved for ${r.period}`,
        metadata: {
          period: r.period,
          utilityType: r.utilityType,
          kind: r.kind,
          readingMilli: r.readingMilli,
          houseId: String(r.houseId),
          tenancyId: String(r.tenancyId),
        },
        createdAt: r.approvedAt,
      }));
    const seenActivity = new Set();
    const activityRows = [
      ...auditActivityRows,
      ...movementActivityRows,
      ...statementActivityRows,
      ...adjustmentActivityRows,
      ...allocationActivityRows,
      ...approvedReadingActivityRows,
    ]
      .filter((row) => {
        if (!row.createdAt) return false;
        if (!row.resourceId) return true;
        const dedupeKey = `${row.action}:${row.resourceId}`;
        if (seenActivity.has(dedupeKey)) return false;
        seenActivity.add(dedupeKey);
        return true;
      })
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      .slice(0, 60);

    const insights = [];
    const money = (cents) => `KES ${(Math.max(0, cents || 0) / 100).toFixed(2)}`;
    if (houses.length === 0) {
      insights.push({ id: 'no-houses', severity: 'info', title: 'No active houses', detail: 'Add houses before generating billing or recording occupancy.' });
    } else if (vacant > 0) {
      insights.push({ id: 'vacancy', severity: 'warning', title: `${vacant} vacant house${vacant === 1 ? '' : 's'}`, detail: `${occupied} of ${houses.length} active houses are occupied (${occupancyRatePercent}% occupancy).` });
    } else {
      insights.push({ id: 'occupancy', severity: 'success', title: 'All active houses occupied', detail: `${occupied} of ${houses.length} active houses are occupied.` });
    }
    if (billedCents > 0 && collectedCents < billedCents) {
      const pct = Math.round((collectedCents / billedCents) * 1000) / 10;
      insights.push({ id: 'collection', severity: outstandingCents >= billedCents ? 'critical' : 'warning', title: `${pct}% of ${period} charges collected`, detail: `${money(Math.max(0, billedCents - collectedCents))} remains unpaid on this period's charges.` });
    } else if (billedCents > 0) {
      insights.push({ id: 'collection', severity: 'success', title: `${period} charges fully collected`, detail: `Collected ${money(collectedCents)} against ${money(billedCents)} billed.` });
    }
    const earlierOpen = openOutstandingCents - outstandingCents;
    if (earlierOpen > 0) {
      insights.push({ id: 'earlier-arrears', severity: 'warning', title: 'Earlier-period open balances', detail: `${money(earlierOpen)} of open charge balances comes from periods before ${period}.` });
    }
    if (overdueOpenCents > 0) {
      insights.push({ id: 'overdue', severity: 'warning', title: 'Overdue open charges', detail: `${money(overdueOpenCents)} of open charges is past its due date.` });
    }
    if (utilities.pendingReadings > 0) {
      insights.push({ id: 'pending-readings', severity: 'warning', title: `${utilities.pendingReadings} reading${utilities.pendingReadings === 1 ? '' : 's'} awaiting approval`, detail: 'RECORDED utility readings do not affect bills until approved.' });
    }
    for (const type of ['WATER', 'ELECTRICITY']) {
      const row = utilities.byType[type];
      if ((row.readingCount > 0 || row.chargeCount > 0) && !row.latestRate) {
        insights.push({
          id: `missing-rate-${type.toLowerCase()}`,
          severity: 'warning',
          title: `No ${type} utility rate configured`,
          detail: `${type} charges or readings exist, but no effective ${type} rate is recorded for this estate. Metered ${type} charges cannot be finalized until a rate is set.`,
        });
      }
      if (row.readingCount > 0 && row.meteredConfigHouseCount === 0) {
        insights.push({
          id: `missing-config-${type.toLowerCase()}`,
          severity: 'warning',
          title: `No metered ${type} billing line configured`,
          detail: `${row.readingCount} ${type} reading${row.readingCount === 1 ? '' : 's'} exist, but no active house has a METERED ${type} billing configuration.`,
        });
      }
    }
    if (unclassifiedHouses > 0) {
      insights.push({ id: 'unclassified', severity: 'info', title: `${unclassifiedHouses} unclassified house${unclassifiedHouses === 1 ? '' : 's'}`, detail: 'Assign a house type so recurring billing terms can resolve.' });
    }

    return {
      estate: {
        _id: estate._id,
        name: estate.name,
        address: estate.address,
        currency: estate.currency,
        timezone: estate.timezone,
        defaultDueDay: estate.defaultDueDay,
        billingSmsMode: estate.billingSmsMode,
        billingSmsTemplateVersion: estate.billingSmsTemplateVersion,
        isActive: estate.isActive,
      },
      period,
      metrics: {
        houseCount: houses.length,
        occupiedHouses: occupied,
        vacantHouses: vacant,
        unclassifiedHouses,
        tenantCount: tenants.length,
        currentPeriodBilledCents: billedCents,
        currentPeriodCollectedCents: collectedCents,
        currentPeriodOutstandingCents: outstandingCents,
        openOutstandingCents,
        overdueOpenCents,
        collectionRatePercent,
        occupancyRatePercent,
      },
      occupancy: {
        activeHouses: houses.length,
        occupiedHouses: occupied,
        vacantHouses: vacant,
        inactiveHouses: allHouses.length - houses.length,
        occupancyRatePercent,
      },
      collections: {
        period,
        billedCents,
        collectedCents,
        outstandingCents,
        openOutstandingCents,
        overdueOpenCents,
        collectionRatePercent,
      },
      chargeBreakdown,
      byHouseType: [...byType.values()].sort((a, b) => a.name.localeCompare(b.name)),
      inventory,
      tenants: tenantRows,
      movements: movementEvents.slice(0, 40),
      utilities,
      recentPayments: recentPaymentRows,
      activity: activityRows,
      insights,
    };
  },
};
