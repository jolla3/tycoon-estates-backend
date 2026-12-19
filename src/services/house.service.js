// src/services/house.service.js
//
// Every query is scoped by clientId first — estateId / estateFilter is an
// additional filter WITHIN that client, never a substitute for clientId.
import { House } from '../models/House.js';
import { Tenancy } from '../models/Tenancy.js';
import { Estate } from '../models/Estate.js';
import { HouseType } from '../models/HouseType.js';
import { Tenant } from '../models/Tenant.js';
import { RentCharge } from '../models/RentCharge.js';
import { HouseBillingConfig } from '../models/HouseBillingConfig.js';
import { AuditLog } from '../models/AuditLog.js';
import { Payment } from '../models/Payment.js';
import { UtilityReading } from '../models/UtilityReading.js';
import { Errors } from '../utils/errors.js';
import { paginationParams, paginatedResponse } from '../utils/pagination.js';
import { estateFilterClause } from '../utils/estateFilter.js';
import { escapeRegex } from '../utils/regex.js';
import { dateUtil } from '../utils/date.js';
import { houseTypeService } from './houseType.service.js';

import mongoose from 'mongoose';
async function balanceForHouse(clientId, houseId) {
  const period = dateUtil.currentPeriod();
  const charges = await RentCharge.find({ clientId, houseId }).lean();
  let billedCents = 0;
  let paidCents = 0;
  let outstandingCents = 0;
  let currentPeriodOutstandingCents = 0;
  for (const c of charges) {
    billedCents += (c.amountDueCents || 0) + (c.adjustmentCents || 0);
    paidCents += c.amountPaidCents || 0;
    outstandingCents += Math.max(c.balanceCents || 0, 0);
    if (c.period === period) currentPeriodOutstandingCents += Math.max(c.balanceCents || 0, 0);
  }
  return { billedCents, paidCents, outstandingCents, currentPeriodOutstandingCents, period };
}

