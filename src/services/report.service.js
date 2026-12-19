// src/services/report.service.js
import { RentCharge } from '../models/RentCharge.js';
import { BankTransaction } from '../models/BankTransaction.js';
import { Payment } from '../models/Payment.js';
import { SmsMessage } from '../models/SmsMessage.js';
import { rentService } from './rent.service.js';
import { dateUtil } from '../utils/date.js';
import { estateFilterClause } from '../utils/estateFilter.js';
import { House } from '../models/House.js';
import { Estate } from '../models/Estate.js';
import { Tenant } from '../models/Tenant.js';
import { HouseType } from '../models/HouseType.js';
import { BankAccount } from '../models/BankAccount.js';
import { BankConnection } from '../models/BankConnection.js';
import { UtilityReading } from '../models/UtilityReading.js';
import { BillingStatement } from '../models/BillingStatement.js';
import { ChargeAdjustment } from '../models/ChargeAdjustment.js';
import { mpesaTransactionService } from './mpesaTransaction.service.js';
import { UtilityRate } from '../models/UtilityRate.js';
import { Tenancy } from '../models/Tenancy.js';
import { Errors } from '../utils/errors.js';

const round1 = (value) => Math.round(value * 10) / 10;

function periodRangeEndingAt(period, count = 6) {
  const end = dateUtil.startOfMonth(period);
  return Array.from({ length: count }, (_, i) => end.subtract(count - 1 - i, 'month').format('YYYY-MM'));
}

function previousPeriodOf(period) {
  return dateUtil.startOfMonth(period).subtract(1, 'month').format('YYYY-MM');
}

function compareAmounts(currentCents, previousCents, higherIsBetter) {
  const current = Number.isFinite(currentCents) ? currentCents : null;
  const previous = Number.isFinite(previousCents) ? previousCents : null;
  if (current == null || previous == null) {
    return { available: false, currentCents: current, previousCents: previous, deltaCents: null, deltaPercent: null, direction: null, higherIsBetter };
  }
  const deltaCents = current - previous;
  const direction = deltaCents > 0 ? 'up' : deltaCents < 0 ? 'down' : 'flat';
  const deltaPercent = previous !== 0 ? round1((deltaCents / Math.abs(previous)) * 100) : null;
  return { available: true, currentCents: current, previousCents: previous, deltaCents, deltaPercent, direction, higherIsBetter };
}

function compareRates(currentPercent, previousPercent) {
  const current = Number.isFinite(currentPercent) ? currentPercent : null;
  const previous = Number.isFinite(previousPercent) ? previousPercent : null;
  if (current == null || previous == null) {
    return {
      available: false,
      currentPercent: current,
      previousPercent: previous,
      deltaPoints: null,
      direction: null,
      higherIsBetter: true,
      reason: current == null
        ? 'No billed charges were recorded for the selected period, so a collection rate is not defined.'
        : 'No billed charges were recorded for the previous period, so a rate comparison is not defined.',
    };
  }
  const deltaPoints = round1(current - previous);
  const direction = deltaPoints > 0 ? 'up' : deltaPoints < 0 ? 'down' : 'flat';
  return { available: true, currentPercent: current, previousPercent: previous, deltaPoints, direction, higherIsBetter: true };
}

export const reportPeriodHelpers = {
  round1,
  periodRangeEndingAt,
  previousPeriodOf,
  compareAmounts,
  compareRates,
};