export const houseService = {
  async create(clientId, estateId, data) {
    const estate = await Estate.findOne({ _id: estateId, clientId });
    if (!estate) throw Errors.EstateNotFound('Estate not found for your client');

    let houseType = null;
    if (data.houseTypeId) {
      houseType = await houseTypeService.assertOwned(clientId, estateId, data.houseTypeId);
    }

    const monthlyRent =
      data.monthlyRent !== undefined
        ? data.monthlyRent
        : houseType
          ? (houseType.defaultRentCents || 0) / 100
          : 0;

    const dueDay = data.dueDay ?? houseType?.defaultDueDay ?? estate.defaultDueDay ?? 5;

    const house = await House.create({
      clientId,
      estateId,
      houseNumber: data.houseNumber,
      houseTypeId: houseType?._id || null,
      billingSource: houseType ? 'HOUSE_TYPE' : 'MONTHLY_RENT',
      monthlyRent,
      dueDay,
      paymentReferences: data.paymentReferences || [],
      status: data.status || 'vacant',
      isActive: data.isActive !== false,
    });

    return house;
  },

  async list(clientId, estateFilter, query) {
    const { page, limit, skip } = paginationParams(query);
    const filter = { clientId, ...estateFilterClause(estateFilter) };

    // Active/inactive filtering is opt-in; omitting isActive returns every
    // house (active and inactive) so inactive records are never silently hidden.
    const activeParam = query.isActive;
    const requestedActive = activeParam === true || activeParam === 'true'
      ? true
      : activeParam === false || activeParam === 'false'
        ? false
        : null;
    if (requestedActive === true) filter.isActive = { $ne: false };
    if (requestedActive === false) filter.isActive = false;

    if (query.status === 'inactive') filter.isActive = false;
    else if (query.status) filter.status = query.status;
    if (query.estateId) filter.estateId = query.estateId;
    if (query.houseTypeId) filter.houseTypeId = query.houseTypeId;
    if (query.search) filter.houseNumber = new RegExp(escapeRegex(query.search), 'i');

    if (requestedActive === false && (query.status === 'vacant' || query.status === 'occupied')) {
      return paginatedResponse([], 0, { page, limit });
    }

    if (query.status === 'vacant') {
      const activeTenancyHouseIds = await Tenancy.distinct('houseId', {
        clientId,
        status: 'ACTIVE',
      });
      filter.isActive = { $ne: false };
      filter.tenantId = null;
      filter._id = { ...(filter._id || {}), $nin: activeTenancyHouseIds };
    }

    if (query.status === 'occupied') {
      filter.isActive = { $ne: false };
      filter.status = 'occupied';
      filter.tenantId = { $ne: null };

      // Build the full eligible set BEFORE pagination so skip/limit and total
      // reflect only houses with consistent occupancy (exactly one ACTIVE tenancy,
      // matching House.tenantId, tenant in the same client+estate).
      const activeTenancies = await Tenancy.find({
        clientId,
        status: 'ACTIVE',
        ...(filter.estateId ? { estateId: filter.estateId } : {}),
      }).select('houseId tenantId estateId').lean();
      const byHouse = new Map();
      for (const t of activeTenancies) {
        const hid = String(t.houseId);
        if (!byHouse.has(hid)) byHouse.set(hid, []);
        byHouse.get(hid).push(t);
      }

      const candidateIds = [];
      const expectedTenantByHouse = new Map();
      for (const [hid, rows] of byHouse) {
        if (rows.length !== 1) continue;
        candidateIds.push(rows[0].houseId);
        expectedTenantByHouse.set(hid, rows[0]);
      }
      if (candidateIds.length === 0) {
        return paginatedResponse([], 0, { page, limit });
      }

      const candidateHouses = await House.find({
        ...filter,
        _id: { ...(filter._id || {}), $in: candidateIds },
      }).select('_id tenantId estateId').lean();

      const tenantIds = [...new Set(candidateHouses.map((h) => h.tenantId).filter(Boolean).map(String))];
      const tenants = tenantIds.length
        ? await Tenant.find({ _id: { $in: tenantIds }, clientId }).select('_id estateId').lean()
        : [];
      const tenantMap = new Map(tenants.map((t) => [String(t._id), t]));

      const eligibleIds = [];
      for (const h of candidateHouses) {
        const row = expectedTenantByHouse.get(String(h._id));
        if (!row) continue;
        if (!h.tenantId || String(row.tenantId) !== String(h.tenantId)) continue;
        const tenant = tenantMap.get(String(h.tenantId));
        if (!tenant) continue;
        if (String(tenant.estateId) !== String(h.estateId)) continue;
        if (String(row.estateId) !== String(h.estateId)) continue;
        eligibleIds.push(h._id);
      }

      if (eligibleIds.length === 0) {
        return paginatedResponse([], 0, { page, limit });
      }
      filter._id = { ...(filter._id || {}), $in: eligibleIds };
    }

    let [items, total] = await Promise.all([
      House.find(filter).sort({ houseNumber: 1 }).skip(skip).limit(limit).lean(),
      House.countDocuments(filter),
    ]);

    const typeIds = [...new Set(items.map((h) => h.houseTypeId).filter(Boolean).map(String))];
    const types = typeIds.length
      ? await HouseType.find({ _id: { $in: typeIds }, clientId }).lean()
      : [];
    const typeMap = new Map(types.map((t) => [String(t._id), t]));

    const tenantIds = items.map((h) => h.tenantId).filter(Boolean);
    const tenants = tenantIds.length
      ? await Tenant.find({ _id: { $in: tenantIds }, clientId }).lean()
      : [];
    const tenantMap = new Map(tenants.map((t) => [String(t._id), t]));

    const houseIds = items.map((h) => h._id);
    const period = dateUtil.currentPeriod();
    const chargeAgg = houseIds.length
      ? await RentCharge.aggregate([
          { $match: { clientId, houseId: { $in: houseIds } } },
          {
            $group: {
              _id: '$houseId',
              billedCents: { $sum: { $add: ['$amountDueCents', { $ifNull: ['$adjustmentCents', 0] }] } },
              paidCents: { $sum: '$amountPaidCents' },
              outstandingCents: { $sum: { $max: ['$balanceCents', 0] } },
              currentPeriodOutstandingCents: {
                $sum: {
                  $cond: [{ $eq: ['$period', period] }, { $max: ['$balanceCents', 0] }, 0],
                },
              },
            },
          },
        ])
      : [];
    const balMap = new Map(
      chargeAgg.map((c) => [
        String(c._id),
        {
          billedCents: c.billedCents,
          paidCents: c.paidCents,
          outstandingCents: c.outstandingCents,
          currentPeriodOutstandingCents: c.currentPeriodOutstandingCents,
          period,
        },
      ])
    );

    const enriched = items.map((h) => {
      const tenant = h.tenantId ? tenantMap.get(String(h.tenantId)) : null;
      const ht = h.houseTypeId ? typeMap.get(String(h.houseTypeId)) : null;
      const occupancyState = h.isActive === false
        ? 'INACTIVE'
        : h.status === 'occupied'
          ? 'OCCUPIED'
          : 'VACANT';
      return {
        ...h,
        isActive: h.isActive !== false,
        occupancyState,
        state: occupancyState,
        houseType: ht ? { _id: ht._id, name: ht.name } : null,
        tenant: tenant
          ? { _id: tenant._id, name: tenant.name, phone: tenant.phone, status: tenant.status }
          : null,
        balance: balMap.get(String(h._id)) || {
          billedCents: 0,
          paidCents: 0,
          outstandingCents: 0,
          currentPeriodOutstandingCents: 0,
          period,
        },
      };
    });

    return paginatedResponse(enriched, total, { page, limit });
  },

  async update(clientId, houseId, updates, estateFilter = null) {
    const session = await mongoose.startSession();
    let updatedHouse;
    try {
      await session.withTransaction(async () => {
        const scope = {
          _id: houseId,
          clientId,
          ...estateFilterClause(estateFilter),
        };
        const lock = await House.updateOne(
          scope,
          { $inc: { billingConfigRev: 1 } },
          { session }
        );
        if ((lock.matchedCount ?? lock.n) !== 1) throw Errors.HouseNotFound();

        const current = await House.findOne(scope).session(session).lean();
        if (!current) throw Errors.HouseNotFound();

        const allowed = {};
        for (const key of ['houseNumber', 'monthlyRent', 'dueDay', 'status', 'paymentReferences']) {
          if (updates[key] !== undefined) allowed[key] = updates[key];
        }
        if (typeof updates.isActive === 'boolean') allowed.isActive = updates.isActive;

        const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
        const currentSource = current.billingSource || 'LEGACY_UNCLASSIFIED';

        if (updates.houseTypeId !== undefined) {
          if (updates.houseTypeId === null || updates.houseTypeId === '') {
            allowed.houseTypeId = null;
            if (currentSource === 'HOUSE_TYPE' && updates.billingSource === undefined) {
              allowed.billingSource = 'UNCONFIGURED';
            }
          } else {
            const type = await houseTypeService.assertOwned(
              clientId,
              current.estateId,
              updates.houseTypeId
            );
            allowed.houseTypeId = type._id;
            allowed.billingSource = 'HOUSE_TYPE';
          }
        }

        if (updates.billingSource !== undefined) {
          const choices = ['HOUSE_TYPE', 'HOUSE_CONFIG', 'MONTHLY_RENT', 'UNCONFIGURED'];
          if (!choices.includes(updates.billingSource)) {
            throw Errors.InvalidRequest('Invalid billingSource');
          }
          const resultingHouseTypeId = hasOwn(allowed, 'houseTypeId')
            ? allowed.houseTypeId
            : current.houseTypeId;

          if (updates.billingSource === 'HOUSE_TYPE') {
            if (!resultingHouseTypeId) {
              throw Errors.InvalidRequest('HOUSE_TYPE billing requires a HouseType assignment');
            }
            await houseTypeService.assertOwned(clientId, current.estateId, resultingHouseTypeId);
          }

          if (updates.billingSource === 'HOUSE_CONFIG') {
            const hasConfig = await HouseBillingConfig.exists({
              clientId,
              estateId: current.estateId,
              houseId: current._id,
              isActive: true,
              $or: [{ effectiveTo: null }, { effectiveTo: { $gt: new Date() } }],
            }).session(session);
            if (!hasConfig) {
              throw Errors.InvalidRequest('HOUSE_CONFIG billing requires an active HouseBillingConfig line');
            }
          }
          allowed.billingSource = updates.billingSource;
        }

        const nextSource = hasOwn(allowed, 'billingSource')
          ? allowed.billingSource
          : currentSource;
        const nextHouseTypeId = hasOwn(allowed, 'houseTypeId')
          ? allowed.houseTypeId
          : current.houseTypeId;
        const houseTypeChanged = String(nextHouseTypeId || '') !== String(current.houseTypeId || '');
        const sourceChanged = nextSource !== currentSource;
        const monthlyRentChanged = hasOwn(allowed, 'monthlyRent')
          && Number(allowed.monthlyRent) !== Number(current.monthlyRent);
        const dueDayChanged = hasOwn(allowed, 'dueDay')
          && Number(allowed.dueDay) !== Number(current.dueDay);

        const billingTermsChanged = sourceChanged
          || ((currentSource === 'HOUSE_TYPE' || nextSource === 'HOUSE_TYPE') && houseTypeChanged)
          || ((currentSource === 'MONTHLY_RENT' || nextSource === 'MONTHLY_RENT')
            && (monthlyRentChanged || dueDayChanged));

        if (billingTermsChanged) {
          const existingChargeCount = await RentCharge.countDocuments({
            clientId,
            estateId: current.estateId,
            houseId: current._id,
          }).session(session);
          if (existingChargeCount > 0) {
            throw Errors.Conflict(
              'Cannot change this House billing source or its active billing terms after charges exist. '
              + 'Install effective-dated House billing-source history before making that change.'
            );
          }
        }

        updatedHouse = await House.findOneAndUpdate(
          scope,
          { $set: allowed },
          { new: true, runValidators: true, session }
        );
        if (!updatedHouse) throw Errors.HouseNotFound();
      });
    } finally {
      await session.endSession();
    }
    return updatedHouse;
  },

  async get(clientId, houseId, estateFilter = null) {
    const house = await House.findOne({
      _id: houseId,
      clientId,
      ...estateFilterClause(estateFilter),
    }).lean();
    if (!house) throw Errors.HouseNotFound();

    const [estate, houseType, tenant, balance, billingConfigs, tenancies, charges, readings, payments] = await Promise.all([
      Estate.findOne({ _id: house.estateId, clientId }).lean(),
      house.houseTypeId
        ? HouseType.findOne({ _id: house.houseTypeId, clientId }).lean()
        : null,
      house.tenantId ? Tenant.findOne({ _id: house.tenantId, clientId }).lean() : null,
      balanceForHouse(clientId, house._id),
      HouseBillingConfig.find({ clientId, houseId: house._id }).sort({ chargeType: 1, effectiveFrom: -1 }).lean(),
      Tenancy.find({ clientId, houseId: house._id }).sort({ startAt: -1 }).limit(30).lean(),
      RentCharge.find({ clientId, houseId: house._id }).sort({ period: -1, dueDate: -1 }).limit(120).lean(),
      UtilityReading.find({ clientId, houseId: house._id }).sort({ period: -1, createdAt: -1 }).limit(80).lean(),
      Payment.find({ clientId, houseId: house._id, status: 'CONFIRMED' })
        .sort({ paymentDate: -1 }).limit(60).lean(),
    ]);

    const tenantIds = [...new Set([
      ...tenancies.map((t) => t.tenantId),
      ...payments.map((p) => p.tenantId),
      ...charges.map((c) => c.tenantId),
    ].filter(Boolean).map(String))];
    const tenantDocs = tenantIds.length
      ? await Tenant.find({ _id: { $in: tenantIds }, clientId }).select('_id name phone status').lean()
      : [];
    const tenantMap = new Map(tenantDocs.map((t) => [String(t._id), t]));
    const resolvedTenant = tenant || (house.tenantId ? tenantMap.get(String(house.tenantId)) : null) || null;

    const activity = await AuditLog.find({
      clientId,
      $or: [
        { resource: 'House', resourceId: house._id },
        { resource: 'Tenant', resourceId: house.tenantId },
        { resource: 'RentCharge', resourceId: { $exists: true }, estateId: house.estateId },
      ],
    })
      .sort({ createdAt: -1 })
      .limit(30)
      .lean();

    const houseActivity = activity.filter(
      (a) =>
        String(a.resourceId) === String(house._id) ||
        (house.tenantId && String(a.resourceId) === String(house.tenantId)) ||
        a.metadata?.houseId === String(house._id)
    );

    const tenancyRows = tenancies.map((t) => {
      const tDoc = t.tenantId ? tenantMap.get(String(t.tenantId)) : null;
      return {
        _id: t._id,
        tenantId: t.tenantId,
        tenantName: tDoc?.name || null,
        tenantPhone: tDoc?.phone || null,
        status: t.status,
        startAt: t.startAt,
        endAt: t.endAt || null,
        closeReason: t.closeReason || null,
        isCurrent: t.status === 'ACTIVE',
      };
    });
    const currentTenancy = tenancyRows.find((t) => t.isCurrent) || null;
    const tenancyTenantMap = new Map(tenancies.map((t) => [String(t._id), t.tenantId]));

    const previousTenancies = tenancyRows.filter((t) => t.status !== 'ACTIVE');

    const chargeRows = charges.map((c) => ({
      _id: c._id,
      period: c.period,
      chargeType: c.chargeType,
      description: c.description || '',
      status: c.status,
      amountDueCents: c.amountDueCents,
      adjustmentCents: c.adjustmentCents || 0,
      netDueCents: (c.amountDueCents || 0) + (c.adjustmentCents || 0),
      amountPaidCents: c.amountPaidCents || 0,
      balanceCents: c.balanceCents,
      dueDate: c.dueDate || null,
      billingMethod: c.billingMethod || 'FIXED',
      utilityType: c.utilityType || null,
      unitLabel: c.unitLabel || null,
      readingMilli: c.readingMilli ?? null,
      previousReadingMilli: c.previousReadingMilli ?? null,
      consumptionMilli: c.consumptionMilli ?? null,
      rateMilliCentsPerUnit: c.rateMilliCentsPerUnit ?? null,
      rateEffectiveFromPeriod: c.rateEffectiveFromPeriod ?? null,
      rateVersion: c.rateVersion ?? null,
      tenancyId: c.tenancyId || null,
      tenantId: c.tenantId || null,
      tenantName: c.tenantId ? tenantMap.get(String(c.tenantId))?.name || null : null,
      isCurrentTenancy: Boolean(c.tenancyId && currentTenancy && String(c.tenancyId) === String(currentTenancy._id)),
      attribution: !c.tenancyId
        ? 'UNATTRIBUTED_LEGACY'
        : currentTenancy && String(c.tenancyId) === String(currentTenancy._id)
          ? 'CURRENT_TENANCY'
          : 'PREVIOUS_TENANCY',
    }));

    const currentPeriod = dateUtil.currentPeriod();
    let billedCents = 0;
    let paidCents = 0;
    let outstandingCents = 0;
    let overdueCents = 0;
    const now = new Date();
    for (const c of chargeRows) {
      billedCents += c.netDueCents;
      paidCents += c.amountPaidCents;
      const open = Math.max(c.balanceCents || 0, 0);
      outstandingCents += open;
      if (open > 0 && c.dueDate && new Date(c.dueDate) < now) overdueCents += open;
    }

    const readingRows = readings.map((r) => ({
      _id: r._id,
      utilityType: r.utilityType,
      period: r.period,
      kind: r.kind,
      status: r.status,
      tenancyId: r.tenancyId,
      tenantName: tenantMap.get(String(tenancyTenantMap.get(String(r.tenancyId)) || ''))?.name || null,
      readingMilli: r.readingMilli,
      previousReadingMilli: r.previousReadingMilli ?? null,
      consumptionMilli: r.consumptionMilli ?? null,
      readingAt: r.readingAt || null,
      approvedAt: r.approvedAt || null,
      note: r.note || '',
      reason: r.reason || '',
      createdAt: r.createdAt,
    }));
    const pendingReadings = readingRows.filter((r) => r.status === 'RECORDED');
    const latestApprovedByType = {};
    for (const r of readingRows) {
      if (r.status !== 'APPROVED') continue;
      if (!latestApprovedByType[r.utilityType]) latestApprovedByType[r.utilityType] = r;
    }

    // Outstanding reading work: pending approvals plus missing approved readings
    // for current-period metered utility lines configured on this house.
    const expectedMeteredTypes = [...new Set(
      billingConfigs
        .filter((c) => c.isActive !== false && c.billingMethod === 'METERED'
          && (c.chargeType === 'WATER' || c.chargeType === 'ELECTRICITY'))
        .map((c) => c.chargeType)
    )];
    const outstandingReadings = [];
    for (const r of pendingReadings) {
      outstandingReadings.push({
        utilityType: r.utilityType,
        period: r.period,
        reason: 'PENDING_APPROVAL',
        readingId: r._id,
        readingMilli: r.readingMilli,
      });
    }
    for (const utilityType of expectedMeteredTypes) {
      const hasApprovedCurrent = readingRows.some(
        (r) => r.utilityType === utilityType && r.period === currentPeriod
          && r.status === 'APPROVED' && (r.kind === 'REGULAR' || r.kind === 'CLOSING')
      );
      if (!hasApprovedCurrent && !pendingReadings.some((r) => r.utilityType === utilityType && r.period === currentPeriod)) {
        outstandingReadings.push({
          utilityType,
          period: currentPeriod,
          reason: 'MISSING_APPROVED_READING',
          readingId: null,
          readingMilli: null,
        });
      }
    }

    const paymentRows = payments.map((p) => ({
      _id: p._id,
      origin: p.origin,
      status: p.status,
      amountCents: p.amountCents,
      paymentDate: p.paymentDate,
      paymentReference: p.paymentReference || null,
      tenderMethod: p.tenderMethod || null,
      receiptReference: p.evidenceReference || null,
      tenantId: p.tenantId || null,
      tenantName: p.tenantId ? tenantMap.get(String(p.tenantId))?.name || null : null,
      tenancyId: p.tenancyId || null,
      period: p.period || null,
      isCurrentTenancy: Boolean(p.tenancyId && currentTenancy && String(p.tenancyId) === String(currentTenancy._id)),
    }));

    const isUtilityCharge = (c) => c.chargeType === 'WATER' || c.chargeType === 'ELECTRICITY';
    const utilityCharges = chargeRows.filter(isUtilityCharge);
    const currentUtilityCharges = utilityCharges.filter((c) => c.period === currentPeriod);
    const totalsFor = (rows) => ({
      billedCents: rows.reduce((sum, c) => sum + c.netDueCents, 0),
      paidCents: rows.reduce((sum, c) => sum + c.amountPaidCents, 0),
      outstandingCents: rows.reduce((sum, c) => sum + Math.max(c.balanceCents || 0, 0), 0),
      chargeCount: rows.length,
    });
    const utilityTypeSummary = (type) => {
      const rows = currentUtilityCharges.filter((c) => c.chargeType === type);
      const typeReadings = readingRows.filter((r) => r.utilityType === type);
      return {
        utilityType: type,
        ...totalsFor(rows),
        approvedReadings: typeReadings.filter((r) => r.status === 'APPROVED').length,
        pendingReadings: typeReadings.filter((r) => r.status === 'RECORDED').length,
        readingCount: typeReadings.length,
      };
    };
    const otherChargeRows = chargeRows.filter((c) => c.chargeType === 'OTHER');
    const currentOtherCharges = otherChargeRows.filter((c) => c.period === currentPeriod);
    const utilitySummary = {
      scope: 'current_period',
      period: currentPeriod,
      ...totalsFor(currentUtilityCharges),
      approvedReadingCount: readingRows.filter((r) => r.status === 'APPROVED').length,
      pendingReadingCount: pendingReadings.length,
      byType: {
        WATER: utilityTypeSummary('WATER'),
        ELECTRICITY: utilityTypeSummary('ELECTRICITY'),
      },
      other: { chargeType: 'OTHER', ...totalsFor(currentOtherCharges) },
      allPeriods: {
        scope: 'all_periods',
        ...totalsFor(utilityCharges),
        other: { chargeType: 'OTHER', ...totalsFor(otherChargeRows) },
      },
    };

    const monthlyMap = new Map();
    for (const c of chargeRows) {
      const key = c.period || 'unknown';
      const row = monthlyMap.get(key) || {
        period: key,
        billedCents: 0,
        paidCents: 0,
        outstandingCents: 0,
        chargeCount: 0,
        status: 'PAID',
      };
      row.billedCents += c.netDueCents;
      row.paidCents += c.amountPaidCents;
      row.outstandingCents += Math.max(c.balanceCents || 0, 0);
      row.chargeCount += 1;
      if (row.outstandingCents > 0) {
        row.status = row.paidCents > 0 ? 'PARTIAL' : 'UNPAID';
      }
      monthlyMap.set(key, row);
    }

    const occupancyState = house.isActive === false
      ? 'INACTIVE'
      : (house.status === 'occupied' || currentTenancy || house.tenantId)
        ? 'OCCUPIED'
        : 'VACANT';

    return {
      ...house,
      occupancyState,
      state: occupancyState,
      estate: estate
        ? { _id: estate._id, name: estate.name, address: estate.address, currency: estate.currency, defaultDueDay: estate.defaultDueDay }
        : null,
      houseType: houseType
        ? {
            _id: houseType._id,
            name: houseType.name,
            defaultDueDay: houseType.defaultDueDay,
            defaultRentCents: houseType.defaultRentCents,
            billingSmsMode: houseType.billingSmsMode,
          }
        : null,
      tenant: resolvedTenant
        ? { _id: resolvedTenant._id, name: resolvedTenant.name, phone: resolvedTenant.phone, status: resolvedTenant.status }
        : null,
      balance,
      totals: {
        billedCents,
        paidCents,
        outstandingCents,
        overdueCents,
        currentPeriodOutstandingCents: balance.currentPeriodOutstandingCents,
        period: currentPeriod,
      },
      billingConfigs,
      fixedConfigs: billingConfigs.filter((c) => c.isActive !== false && (c.billingMethod || 'FIXED') === 'FIXED'),
      meteredConfigs: billingConfigs.filter((c) => c.isActive !== false && c.billingMethod === 'METERED'),
      manualConfigs: billingConfigs.filter((c) => c.isActive !== false && c.billingMethod === 'MANUAL'),
      tenancies: tenancyRows,
      currentTenancy: currentTenancy
        ? {
            ...currentTenancy,
            tenant: currentTenancy.tenantId
              ? {
                  _id: currentTenancy.tenantId,
                  name: currentTenancy.tenantName,
                  phone: currentTenancy.tenantPhone,
                }
              : null,
          }
        : null,
      previousTenancies,
      charges: chargeRows,
      currentPeriodCharges: chargeRows.filter((c) => c.period === currentPeriod),
      monthly: [...monthlyMap.values()].sort((a, b) => (a.period < b.period ? 1 : -1)).slice(0, 24),
      readings: readingRows,
      readingsSummary: {
        total: readingRows.length,
        approved: readingRows.filter((r) => r.status === 'APPROVED').length,
        pending: pendingReadings.length,
        rejected: readingRows.filter((r) => r.status === 'REJECTED').length,
        latestByType: latestApprovedByType,
      },
      outstandingReadings,
      payments: paymentRows,
      utilitySummary,
      activity: houseActivity.slice(0, 20),
    };
  },
};