export const reportService = {
  monthly: (clientId, estateFilter, period = dateUtil.currentPeriod()) => rentService.summary(clientId, estateFilter, period),

  /**
   * Richer dashboard payload — the frontend needs actual structured data
   * to render a dashboard, not just the bare rent summary (which is what
   * this returned before). Houses/rent/status come from one RentCharge
   * pass reused via rentService.summary(); bank/sms are separate,
   * lightweight aggregates for the current period.
   */
  async dashboard(clientId, estateFilter, period = dateUtil.currentPeriod()) {
    const scope = { clientId, ...estateFilterClause(estateFilter) };
    const trendPeriods = periodRangeEndingAt(period, 6);
    const previousPeriod = previousPeriodOf(period);
    const todayStart = dateUtil.now().startOf('day').toDate();
    const periodStart = dateUtil.startOfMonth(period).toDate();
    const periodEnd = dateUtil.endOfMonth(period).toDate();

    const [
      rent,
      houses,
      bank,
      sms,
      estates,
      tenants,
      types,
      recentPaymentsRaw,
      unmatchedBank,
      unclassifiedCount,
      openCharges,
      trendCharges,
      utilitySummary,
      persistedStatementCount,
      tenancyChangesRaw,
    ] = await Promise.all([
      rentService.summary(clientId, estateFilter, period),
      House.find({ ...scope, isActive: true }).select('status estateId houseTypeId houseNumber monthlyRent').lean(),
      this.bankTransactions(clientId, estateFilter, period),
      this.sms(clientId, estateFilter, { period }),
      Estate.find({ ...scope, isActive: true }).select('name').lean(),
      Tenant.find({ ...scope, status: 'active' }).select('houseId estateId name').lean(),
      HouseType.find({ clientId, isActive: true }).select('name').lean(),
      Payment.find({ ...scope, status: 'CONFIRMED' }).sort({ paymentDate: -1 }).limit(8).lean(),
      BankTransaction.find({ ...scope, matchStatus: 'UNMATCHED' }).select('amountCents').lean(),
      House.countDocuments({ ...scope, isActive: true, $or: [{ houseTypeId: null }, { houseTypeId: { $exists: false } }] }),
      RentCharge.find({
        ...scope,
        status: { $in: ['UNPAID', 'PARTIAL'] },
      })
        .select('tenantId houseId estateId balanceCents period dueDate chargeType')
        .lean(),
      RentCharge.find({ ...scope, period: { $in: trendPeriods } })
        .select('estateId houseId period chargeType amountDueCents adjustmentCents amountPaidCents balanceCents status')
        .lean(),
      this.utilities(clientId, estateFilter, period),
      BillingStatement.countDocuments({ ...scope, period }),
      Tenancy.find({
        ...scope,
        status: { $ne: 'VOID' },
        $or: [
          { startAt: { $gte: periodStart, $lte: periodEnd } },
          { endAt: { $gte: periodStart, $lte: periodEnd } },
        ],
      })
        .populate('houseId', 'houseNumber estateId')
        .populate('tenantId', 'name')
        .sort({ startAt: -1 })
        .limit(100)
        .lean(),
    ]);

    const periodCharges = trendCharges.filter((c) => c.period === period);

    const occupied = houses.filter((h) => h.status === 'occupied').length;
    const vacant = houses.filter((h) => h.status === 'vacant').length;
    const houseTotal = houses.length;
    const occupancyRatePercent =
      houseTotal > 0 ? Math.round((occupied / houseTotal) * 1000) / 10 : null;
    const billed = rent.expectedCents || 0;
    const collected = rent.collectedCents || 0;
    const collectionRatePercent =
      billed > 0 ? Math.round((collected / billed) * 1000) / 10 : null;

    // Outstanding tenants (charge-level, not Ledger account balance)
    const tenantOut = new Map();
    for (const c of openCharges) {
      const balance = Math.max(c.balanceCents || 0, 0);
      if (balance <= 0) continue;
      const tid = c.tenantId ? String(c.tenantId) : null;
      if (!tid) continue;
      tenantOut.set(tid, (tenantOut.get(tid) || 0) + balance);
    }
    const tenantsOutstanding = [...tenantOut.values()].filter((v) => v > 0).length;

    const positiveOpenCharges = openCharges.filter((c) => Math.max(c.balanceCents || 0, 0) > 0);
    const totalOpenBalanceCents = positiveOpenCharges.reduce((sum, c) => sum + Math.max(c.balanceCents || 0, 0), 0);
    const overdueOpenCharges = positiveOpenCharges.filter(
      (c) => c.dueDate && new Date(c.dueDate).getTime() < todayStart.getTime()
    );
    const overdueOpenBalanceCents = overdueOpenCharges.reduce((sum, c) => sum + Math.max(c.balanceCents || 0, 0), 0);

    const openPeriodBalanceCents = periodCharges.reduce((sum, c) => sum + Math.max(c.balanceCents || 0, 0), 0);

    // byEstate
    const estateName = new Map(estates.map((e) => [String(e._id), e.name]));
    const byEstateMap = new Map();
    for (const e of estates) {
      byEstateMap.set(String(e._id), {
        estateId: e._id,
        name: e.name,
        houses: 0,
        occupied: 0,
        vacant: 0,
        tenants: 0,
        billedCents: 0,
        collectedCents: 0,
        outstandingCents: 0,
        adjustmentsCents: 0,
      });
    }
    for (const h of houses) {
      const k = String(h.estateId);
      if (!byEstateMap.has(k)) {
        byEstateMap.set(k, {
          estateId: h.estateId,
          name: estateName.get(k) || 'Estate',
          houses: 0,
          occupied: 0,
          vacant: 0,
          tenants: 0,
          billedCents: 0,
          collectedCents: 0,
          outstandingCents: 0,
          adjustmentsCents: 0,
        });
      }
      const row = byEstateMap.get(k);
      row.houses += 1;
      if (h.status === 'occupied') row.occupied += 1;
      else row.vacant += 1;
    }
    for (const t of tenants) {
      const k = String(t.estateId);
      if (byEstateMap.has(k)) byEstateMap.get(k).tenants += 1;
    }

    const houseTypeByHouse = new Map(houses.map((h) => [String(h._id), h.houseTypeId ? String(h.houseTypeId) : null]));
    const typeName = new Map(types.map((t) => [String(t._id), t.name]));
    const byTypeMap = new Map();
    for (const t of types) {
      byTypeMap.set(String(t._id), {
        houseTypeId: t._id,
        name: t.name,
        houses: 0,
        occupied: 0,
        vacant: 0,
        billedCents: 0,
        collectedCents: 0,
        outstandingCents: 0,
        adjustmentsCents: 0,
      });
    }
    byTypeMap.set('__none__', {
      houseTypeId: null,
      name: 'Unclassified',
      houses: 0,
      occupied: 0,
      vacant: 0,
      billedCents: 0,
      collectedCents: 0,
      outstandingCents: 0,
      adjustmentsCents: 0,
    });
    for (const h of houses) {
      const k = h.houseTypeId ? String(h.houseTypeId) : '__none__';
      if (!byTypeMap.has(k)) {
        byTypeMap.set(k, {
          houseTypeId: h.houseTypeId,
          name: typeName.get(k) || 'Unknown',
          houses: 0,
          occupied: 0,
          vacant: 0,
          billedCents: 0,
          collectedCents: 0,
          outstandingCents: 0,
          adjustmentsCents: 0,
        });
      }
      const row = byTypeMap.get(k);
      row.houses += 1;
      if (h.status === 'occupied') row.occupied += 1;
      else row.vacant += 1;
    }
    for (const c of periodCharges) {
      const netDueCents = (c.amountDueCents || 0) + (c.adjustmentCents || 0);
      const balanceCents = Math.max(c.balanceCents || 0, 0);
      const ek = String(c.estateId);
      if (byEstateMap.has(ek)) {
        const row = byEstateMap.get(ek);
        row.billedCents += netDueCents;
        row.collectedCents += c.amountPaidCents || 0;
        row.outstandingCents += balanceCents;
        row.adjustmentsCents += c.adjustmentCents || 0;
      }
      const tk = houseTypeByHouse.get(String(c.houseId)) || '__none__';
      if (byTypeMap.has(tk)) {
        const row = byTypeMap.get(tk);
        row.billedCents += netDueCents;
        row.collectedCents += c.amountPaidCents || 0;
        row.outstandingCents += balanceCents;
        row.adjustmentsCents += c.adjustmentCents || 0;
      }
    }
    const withCollectionRate = (row) => ({
      ...row,
      occupancyRatePercent: row.houses > 0 ? round1((row.occupied / row.houses) * 100) : null,
      collectionRatePercent: row.billedCents > 0 ? round1((row.collectedCents / row.billedCents) * 100) : null,
    });
    const byEstate = [...byEstateMap.values()].map(withCollectionRate).sort((a, b) => a.name.localeCompare(b.name));
    const byHouseType = [...byTypeMap.values()]
      .filter((r) => r.houses > 0 || r.billedCents > 0)
      .map(withCollectionRate)
      .sort((a, b) => a.name.localeCompare(b.name));

    // Six-period trend for the dashboard/report charts (same scope, selected month last).
    const trendMap = new Map(
      trendPeriods.map((p) => [
        p,
        {
          period: p,
          billedCents: 0,
          collectedCents: 0,
          adjustmentsCents: 0,
          outstandingCents: 0,
          chargeCount: 0,
        },
      ])
    );
    for (const c of trendCharges) {
      const row = trendMap.get(c.period);
      if (!row) continue;
      row.billedCents += (c.amountDueCents || 0) + (c.adjustmentCents || 0);
      row.collectedCents += c.amountPaidCents || 0;
      row.adjustmentsCents += c.adjustmentCents || 0;
      row.outstandingCents += Math.max(c.balanceCents || 0, 0);
      row.chargeCount += 1;
    }
    const trend = trendPeriods.map((p) => {
      const row = trendMap.get(p);
      return {
        ...row,
        collectionRatePercent: row.billedCents > 0 ? round1((row.collectedCents / row.billedCents) * 100) : null,
      };
    });
    const previousRow = trendMap.get(previousPeriod) || {
      period: previousPeriod,
      billedCents: 0,
      collectedCents: 0,
      adjustmentsCents: 0,
      outstandingCents: 0,
      chargeCount: 0,
    };
    const previousCollectionRate =
      previousRow.billedCents > 0 ? round1((previousRow.collectedCents / previousRow.billedCents) * 100) : null;

    // Recent payment labels (IDs remain strings; names are additive presentation labels).
    const houseById = new Map(houses.map((h) => [String(h._id), h]));
    const tenantNameById = new Map(tenants.map((t) => [String(t._id), t.name]));
    const recentHouseIds = [...new Set(recentPaymentsRaw.map((p) => (p.houseId ? String(p.houseId) : null)).filter(Boolean))];
    const recentTenantIds = [...new Set(recentPaymentsRaw.map((p) => (p.tenantId ? String(p.tenantId) : null)).filter(Boolean))];
    const missingHouseIds = recentHouseIds.filter((id) => !houseById.has(id));
    const missingTenantIds = recentTenantIds.filter((id) => !tenantNameById.has(id));
    const [extraRecentHouses, extraRecentTenants] = await Promise.all([
      missingHouseIds.length
        ? House.find({ clientId, _id: { $in: missingHouseIds } }).select('houseNumber estateId').lean()
        : [],
      missingTenantIds.length
        ? Tenant.find({ clientId, _id: { $in: missingTenantIds } }).select('name').lean()
        : [],
    ]);
    for (const h of extraRecentHouses) houseById.set(String(h._id), h);
    for (const t of extraRecentTenants) tenantNameById.set(String(t._id), t.name);

    const recentPayments = recentPaymentsRaw.map((p) => ({
      _id: p._id,
      amountCents: p.amountCents,
      paymentDate: p.paymentDate,
      houseId: p.houseId,
      tenantId: p.tenantId,
      paymentReference: p.paymentReference,
      period: p.period,
      origin: p.origin,
      tenderMethod: p.tenderMethod,
      estateId: p.estateId,
      estateName: p.estateId ? estateName.get(String(p.estateId)) || null : null,
      houseNumber: p.houseId ? houseById.get(String(p.houseId))?.houseNumber || null : null,
      tenantName: p.tenantId ? tenantNameById.get(String(p.tenantId)) || null : null,
    }));

    // Tenancy movements in the selected Nairobi calendar month (immutable Tenancy records).
    const tenancyRows = [];
    for (const t of tenancyChangesRaw) {
      const house = t.houseId && typeof t.houseId === 'object' ? t.houseId : null;
      const tenant = t.tenantId && typeof t.tenantId === 'object' ? t.tenantId : null;
      const base = {
        id: t._id,
        estateId: house?.estateId || t.estateId,
        estateName: estateName.get(String(t.estateId)) || null,
        houseId: house?._id || t.houseId,
        houseNumber: house?.houseNumber || null,
        tenantId: tenant?._id || t.tenantId,
        tenantName: tenant?.name || null,
        status: t.status,
        closeReason: t.closeReason || null,
      };
      const startAt = t.startAt ? new Date(t.startAt).getTime() : null;
      const endAt = t.endAt ? new Date(t.endAt).getTime() : null;
      if (startAt != null && startAt >= periodStart.getTime() && startAt <= periodEnd.getTime()) {
        tenancyRows.push({ ...base, type: 'MOVE_IN', occurredAt: t.startAt });
      }
      if (endAt != null && endAt >= periodStart.getTime() && endAt <= periodEnd.getTime()) {
        tenancyRows.push({ ...base, type: 'MOVE_OUT', occurredAt: t.endAt });
      }
    }
    tenancyRows.sort((a, b) => new Date(b.occurredAt).getTime() - new Date(a.occurredAt).getTime());
    const moveIns = tenancyRows.filter((r) => r.type === 'MOVE_IN').length;
    const moveOuts = tenancyRows.filter((r) => r.type === 'MOVE_OUT').length;
    const tenancyMovements = {
      period,
      moveIns,
      moveOuts,
      netChange: moveIns - moveOuts,
      totalEvents: tenancyRows.length,
      rows: tenancyRows.slice(0, 50),
    };

    const recentActivity = [
      ...recentPayments.map((p) => ({
        id: `payment:${String(p._id)}`,
        kind: 'PAYMENT',
        label: 'Payment received',
        occurredAt: p.paymentDate,
        amountCents: p.amountCents,
        tenantName: p.tenantName,
        houseNumber: p.houseNumber,
        estateName: p.estateName,
        reference: p.paymentReference || null,
        origin: p.origin || null,
        tenderMethod: p.tenderMethod || null,
      })),
      ...tenancyRows.map((r) => ({
        id: `${r.type}:${String(r.id)}:${new Date(r.occurredAt).toISOString()}`,
        kind: r.type,
        label: r.type === 'MOVE_IN' ? 'Tenant moved in' : 'Tenant moved out',
        occurredAt: r.occurredAt,
        amountCents: null,
        tenantName: r.tenantName,
        houseNumber: r.houseNumber,
        estateName: r.estateName,
        reference: r.closeReason,
        origin: null,
        tenderMethod: null,
      })),
    ]
      .filter((item) => item.occurredAt)
      .sort((a, b) => new Date(b.occurredAt).getTime() - new Date(a.occurredAt).getTime())
      .slice(0, 12);

    const unmatchedAmountCents = unmatchedBank.reduce((sum, t) => sum + (t.amountCents || 0), 0);
    const unmatchedCount = unmatchedBank.length;
    const pendingReadingCount = utilitySummary.pendingReadingCount || 0;

    const insights = [];
    if (tenantsOutstanding > 0) {
      insights.push({
        id: 'arrears',
        title: 'Open tenant balances',
        description: 'Unpaid or partially paid tenant charges remain open and require follow-up.',
        count: tenantsOutstanding,
        countLabel: 'tenant(s)',
        secondaryCount: positiveOpenCharges.length,
        secondaryCountLabel: 'open charge(s)',
        amountCents: totalOpenBalanceCents,
        reason: 'RentCharge records with status UNPAID or PARTIAL and a positive balance. Balances are charge-level and do not net tenant credit.',
        severity: overdueOpenCharges.length > 0 ? 'critical' : 'warning',
        href: '/reports#arrears',
        actionLabel: 'Review arrears',
        source: 'RentCharge',
        requiresProduct: null,
      });
    }
    if (pendingReadingCount > 0) {
      insights.push({
        id: 'pending_readings',
        title: 'Utility readings awaiting approval',
        description: 'Recorded utility readings for the selected period have not been approved for billing.',
        count: pendingReadingCount,
        countLabel: 'reading(s)',
        secondaryCount: null,
        secondaryCountLabel: null,
        amountCents: null,
        reason: 'UtilityReading records with status RECORDED for the selected period in scope.',
        severity: 'warning',
        href: '/reports#utilities',
        actionLabel: 'Review pending readings',
        source: 'UtilityReading',
        requiresProduct: null,
      });
    }
    if (unmatchedCount > 0) {
      insights.push({
        id: 'unmatched_bank',
        title: 'Unmatched bank transactions',
        description: 'Bank transactions are waiting to be matched or reconciled to a house or receipt.',
        count: unmatchedCount,
        countLabel: 'transaction(s)',
        secondaryCount: null,
        secondaryCountLabel: null,
        amountCents: unmatchedAmountCents,
        reason: 'BankTransaction records with matchStatus UNMATCHED across all dates in scope.',
        severity: 'warning',
        href: '/transactions/unmatched',
        actionLabel: 'Open unmatched queue',
        source: 'BankTransaction',
        requiresProduct: 'BANKING',
      });
    }
    if (sms.failed > 0) {
      insights.push({
        id: 'failed_sms',
        title: 'Failed SMS messages',
        description: 'SMS messages failed delivery during the selected period.',
        count: sms.failed,
        countLabel: 'message(s)',
        secondaryCount: null,
        secondaryCountLabel: null,
        amountCents: null,
        reason: 'SmsMessage records with status failed created within the selected Nairobi calendar month.',
        severity: 'warning',
        href: '/sms',
        actionLabel: 'Review SMS delivery',
        source: 'SmsMessage',
        requiresProduct: null,
      });
    }
    if (vacant > 0) {
      insights.push({
        id: 'vacant_houses',
        title: 'Vacant houses',
        description: 'Active houses have no current occupancy recorded.',
        count: vacant,
        countLabel: 'house(s)',
        secondaryCount: null,
        secondaryCountLabel: null,
        amountCents: null,
        reason: 'House records with isActive true and status vacant.',
        severity: 'info',
        href: '/houses',
        actionLabel: 'Review houses',
        source: 'House',
        requiresProduct: null,
      });
    }
    if (unclassifiedCount > 0) {
      insights.push({
        id: 'unclassified_houses',
        title: 'Houses missing a house type',
        description: 'Active houses are not classified to a house type for plan-based billing.',
        count: unclassifiedCount,
        countLabel: 'house(s)',
        secondaryCount: null,
        secondaryCountLabel: null,
        amountCents: null,
        reason: 'House records with isActive true and no houseTypeId.',
        severity: 'warning',
        href: '/houses',
        actionLabel: 'Classify houses',
        source: 'House',
        requiresProduct: null,
      });
    }
    const severityOrder = { critical: 0, warning: 1, info: 2 };
    insights.sort((a, b) => (
      (severityOrder[a.severity] ?? 9) - (severityOrder[b.severity] ?? 9)
      || (b.amountCents ?? 0) - (a.amountCents ?? 0)
      || b.count - a.count
      || a.id.localeCompare(b.id)
    ));

    const alerts = [];
    if (tenantsOutstanding > 0) {
      alerts.push({
        kind: 'arrears',
        count: tenantsOutstanding,
        label: `${tenantsOutstanding} tenant(s) with open charge balances`,
        href: '/reports',
      });
    }
    if (unmatchedCount > 0) {
      alerts.push({
        kind: 'unmatched',
        count: unmatchedCount,
        label: `${unmatchedCount} unmatched bank transaction(s)`,
        href: '/transactions/unmatched',
      });
    }
    if (vacant > 0) {
      alerts.push({
        kind: 'vacant',
        count: vacant,
        label: `${vacant} vacant house(s)`,
        href: '/houses',
      });
    }
    if (unclassifiedCount > 0) {
      alerts.push({
        kind: 'unclassified',
        count: unclassifiedCount,
        label: `${unclassifiedCount} house(s) without HouseType`,
        href: '/houses',
      });
    }
    if (sms.failed > 0) {
      alerts.push({
        kind: 'sms_failed',
        count: sms.failed,
        label: `${sms.failed} failed SMS`,
        href: '/sms',
      });
    }

    const previousHasCharges = previousRow.chargeCount > 0;
    const noPreviousChargesReason = 'No charges were recorded for the previous period, so an amount comparison is not defined.';
    const compareAmountsWithCoverage = (currentCents, previousCents, higherIsBetter) => {
      if (previousHasCharges) return compareAmounts(currentCents, previousCents, higherIsBetter);
      const current = Number.isFinite(currentCents) ? currentCents : null;
      return {
        available: false,
        currentCents: current,
        previousCents: null,
        deltaCents: null,
        deltaPercent: null,
        direction: null,
        higherIsBetter,
        reason: noPreviousChargesReason,
      };
    };
    const comparisons = {
      previousPeriod,
      basis: 'Selected calendar month compared with the immediately preceding calendar month using the same client and estate scope.',
      billedCents: compareAmountsWithCoverage(billed, previousRow.billedCents, true),
      collectedCents: compareAmountsWithCoverage(collected, previousRow.collectedCents, true),
      openPeriodBalanceCents: compareAmountsWithCoverage(openPeriodBalanceCents, previousRow.outstandingCents, false),
      collectionRate: compareRates(collectionRatePercent, previousCollectionRate),
      totalArrearsCents: {
        available: false,
        currentCents: totalOpenBalanceCents,
        previousCents: null,
        deltaCents: null,
        deltaPercent: null,
        direction: null,
        higherIsBetter: false,
        reason: 'No historical portfolio arrears snapshots are stored.',
      },
      occupancyRate: {
        available: false,
        currentPercent: occupancyRatePercent,
        previousPercent: null,
        deltaPoints: null,
        direction: null,
        higherIsBetter: true,
        reason: 'No historical occupancy snapshots are stored; occupancy reflects current House records.',
      },
    };

    return {
      period,
      generatedAt: new Date().toISOString(),
      scope: {
        visibility: estateFilter ? (Array.isArray(estateFilter) ? 'ESTATE_RESTRICTED' : 'ESTATE') : 'CLIENT_WIDE',
        estateId: typeof estateFilter === 'string' ? String(estateFilter) : null,
        estateCount: estates.length,
      },
      previousPeriod: {
        period: previousPeriod,
        billedCents: previousRow.billedCents,
        collectedCents: previousRow.collectedCents,
        outstandingCents: previousRow.outstandingCents,
        collectionRatePercent: previousCollectionRate,
        chargeCount: previousRow.chargeCount,
      },
      comparisons,
      trend,
      statementSummary: {
        billableChargeCount: periodCharges.length,
        persistedStatementCount,
        utilityPreview: utilitySummary.totals,
      },
      operations: {
        pendingUtilityReadings: pendingReadingCount,
        utilityBilledCents: utilitySummary.totals?.billedCents ?? null,
        utilityBalanceCents: utilitySummary.totals?.balanceCents ?? null,
        waterConsumptionMilli: utilitySummary.totals?.waterConsumptionMilli ?? null,
        electricityConsumptionMilli: utilitySummary.totals?.electricityConsumptionMilli ?? null,
        unclassifiedHouses: unclassifiedCount,
        tenancyMoveIns: moveIns,
        tenancyMoveOuts: moveOuts,
        utilityChargeCount: utilitySummary.totals?.chargeCount ?? null,
        utilityReadingCount: utilitySummary.totals?.readingCount ?? null,
      },
      tenancyMovements,
      recentActivity,
      portfolio: {
        estateCount: estates.length,
        houseCount: houseTotal,
        occupiedHouses: occupied,
        vacantHouses: vacant,
        occupancyRatePercent,
        tenantCount: tenants.length,
        houseTypeCount: types.length,
        unclassifiedHouses: unclassifiedCount,
      },
      houses: { total: houseTotal, occupied, vacant },
      rent: {
        expectedCents: billed,
        collectedCents: collected,
        outstandingCents: rent.outstandingCents,
        openPeriodBalanceCents,
        adjustmentsCents: periodCharges.reduce((sum, c) => sum + (c.adjustmentCents || 0), 0),
        collectionRatePercent,
        totalOpenBalanceCents,
        overdueOpenBalanceCents,
        openChargeCount: positiveOpenCharges.length,
        overdueChargeCount: overdueOpenCharges.length,
      },
      status: { paid: rent.paid, partial: rent.partial, unpaid: rent.unpaid },
      bank: {
        creditsCents: bank.totalCreditsCents,
        debitsCents: bank.totalDebitsCents,
        matched: bank.matched,
        unmatched: bank.unmatched,
        unmatchedAllTime: unmatchedCount,
        unmatchedAmountCents,
      },
      sms,
      byEstate,
      byHouseType,
      alerts,
      insights,
      recentPayments,
      tenantsWithOutstandingCount: tenantsOutstanding,
    };
  },



  /**
   * Management report bundle for the Reports centre.
   * Charge metrics from RentCharge; bank/sms from their collections.
   */
  async managementSummary(clientId, estateFilter, period = dateUtil.currentPeriod()) {
    const dash = await this.dashboard(clientId, estateFilter, period);
    const [arrears, billedVsPaid, utilities] = await Promise.all([
      this.arrears(clientId, estateFilter, period),
      this.billedVsPaid(clientId, estateFilter, period),
      this.utilities(clientId, estateFilter, period),
    ]);
    const { checkEntitlement } = await import('./entitlement.service.js');
    const [bankingGate, mpesaGate] = await Promise.all([
      checkEntitlement(clientId, 'BANKING'),
      checkEntitlement(clientId, 'MPESA'),
    ]);
    const sections = { arrears, billedVsPaid, utilities };
    if (mpesaGate.entitled) {
      try {
        const end = dateUtil.endOfMonth(period).toDate();
        const start = dateUtil.startOfMonth(period).toDate();
        sections.mpesa = await mpesaTransactionService.summary(clientId, estateFilter, {
          startDate: start.toISOString(), endDate: end.toISOString(),
        });
      } catch (err) {
        sections.mpesa = { unavailable: true, reason: err.code || 'UNAVAILABLE' };
      }
    }
    if (bankingGate.entitled) {
      sections.banking = await this.banking(clientId, estateFilter, { period });
    }
    return {
      ...dash,
      ...sections,
      entitledSections: {
        banking: bankingGate.entitled,
        mpesa: mpesaGate.entitled,
      },
    };
  },

  async arrears(clientId, estateFilter, period = dateUtil.currentPeriod()) {
    // Open balances across periods (true arrears), not only the selected period.
    // `period` is returned for context; filter is intentionally not limited to it.
    const filter = {
      clientId,
      status: { $in: ['UNPAID', 'PARTIAL'] },
      ...estateFilterClause(estateFilter),
    };

    const charges = await RentCharge.find(filter)
      .populate('houseId', 'houseNumber estateId')
      .populate('tenantId', 'name phone')
      .sort({ period: 1, houseId: 1 })
      .lean();

    const estateIds = [...new Set(charges.map((c) => (c.estateId ? String(c.estateId) : null)).filter(Boolean))];
    const estates = estateIds.length
      ? await Estate.find({ clientId, _id: { $in: estateIds } }).select('name').lean()
      : [];
    const estateNameById = new Map(estates.map((e) => [String(e._id), e.name]));

    return charges.map((c) => ({
      estateId: c.estateId,
      estateName: c.estateId ? estateNameById.get(String(c.estateId)) || null : null,
      houseId: c.houseId?._id || c.houseId,
      house: c.houseId?.houseNumber || null,
      tenantId: c.tenantId?._id || c.tenantId,
      tenant: c.tenantId?.name || null,
      period: c.period,
      chargeType: c.chargeType || 'RENT',
      originalDueCents: c.amountDueCents,
      adjustmentCents: c.adjustmentCents || 0,
      netDueCents: c.amountDueCents + (c.adjustmentCents || 0),
      dueCents: c.amountDueCents + (c.adjustmentCents || 0),
      paidCents: c.amountPaidCents,
      balanceCents: c.balanceCents,
      status: c.status,
      dueDate: c.dueDate,
      referencePeriod: period,
    }));
  },

  async payments(clientId, estateFilter, query = {}) {
    const limit = Number(query?.limit ?? 50);
    const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 500) : 50;
    const period = query?.period || null;
    if (period && !/^\d{4}-(0[1-9]|1[0-2])$/.test(String(period))) {
      throw Errors.InvalidRequest('period must be in YYYY-MM format');
    }
    const filter = { clientId, status: 'CONFIRMED', ...estateFilterClause(estateFilter) };
    if (period) {
      filter.paymentDate = { $gte: dateUtil.startOfMonth(period).toDate(), $lte: dateUtil.endOfMonth(period).toDate() };
    }
    const rows = await Payment.find(filter)
      .sort({ paymentDate: -1, _id: -1 })
      .limit(safeLimit)
      .select('estateId houseId tenantId tenancyId origin tenderMethod amountCents paymentDate paymentReference period status evidenceReference recordedAt')
      .lean();
    const houseIds = [...new Set(rows.map((r) => (r.houseId ? String(r.houseId) : null)).filter(Boolean))];
    const tenantIds = [...new Set(rows.map((r) => (r.tenantId ? String(r.tenantId) : null)).filter(Boolean))];
    const estateIds = [...new Set(rows.map((r) => (r.estateId ? String(r.estateId) : null)).filter(Boolean))];
    const [houses, tenants, estates] = await Promise.all([
      houseIds.length ? House.find({ clientId, _id: { $in: houseIds } }).select('houseNumber estateId').lean() : [],
      tenantIds.length ? Tenant.find({ clientId, _id: { $in: tenantIds } }).select('name').lean() : [],
      estateIds.length ? Estate.find({ clientId, _id: { $in: estateIds } }).select('name').lean() : [],
    ]);
    const houseById = new Map(houses.map((h) => [String(h._id), h]));
    const tenantById = new Map(tenants.map((t) => [String(t._id), t]));
    const estateById = new Map(estates.map((e) => [String(e._id), e]));
    return rows.map((r) => ({
      ...r,
      estateName: r.estateId ? estateById.get(String(r.estateId))?.name || null : null,
      houseNumber: r.houseId ? houseById.get(String(r.houseId))?.houseNumber || null : null,
      tenantName: r.tenantId ? tenantById.get(String(r.tenantId))?.name || null : null,
    }));
  },

  async bankTransactions(clientId, estateFilter, period = dateUtil.currentPeriod()) {
    const start = dateUtil.startOfMonth(period).toDate();
    const end = dateUtil.endOfMonth(period).toDate();
    const filter = { clientId, transactionDate: { $gte: start, $lte: end }, ...estateFilterClause(estateFilter) };

    const txns = await BankTransaction.find(filter);

    const out = { totalCreditsCents: 0, totalDebitsCents: 0, matched: 0, unmatched: 0 };
    for (const t of txns) {
      if (t.eventType === 'CREDIT') out.totalCreditsCents += t.amountCents;
      else out.totalDebitsCents += t.amountCents;
      if (t.matchStatus === 'MATCHED') out.matched += 1;
      else out.unmatched += 1;
    }
    return out;
  },

  async sms(clientId, estateFilter, query = {}) {
    const period = (typeof query === 'string' ? query : query?.period) || null;
    if (period && !/^\d{4}-(0[1-9]|1[0-2])$/.test(String(period))) {
      throw Errors.InvalidRequest('period must be in YYYY-MM format');
    }
    const filter = { clientId, ...estateFilterClause(estateFilter) };
    if (period) {
      filter.createdAt = {
        $gte: dateUtil.startOfMonth(period).toDate(),
        $lte: dateUtil.endOfMonth(period).toDate(),
      };
    }
    const messages = await SmsMessage.find(filter)
      .select('estateId tenantId houseId type status notificationVersion templateVersion statementId segmentCount broadcastId period deliveryMode failureReason createdAt sentAt failedAt')
      .sort({ createdAt: -1, _id: -1 })
      .lean();
    const byStatus = { queued: 0, processing: 0, sent: 0, failed: 0, unknown: 0, cancelled: 0 };
    const byType = {};
    const byTemplateVersion = {};
    let segments = 0;
    let statementLinked = 0;
    let protectedCount = 0;
    for (const m of messages) {
      const status = m.status || 'unknown';
      byStatus[status] = (byStatus[status] || 0) + 1;
      const type = m.type || 'general';
      byType[type] = (byType[type] || 0) + 1;
      const version = m.templateVersion || m.notificationVersion || 'unknown';
      byTemplateVersion[version] = (byTemplateVersion[version] || 0) + 1;
      if (Number.isSafeInteger(m.segmentCount)) segments += m.segmentCount;
      if (m.statementId) statementLinked += 1;
      if (m.deliveryMode === 'G5_PROTECTED') protectedCount += 1;
    }
    const sent = byStatus.sent || 0;
    const failed = byStatus.failed || 0;
    const unknown = byStatus.unknown || 0;
    const pending = (byStatus.queued || 0) + (byStatus.processing || 0);
    const attempted = sent + failed + unknown;
    const recordRows = messages.slice(0, 100);
    const smsEstateIds = [...new Set(recordRows.map((m) => (m.estateId ? String(m.estateId) : null)).filter(Boolean))];
    const smsTenantIds = [...new Set(recordRows.map((m) => (m.tenantId ? String(m.tenantId) : null)).filter(Boolean))];
    const smsHouseIds = [...new Set(recordRows.map((m) => (m.houseId ? String(m.houseId) : null)).filter(Boolean))];
    const [smsEstates, smsTenants, smsHouses] = await Promise.all([
      smsEstateIds.length ? Estate.find({ clientId, _id: { $in: smsEstateIds } }).select('name').lean() : [],
      smsTenantIds.length ? Tenant.find({ clientId, _id: { $in: smsTenantIds } }).select('name').lean() : [],
      smsHouseIds.length ? House.find({ clientId, _id: { $in: smsHouseIds } }).select('houseNumber').lean() : [],
    ]);
    const smsEstateNames = new Map(smsEstates.map((e) => [String(e._id), e.name]));
    const smsTenantNames = new Map(smsTenants.map((t) => [String(t._id), t.name]));
    const smsHouseNumbers = new Map(smsHouses.map((h) => [String(h._id), h.houseNumber]));
    const records = recordRows.map((m) => ({
      id: m._id,
      estateId: m.estateId,
      estateName: m.estateId ? smsEstateNames.get(String(m.estateId)) || null : null,
      tenantId: m.tenantId || null,
      tenantName: m.tenantId ? smsTenantNames.get(String(m.tenantId)) || null : null,
      houseId: m.houseId || null,
      houseNumber: m.houseId ? smsHouseNumbers.get(String(m.houseId)) || null : null,
      type: m.type || 'general',
      status: m.status,
      templateVersion: m.templateVersion || m.notificationVersion || null,
      notificationVersion: m.notificationVersion || null,
      period: m.period || null,
      segments: Number.isSafeInteger(m.segmentCount) ? m.segmentCount : null,
      deliveryMode: m.deliveryMode || null,
      failureReason: m.failureReason || null,
      createdAt: m.createdAt,
      sentAt: m.sentAt || null,
      failedAt: m.failedAt || null,
    }));
    return {
      period,
      total: messages.length,
      sent,
      failed,
      pending,
      unknown,
      queued: byStatus.queued || 0,
      processing: byStatus.processing || 0,
      cancelled: byStatus.cancelled || 0,
      attempted,
      deliveryRatePercent: attempted > 0 ? Math.round((sent / attempted) * 1000) / 10 : null,
      segments,
      statementLinked,
      protectedCount,
      byStatus,
      byType,
      byTemplateVersion,
      recordCount: records.length,
      records,
    };
  },

  /**
   * Billed / Paid / Outstanding by charge type for a period,
   * plus previous-period arrears totals.
   */
  async billedVsPaid(clientId, estateFilter, period) {
    const p = period || dateUtil.currentPeriod();
    const filter = { clientId, period: p, ...estateFilterClause(estateFilter) };
    const charges = await RentCharge.find(filter).lean();

    const byChargeType = {};
    let billedCents = 0;
    let adjustmentsCents = 0;
    let paidCents = 0;
    let outstandingCents = 0;

    for (const c of charges) {
      const type = c.chargeType || 'RENT';
      if (!byChargeType[type]) {
        byChargeType[type] = { billedCents: 0, paidCents: 0, balanceCents: 0 };
      }
      const adjustmentCents = c.adjustmentCents || 0;
      const netDueCents = (c.amountDueCents || 0) + adjustmentCents;
      byChargeType[type].billedCents += netDueCents;
      byChargeType[type].adjustmentsCents = (byChargeType[type].adjustmentsCents || 0) + adjustmentCents;
      byChargeType[type].paidCents += c.amountPaidCents;
      byChargeType[type].balanceCents += Math.max(c.balanceCents, 0);
      billedCents += netDueCents;
      adjustmentsCents += adjustmentCents;
      paidCents += c.amountPaidCents;
      outstandingCents += Math.max(c.balanceCents, 0);
    }

    // Previous arrears: balances on charges before this period
    const arrearsFilter = {
      clientId,
      period: { $lt: p },
      status: { $in: ['UNPAID', 'PARTIAL'] },
      ...estateFilterClause(estateFilter),
    };
    const prior = await RentCharge.find(arrearsFilter).lean();
    let previousArrearsCents = 0;
    const previousArrearsByType = {};
    for (const c of prior) {
      const type = c.chargeType || 'RENT';
      previousArrearsByType[type] = (previousArrearsByType[type] || 0) + Math.max(c.balanceCents, 0);
      previousArrearsCents += Math.max(c.balanceCents, 0);
    }

    return {
      period: p,
      byChargeType,
      total: { billedCents, adjustmentsCents, paidCents, balanceCents: outstandingCents },
      adjustmentsCents,
      previousArrearsCents,
      previousArrearsByType,
      totalOutstandingIncludingArrearsCents: outstandingCents + previousArrearsCents,
    };
  },

  /**
   * Utility consumption + billed/paid/balance aggregates by utility type.
   * Consumption is only from APPROVED readings (milli-units); money is from
   * RentCharge projections including manual and metered utility charges.
   */
  async utilities(clientId, estateFilter, period = dateUtil.currentPeriod()) {
    const scope = { clientId, ...estateFilterClause(estateFilter) };
    const charges = await RentCharge.find({
      ...scope, period, chargeType: { $in: ['WATER', 'ELECTRICITY'] },
    }).lean();
    const chargeIds = charges.map((c) => c._id);
    const [readings, pendingReadings, rates, adjustments] = await Promise.all([
      UtilityReading.find({
        ...scope, period, status: 'APPROVED', kind: { $in: ['REGULAR', 'CLOSING'] },
        utilityType: { $in: ['WATER', 'ELECTRICITY'] },
      }).lean(),
      UtilityReading.find({
        ...scope, period, status: 'RECORDED',
        utilityType: { $in: ['WATER', 'ELECTRICITY'] },
      }).sort({ createdAt: -1, _id: -1 }).lean(),
      UtilityRate.find({ ...scope, effectiveFromPeriod: { $lte: period } })
        .sort({ effectiveFromPeriod: -1, version: -1 }).lean(),
      chargeIds.length
        ? ChargeAdjustment.find({ ...scope, period, rentChargeId: { $in: chargeIds } }).lean()
        : [],
    ]);
    const byType = {
      WATER: { utilityType: 'WATER', consumptionMilli: 0, billedCents: 0, meteredBilledCents: 0, manualBilledCents: 0, adjustmentsCents: 0, paidCents: 0, balanceCents: 0, chargeCount: 0, readingCount: 0 },
      ELECTRICITY: { utilityType: 'ELECTRICITY', consumptionMilli: 0, billedCents: 0, meteredBilledCents: 0, manualBilledCents: 0, adjustmentsCents: 0, paidCents: 0, balanceCents: 0, chargeCount: 0, readingCount: 0 },
    };
    const byEstateMap = new Map();
    const byHouseMap = new Map();
    const readingByHouse = new Map();
    for (const r of readings) {
      const type = byType[r.utilityType];
      if (!type) continue;
      type.readingCount += 1;
      type.consumptionMilli += Math.max(0, r.consumptionMilli || 0);
      const key = `${String(r.estateId)}::${String(r.houseId)}::${r.utilityType}`;
      if (!readingByHouse.has(key)) {
        readingByHouse.set(key, {
          estateId: r.estateId, houseId: r.houseId, tenancyId: r.tenancyId,
          utilityType: r.utilityType, period,
          readingId: r._id, consumptionMilli: 0, readingMilli: r.readingMilli,
          previousReadingMilli: r.previousReadingMilli,
        });
      }
      readingByHouse.get(key).consumptionMilli += Math.max(0, r.consumptionMilli || 0);
    }
    for (const c of charges) {
      const type = byType[c.chargeType];
      if (!type) continue;
      const netDue = (c.amountDueCents || 0) + (c.adjustmentCents || 0);
      type.billedCents += netDue;
      if (c.billingMethod === 'METERED') type.meteredBilledCents += netDue;
      if (c.billingMethod === 'MANUAL') type.manualBilledCents += netDue;
      type.adjustmentsCents += c.adjustmentCents || 0;
      type.paidCents += c.amountPaidCents || 0;
      type.balanceCents += Math.max(c.balanceCents || 0, 0);
      type.chargeCount += 1;
      const ek = String(c.estateId);
      if (!byEstateMap.has(ek)) {
        byEstateMap.set(ek, { estateId: c.estateId, WATER: { consumptionMilli: 0, billedCents: 0, balanceCents: 0 }, ELECTRICITY: { consumptionMilli: 0, billedCents: 0, balanceCents: 0 } });
      }
      const es = byEstateMap.get(ek)[c.chargeType];
      es.billedCents += netDue;
      es.balanceCents += Math.max(c.balanceCents || 0, 0);
      const hk = `${String(c.houseId)}::${c.chargeType}`;
      if (!byHouseMap.has(hk)) {
        byHouseMap.set(hk, {
          estateId: c.estateId, houseId: c.houseId, tenancyId: c.tenancyId,
          utilityType: c.chargeType, period, billingMethod: c.billingMethod || 'FIXED',
          billedCents: 0, adjustmentsCents: 0, paidCents: 0, balanceCents: 0,
          chargeId: c._id, consumptionMilli: 0,
        });
      }
      const hs = byHouseMap.get(hk);
      hs.billedCents += netDue;
      hs.adjustmentsCents += c.adjustmentCents || 0;
      hs.paidCents += c.amountPaidCents || 0;
      hs.balanceCents += c.balanceCents || 0;
    }
    for (const r of readingByHouse.values()) {
      const ek = String(r.estateId);
      if (byEstateMap.has(ek) && byEstateMap.get(ek)[r.utilityType]) {
        byEstateMap.get(ek)[r.utilityType].consumptionMilli += r.consumptionMilli;
      }
      const hk = `${String(r.houseId)}::${r.utilityType}`;
      if (byHouseMap.has(hk)) byHouseMap.get(hk).consumptionMilli = r.consumptionMilli;
    }
    const effectiveRates = new Map();
    for (const r of rates) {
      const key = `${String(r.estateId)}::${r.utilityType}`;
      if (effectiveRates.has(key)) continue;
      effectiveRates.set(key, {
        id: r._id,
        estateId: r.estateId,
        utilityType: r.utilityType,
        rateMilliCentsPerUnit: r.rateMilliCentsPerUnit,
        rateCurrencyPerUnit: (() => {
          const value = Number.isSafeInteger(r.rateMilliCentsPerUnit) ? r.rateMilliCentsPerUnit : 0;
          const whole = Math.floor(value / 100000);
          const frac = String(value % 100000).padStart(5, '0').replace(/0+$/, '');
          return frac ? `${whole}.${frac}` : String(whole);
        })(),
        effectiveFromPeriod: r.effectiveFromPeriod,
        version: r.version,
      });
    }
    const round3 = (milli) => Number((milli / 1000).toFixed(3));
    const byUtilityType = Object.fromEntries(Object.values(byType).map((t) => [
      t.utilityType,
      { ...t, consumptionUnits: round3(t.consumptionMilli) },
    ]));
    const totals = Object.values(byUtilityType).reduce((acc, t) => {
      acc.billedCents += t.billedCents;
      acc.adjustmentsCents += t.adjustmentsCents;
      acc.paidCents += t.paidCents;
      acc.balanceCents += t.balanceCents;
      acc.waterConsumptionMilli += t.utilityType === 'WATER' ? t.consumptionMilli : 0;
      acc.electricityConsumptionMilli += t.utilityType === 'ELECTRICITY' ? t.consumptionMilli : 0;
      acc.chargeCount += t.chargeCount;
      acc.readingCount += t.readingCount;
      return acc;
    }, { billedCents: 0, adjustmentsCents: 0, paidCents: 0, balanceCents: 0, waterConsumptionMilli: 0, electricityConsumptionMilli: 0, chargeCount: 0, readingCount: 0 });
    totals.waterConsumptionUnits = round3(totals.waterConsumptionMilli);
    totals.electricityConsumptionUnits = round3(totals.electricityConsumptionMilli);
    totals.pendingReadingCount = pendingReadings.length;
    const utilityHouseIds = [...new Set([
      ...[...byHouseMap.values()].map((r) => String(r.houseId)),
      ...pendingReadings.map((r) => String(r.houseId)),
    ])];
    const utilityEstateIds = [...new Set([
      ...[...byEstateMap.values()].map((r) => String(r.estateId)),
      ...pendingReadings.map((r) => String(r.estateId)),
      ...rates.map((r) => String(r.estateId)),
    ])];
    const [utilityHouses, utilityEstates] = await Promise.all([
      utilityHouseIds.length
        ? House.find({ clientId, _id: { $in: utilityHouseIds } }).select('houseNumber estateId').lean()
        : [],
      utilityEstateIds.length
        ? Estate.find({ clientId, _id: { $in: utilityEstateIds } }).select('name').lean()
        : [],
    ]);
    const utilityHouseById = new Map(utilityHouses.map((h) => [String(h._id), h]));
    const utilityEstateById = new Map(utilityEstates.map((e) => [String(e._id), e]));
    return {
      period,
      byUtilityType,
      totals,
      byEstate: [...byEstateMap.values()].map((row) => ({
        ...row,
        estateName: utilityEstateById.get(String(row.estateId))?.name || null,
      })),
      houses: [...byHouseMap.values()].map((row) => ({
        ...row,
        estateName: utilityEstateById.get(String(row.estateId))?.name || null,
        houseNumber: utilityHouseById.get(String(row.houseId))?.houseNumber || null,
      })),
      pendingReadings: pendingReadings.map((r) => ({
        id: r._id,
        estateId: r.estateId,
        estateName: utilityEstateById.get(String(r.estateId))?.name || null,
        houseId: r.houseId,
        houseNumber: utilityHouseById.get(String(r.houseId))?.houseNumber || null,
        tenancyId: r.tenancyId,
        utilityType: r.utilityType,
        period: r.period,
        kind: r.kind,
        readingMilli: r.readingMilli,
        readingAt: r.readingAt || null,
        createdAt: r.createdAt,
      })),
      pendingReadingCount: pendingReadings.length,
      rates: [...effectiveRates.values()].map((row) => ({
        ...row,
        estateName: utilityEstateById.get(String(row.estateId))?.name || null,
      })),
      adjustmentCount: adjustments.length,
    };
  },

  /** Capability-gated M-PESA operational report; reuses receipt visibility + summary contract. */
  async mpesa(clientId, estateFilter, query = {}) {
    const period = query.period || dateUtil.currentPeriod();
    const startDate = query.startDate ? new Date(query.startDate) : dateUtil.startOfMonth(period).toDate();
    const endDate = query.endDate ? new Date(query.endDate) : dateUtil.endOfMonth(period).toDate();
    if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
      throw Errors.InvalidRequest('startDate and endDate must be valid dates');
    }
    const summary = await mpesaTransactionService.summary(clientId, estateFilter, {
      startDate: startDate.toISOString(),
      endDate: endDate.toISOString(),
      estateId: query.estateId,
    });
    return {
      period,
      startDate: startDate.toISOString(),
      endDate: endDate.toISOString(),
      operational: {
        providerObserved: summary.providerObserved,
        states: summary.states,
        verification: summary.verification,
        posted: summary.posted,
        pendingReviewCount: (summary.states.QUARANTINED?.count || 0)
          + (summary.states.ATTRIBUTED?.count || 0)
          + (summary.states.UNALLOCATED?.count || 0),
      },
      ...summary,
    };
  },

  /** Capability-gated banking operational report (no credentials or full account numbers). */
  async banking(clientId, estateFilter, query = {}) {
    const period = query.period || dateUtil.currentPeriod();
    const start = query.startDate ? new Date(query.startDate) : dateUtil.startOfMonth(period).toDate();
    const end = query.endDate ? new Date(query.endDate) : dateUtil.endOfMonth(period).toDate();
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end) {
      throw Errors.InvalidRequest('startDate and endDate must be valid dates with startDate on or before endDate');
    }
    const scope = { clientId, ...estateFilterClause(estateFilter) };
    const [transactions, accounts, connections] = await Promise.all([
      BankTransaction.find({ ...scope, transactionDate: { $gte: start, $lte: end } })
        .select('estateId bankAccountId provider eventType amountCents matchStatus processingState transactionDate paymentReference creditCarriedCents')
        .lean(),
      BankAccount.find(scope)
        .select('_id estateId provider accountName currency connectionStatus validationStatus entitlements sync.lastAttemptAt sync.lastSuccessAt sync.status lastSyncedAt')
        .lean(),
      BankConnection.find(scope)
        .select('_id estateId provider displayName status authMeta.lastAuthAt lastSyncAt createdAt')
        .lean(),
    ]);
    const byMatchStatus = {};
    const byProcessingState = {};
    const byEventType = {};
    const byEstateMap = new Map();
    let totalCreditsCents = 0;
    let totalDebitsCents = 0;
    let unmatchedCents = 0;
    for (const t of transactions) {
      byMatchStatus[t.matchStatus] = (byMatchStatus[t.matchStatus] || 0) + 1;
      byProcessingState[t.processingState] = (byProcessingState[t.processingState] || 0) + 1;
      byEventType[t.eventType] = (byEventType[t.eventType] || 0) + 1;
      if (t.eventType === 'CREDIT') totalCreditsCents += t.amountCents || 0;
      else totalDebitsCents += t.amountCents || 0;
      if (t.matchStatus === 'UNMATCHED') unmatchedCents += t.amountCents || 0;
      const ek = String(t.estateId);
      if (!byEstateMap.has(ek)) {
        byEstateMap.set(ek, { estateId: t.estateId, transactionCount: 0, creditsCents: 0, debitsCents: 0, unmatchedCount: 0 });
      }
      const row = byEstateMap.get(ek);
      row.transactionCount += 1;
      if (t.eventType === 'CREDIT') row.creditsCents += t.amountCents || 0;
      else row.debitsCents += t.amountCents || 0;
      if (t.matchStatus === 'UNMATCHED') row.unmatchedCount += 1;
    }
    const bankingEstateIds = [...byEstateMap.keys()];
    const bankingEstates = bankingEstateIds.length
      ? await Estate.find({ clientId, _id: { $in: bankingEstateIds } }).select('name').lean()
      : [];
    const bankingEstateNameById = new Map(bankingEstates.map((e) => [String(e._id), e.name]));
    return {
      period,
      startDate: start.toISOString(),
      endDate: end.toISOString(),
      visibility: estateFilter ? 'ESTATE_SCOPED' : 'CLIENT_WIDE',
      totals: {
        transactionCount: transactions.length,
        totalCreditsCents,
        totalDebitsCents,
        unmatchedCount: byMatchStatus.UNMATCHED || 0,
        unmatchedCents,
        accountCount: accounts.length,
        connectionCount: connections.length,
      },
      byMatchStatus,
      byProcessingState,
      byEventType,
      byEstate: [...byEstateMap.values()].map((row) => ({
        ...row,
        estateName: bankingEstateNameById.get(String(row.estateId)) || null,
      })),
      accounts: accounts.map((a) => ({
        id: a._id,
        estateId: a.estateId,
        provider: a.provider,
        accountName: a.accountName,
        currency: a.currency,
        connectionStatus: a.connectionStatus,
        validationStatus: a.validationStatus,
        entitlements: a.entitlements || {},
        sync: a.sync || null,
        lastSyncedAt: a.lastSyncedAt || null,
      })),
      connections: connections.map((c) => ({
        id: c._id,
        estateId: c.estateId || null,
        provider: c.provider,
        displayName: c.displayName || null,
        status: c.status,
        lastAuthAt: c.authMeta?.lastAuthAt || null,
        lastSyncAt: c.lastSyncAt || null,
      })),
    };
  },

};
