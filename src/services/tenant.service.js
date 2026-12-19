// src/services/tenant.service.js
import { Tenant } from '../models/Tenant.js';
import { House } from '../models/House.js';
import { Estate } from '../models/Estate.js';
import { RentCharge } from '../models/RentCharge.js';
import { SmsMessage } from '../models/SmsMessage.js';
import { AuditLog } from '../models/AuditLog.js';
import { Payment } from '../models/Payment.js';
import { ManualReceipt } from '../models/ManualReceipt.js';
import { Tenancy } from '../models/Tenancy.js';
import { TenantCreditMovement } from '../models/TenantCreditMovement.js';
import { Ledger } from '../models/Ledger.js';
import { BillingStatement } from '../models/BillingStatement.js';
import { ChargeAdjustment } from '../models/ChargeAdjustment.js';
import { UtilityReading } from '../models/UtilityReading.js';
import { PaymentAllocation } from '../models/PaymentAllocation.js';
import { creditBalanceCents } from './tenantCredit.service.js';
import { Errors } from '../utils/errors.js';
import { estateFilterClause } from '../utils/estateFilter.js';
import { dateUtil } from '../utils/date.js';
import { ledgerService } from './ledger.service.js';
import { tenancyService } from './tenancy.service.js';
import { smsService } from './sms.service.js';
import { formatRegistrationPlanText, formatSmsDisplayLabel } from './smsTemplates.js';
import { mpesaSubmissionLinkService } from './mpesa/mpesaSubmissionLink.service.js';
import { protectedSmsHistoryDetails } from './g5ProtectedSms.service.js';
import { resolveRegistrationBillingPlan } from './rent.service.js';
import { logger } from '../config/logger.js';
import { generateBearerToken } from '../utils/g5Token.js';
import mongoose from 'mongoose';
import { supportsMongoTransactions } from '../config/database.js';

/**
 * Four distinct concepts (never interchangeable):
 *  A receivedCents        gross money received (ManualReceipt gross + non-child M-PESA/BANK/legacy
 *                         Payments + M-PESA surplus). Existing-credit applications are NOT received.
 *  B appliedToRentCents   amount allocated to this tenant's rent charges (from receipts AND credit).
 *  C creditCents          available credit = sum of immutable TenantCreditMovement rows.
 *  D outstandingCents     unpaid balance of this tenant's open charges.
 * Never derived by summing Payments for credit; ManualReceipt is never added to its own children.
 */
async function buildAccount(clientId, tenant, charges, tenancyIds) {
  const scope = { clientId, estateId: tenant.estateId, tenantId: tenant._id };
  const [receipts, otherPayments, movements, creditCents] = await Promise.all([
    ManualReceipt.find(scope).sort({ paymentDate: -1, _id: -1 }).lean(),
    Payment.find({
      ...scope, status: 'CONFIRMED',
      $or: [
        { origin: { $in: ['MPESA', 'BANK'] } },
        { origin: 'MANUAL', manualReceiptId: null },
        { origin: 'MANUAL', manualReceiptId: { $exists: false } },
      ],
    }).sort({ paymentDate: -1, _id: -1 }).lean(),
    TenantCreditMovement.find(scope).sort({ createdAt: -1, _id: -1 }).lean(),
    creditBalanceCents(scope),
  ]);

  const houseIds = [...new Set([
    ...receipts.map((r) => r.houseId), ...otherPayments.map((p) => p.houseId),
  ].filter(Boolean).map(String))];
  const houses = await House.find({ _id: { $in: houseIds }, clientId }).select('houseNumber').lean();
  const houseNo = new Map(houses.map((h) => [String(h._id), h.houseNumber]));

  const allocationPaymentIds = [
    ...receipts.flatMap((r) => (r.paymentIds || []).map(String)),
    ...otherPayments.map((p) => String(p._id)),
  ];
  const allocationDocs = allocationPaymentIds.length
    ? await PaymentAllocation.find({
        clientId,
        paymentId: { $in: [...new Set(allocationPaymentIds)] },
      }).sort({ period: -1, chargeType: 1 }).lean()
    : [];
  const allocationsByPayment = new Map();
  for (const a of allocationDocs) {
    const key = String(a.paymentId);
    if (!allocationsByPayment.has(key)) allocationsByPayment.set(key, []);
    allocationsByPayment.get(key).push({
      rentChargeId: String(a.rentChargeId),
      amountCents: a.amountCents,
      chargeType: a.chargeType,
      period: a.period,
      tenancyId: a.tenancyId ? String(a.tenancyId) : null,
    });
  }
  const allocationsForPayments = (ids) => (ids || []).flatMap((id) => allocationsByPayment.get(String(id)) || []);

  const history = [];
  for (const r of receipts) {
    history.push({
      kind: 'manual_receipt',
      id: String(r._id),
      origin: 'MANUAL',
      status: r.status,
      paymentDate: r.paymentDate,
      paymentDateLocal: r.paymentDateLocal,
      reference: r.paymentReference || null,
      tenderMethod: r.tenderMethod,
      houseId: String(r.houseId),
      houseNumber: houseNo.get(String(r.houseId)) ?? null,
      tenancyId: String(r.occupancyTenancyId),
      grossCents: r.amountCents,
      appliedToRentCents: r.receiptAppliedCents || 0,
      appliedFromCreditCents: r.creditAppliedCents || 0,
      newCreditCents: r.newCreditCents || 0,
      allocations: allocationsForPayments(r.paymentIds),
    });
  }
  for (const p of otherPayments) {
    history.push({
      kind: 'payment',
      id: String(p._id),
      origin: p.origin,
      status: p.status,
      paymentDate: p.paymentDate,
      paymentDateLocal: null,
      reference: p.paymentReference || null,
      tenderMethod: p.tenderMethod || null,
      houseId: p.houseId ? String(p.houseId) : null,
      houseNumber: houseNo.get(String(p.houseId)) ?? null,
      tenancyId: p.tenancyId ? String(p.tenancyId) : null,
      grossCents: p.amountCents,
      appliedToRentCents: p.amountCents,
      appliedFromCreditCents: 0,
      newCreditCents: 0,
      allocations: allocationsForPayments([p._id]),
    });
  }
  const mpesaSurplus = movements.filter(
    (m) => m.movementType === 'RECEIPT_SURPLUS' && !m.manualReceiptId
  );
  for (const m of mpesaSurplus) {
    history.push({
      kind: 'mpesa_surplus', id: String(m._id), origin: 'MPESA', status: 'CONFIRMED',
      paymentDate: m.createdAt, paymentDateLocal: null, reference: null, tenderMethod: 'MPESA',
      houseId: null, houseNumber: null, tenancyId: m.tenancyId ? String(m.tenancyId) : null,
      grossCents: m.amountCents, appliedToRentCents: 0, appliedFromCreditCents: 0,
      newCreditCents: m.amountCents, allocations: [],
    });
  }
  history.sort((a, b) => new Date(b.paymentDate) - new Date(a.paymentDate));

  const sum = (arr, f) => arr.reduce((t, x) => t + (f(x) || 0), 0);
  const receivedCents = sum(history, (h) => h.grossCents);
  const own = charges.filter((c) => tenancyIds.some((id) => String(id) === String(c.tenancyId)) || String(c.tenantId) === String(tenant._id));
  const billedCents = sum(own, (c) => (c.amountDueCents || 0) + (c.adjustmentCents || 0));
  const appliedToRentCents = sum(own, (c) => c.amountPaidCents);
  const outstandingCents = sum(own, (c) => Math.max(c.balanceCents || 0, 0));
  const appliedFromCreditCents = -sum(movements.filter((m) => m.movementType === 'CREDIT_APPLIED'), (m) => m.amountCents);

  return {
    paymentHistory: history,
    account: {
      receivedCents,
      billedCents,
      appliedToRentCents,
      appliedFromCreditCents,
      creditCents,
      outstandingCents,
      netCents: creditCents - outstandingCents,
    },
  };
}

export const tenantService = {
  async create(clientId, data, actorUserId = null) {
    if (supportsMongoTransactions() === false) {
      throw Errors.ServiceUnavailable('MongoDB transactions required for tenant create');
    }
    const tenantId = new mongoose.Types.ObjectId();
    const registrationLinkId = new mongoose.Types.ObjectId();
    const registrationMessageId = new mongoose.Types.ObjectId();
    const registrationToken = generateBearerToken();
    // Capture once before the retryable transaction; reuse on callback retries.
    // Do not substitute moveInDate.
    const registrationAt = new Date();
    const session = await mongoose.startSession();
    try {
      let tenant;
      await session.withTransaction(async () => {
        const house = await House.findOne({ _id: data.houseId, clientId }).session(session);
        if (!house || house.isActive === false) throw Errors.HouseNotFound();
        const estate = await Estate.findOne({ _id: house.estateId, clientId }).session(session).lean();
        if (!estate?.name) throw Errors.Conflict('House Estate ownership could not be verified');
        const [created] = await Tenant.create(
          [{ ...data, phone: typeof data.phone === 'string' && data.phone.trim() ? data.phone.trim() : null, _id: tenantId, clientId, estateId: house.estateId, status: 'active' }],
          { session }
        );
        tenant = created;
        const tenancy = await tenancyService.open({
          clientId, estateId: house.estateId, houseId: house._id,
          tenantId: tenant._id, startAt: data.moveInDate || new Date(), actorUserId,
        }, { session });

        // Registration SMS describes the House configured billing plan at registrationAt.
        // Never generate RentCharges or claim Paid/Outstanding/invoice status.
        let billText;
        try {
          const snapshot = await resolveRegistrationBillingPlan(house, registrationAt, { session });
          billText = formatRegistrationPlanText(snapshot, estate.currency || 'KES');
        } catch (err) {
          logger.warn(
            { tenantId: String(tenant._id), estateId: String(house.estateId), code: err.code || 'BILLING_SNAPSHOT_INVALID' },
            'Registration billing snapshot omitted because plan resolution failed'
          );
          billText = 'The configured billing plan could not be verified at registration.';
        }
        const registrationText = `Registration confirmed for ${formatSmsDisplayLabel(tenant.name)}, House ${house.houseNumber}. ${billText}`;
        const provision = await mpesaSubmissionLinkService.provisionForRegistration({
          clientId, estateId: house.estateId, tenant, house, estate,
          registrationText, session, linkId: registrationLinkId,
          messageId: registrationMessageId, token: registrationToken, actorUserId,
        });

        if (!provision.eligible) {
          logger.info(
            { tenantId: String(tenant._id), estateId: String(house.estateId), reason: provision.reason || 'unknown' },
            'M-PESA registration link not provisioned; using ordinary registration SMS'
          );
          if (tenant.phone) {
            const ordinaryRegistrationText = `${registrationText}\n\nFor verified bank payment instructions, contact the estate office.`;
            await smsService.queueSms({
              clientId, estateId: house.estateId, tenantId: tenant._id, houseId: house._id,
              to: tenant.phone, message: ordinaryRegistrationText,
              type: 'tenant_registration', priority: 8, period: dateUtil.periodOf(registrationAt),
              notificationVersion: 'tenant_registration:v1',
              idempotencyKey: `registration:${String(tenant._id)}:v1`,
              session,
            });
          } else {
            await AuditLog.create([{
              clientId, estateId: house.estateId, userId: actorUserId || undefined,
              action: 'TENANT_REGISTRATION_SMS_BLOCKED',
              resource: 'Tenant', resourceId: String(tenant._id),
              description: 'Registration SMS could not be queued because the tenant phone number is missing',
              metadata: { reason: 'tenant_phone_missing' },
            }], { session });
            logger.warn({ tenantId: String(tenant._id), estateId: String(house.estateId), reason: 'tenant_phone_missing' }, 'Tenant registration SMS was not queued because the tenant has no phone number');
          }
        }
      });
      return tenant;
    } finally {
      await session.endSession();
    }
  },

  list: (clientId, estateFilter) =>
    Tenant.find({ clientId, ...estateFilterClause(estateFilter) }).sort({ createdAt: -1 }),

  async get(clientId, tenantId, estateFilter = null) {
    const tenant = await Tenant.findOne({
      _id: tenantId,
      clientId,
      ...estateFilterClause(estateFilter),
    }).lean();
    if (!tenant) throw Errors.TenantNotFound();

    const ownTenancies = await Tenancy.find({
      clientId,
      tenantId: tenant._id,
      estateId: tenant.estateId,
      status: { $in: ['ACTIVE', 'CLOSED'] },
    }).sort({ startAt: -1 }).lean();
    const tenancyIds = ownTenancies.map((tenancy) => tenancy._id);
    const tenancyHouseIds = [...new Set(ownTenancies.map((t) => String(t.houseId)))];

    const [house, estate, tenancyHouses, charges, sms, activity, payments, statements, adjustments, utilityReadings] = await Promise.all([
      House.findOne({ _id: tenant.houseId, clientId }).lean(),
      Estate.findOne({ _id: tenant.estateId, clientId }).lean(),
      tenancyHouseIds.length
        ? House.find({ _id: { $in: tenancyHouseIds }, clientId }).select('_id houseNumber status houseTypeId isActive').lean()
        : [],
      RentCharge.find({
        clientId,
        estateId: tenant.estateId,
        $or: [
          { tenantId: tenant._id },
          { tenancyId: { $in: tenancyIds } },
        ],
      })
        .sort({ period: -1 })
        .lean(),
      SmsMessage.find({ clientId, tenantId: tenant._id }).select('+payloadEnvelope').sort({ createdAt: -1 }).limit(20).lean(),
      AuditLog.find({
        clientId,
        estateId: tenant.estateId,
        $or: [
          { resource: 'Tenant', resourceId: tenant._id },
          { 'metadata.tenantId': tenant._id },
          { 'metadata.tenantId': String(tenant._id) },
          { 'metadata.tenancyId': { $in: tenancyIds } },
          { 'metadata.tenancyId': { $in: tenancyIds.map(String) } },
        ],
      })
        .sort({ createdAt: -1 })
        .limit(40)
        .lean(),
      Payment.find({ clientId, tenantId: tenant._id, status: 'CONFIRMED' })
        .sort({ paymentDate: -1 })
        .limit(50)
        .lean(),
      BillingStatement.find({ clientId, tenancyId: { $in: tenancyIds } })
        .sort({ period: -1, revision: -1 }).limit(24).lean(),
      ChargeAdjustment.find({ clientId, tenancyId: { $in: tenancyIds } })
        .sort({ createdAt: -1 }).limit(40).lean(),
      UtilityReading.find({ clientId, estateId: tenant.estateId, tenancyId: { $in: tenancyIds } })
        .sort({ period: -1, createdAt: -1 }).limit(60).lean(),
    ]);
    const houseNoMap = new Map(tenancyHouses.map((h) => [String(h._id), h]));
    const tenancyHouseById = new Map(ownTenancies.map((t) => [String(t._id), t.houseId]));

    let billedCents = 0;
    let paidFromChargesCents = 0;
    const byPeriod = new Map();

    for (const c of charges) {
      const netDueCents = (c.amountDueCents || 0) + (c.adjustmentCents || 0);
      billedCents += netDueCents;
      paidFromChargesCents += c.amountPaidCents || 0;
      const key = c.period || 'unknown';
      const row = byPeriod.get(key) || {
        period: key,
        billedCents: 0,
        adjustmentsCents: 0,
        paidCents: 0,
        outstandingCents: 0,
      };
      row.billedCents += netDueCents;
      row.adjustmentsCents += c.adjustmentCents || 0;
      row.paidCents += c.amountPaidCents || 0;
      row.outstandingCents += Math.max(c.balanceCents || 0, 0);
      byPeriod.set(key, row);
    }

    const monthly = [...byPeriod.values()].sort((a, b) => (a.period < b.period ? 1 : -1));

    const tenancyBalances = await Promise.all(
      ownTenancies.map(async (tenancy) => {
        const [balance, hasRentLedger] = await Promise.all([
          ledgerService.balanceForTenancy(clientId, tenancy._id),
          Ledger.exists({
            clientId,
            estateId: tenant.estateId,
            tenancyId: tenancy._id,
            accountCategory: 'RENT',
          }),
        ]);
        return hasRentLedger ? balance : null;
      })
    );
    const availableTenancyBalances = tenancyBalances.filter(
      (balance) => balance && Number.isSafeInteger(balance.knownArrearsCents)
    );
    const knownArrearsCents = availableTenancyBalances.length
      ? availableTenancyBalances.reduce((total, balance) => total + balance.knownArrearsCents, 0)
      : null;
    const ledgerCoverage = availableTenancyBalances[0] || null;
    const paidCents = paidFromChargesCents;
    const account = await buildAccount(clientId, tenant, charges, tenancyIds);

    const tenancyRows = ownTenancies.map((t) => {
      const h = houseNoMap.get(String(t.houseId));
      return {
        _id: t._id,
        houseId: t.houseId,
        houseNumber: h?.houseNumber || null,
        houseStatus: h?.status || null,
        houseActive: h?.isActive !== false,
        status: t.status,
        startAt: t.startAt,
        endAt: t.endAt || null,
        closeReason: t.closeReason || null,
        isCurrent: t.status === 'ACTIVE',
      };
    });
    const currentTenancy = tenancyRows.find((t) => t.isCurrent) || null;
    // Only WATER and ELECTRICITY charge types are utility charges. OTHER
    // (e.g. litter) is kept separate and never presented as a utility.
    const mapChargeRow = (c) => ({
      _id: c._id,
      period: c.period,
      chargeType: c.chargeType,
      utilityType: c.utilityType || null,
      description: c.description || '',
      billingMethod: c.billingMethod || 'FIXED',
      unitLabel: c.unitLabel || null,
      amountDueCents: c.amountDueCents,
      adjustmentCents: c.adjustmentCents || 0,
      netDueCents: (c.amountDueCents || 0) + (c.adjustmentCents || 0),
      amountPaidCents: c.amountPaidCents || 0,
      balanceCents: c.balanceCents,
      status: c.status,
      readingMilli: c.readingMilli ?? null,
      previousReadingMilli: c.previousReadingMilli ?? null,
      consumptionMilli: c.consumptionMilli ?? null,
    });
    const utilityChargeRows = charges
      .filter((c) => c.chargeType === 'WATER' || c.chargeType === 'ELECTRICITY')
      .map(mapChargeRow);
    const otherChargeRows = charges
      .filter((c) => c.chargeType === 'OTHER')
      .map(mapChargeRow);
    const utilityReadingRows = utilityReadings.map((r) => {
      const houseId = tenancyHouseById.get(String(r.tenancyId));
      const h = houseId ? houseNoMap.get(String(houseId)) : null;
      return {
        _id: r._id,
        houseId: r.houseId,
        houseNumber: h?.houseNumber || null,
        tenancyId: r.tenancyId,
        utilityType: r.utilityType,
        period: r.period,
        kind: r.kind,
        status: r.status,
        readingMilli: r.readingMilli,
        previousReadingMilli: r.previousReadingMilli ?? null,
        consumptionMilli: r.consumptionMilli ?? null,
        readingAt: r.readingAt || null,
        approvedAt: r.approvedAt || null,
        note: r.note || '',
        reason: r.reason || '',
        createdAt: r.createdAt,
      };
    });
    const utilityTypeSummary = (type) => {
      const rows = utilityChargeRows.filter((c) => c.chargeType === type);
      const typeReadings = utilityReadingRows.filter((r) => r.utilityType === type);
      return {
        utilityType: type,
        billedCents: rows.reduce((sum, c) => sum + c.netDueCents, 0),
        paidCents: rows.reduce((sum, c) => sum + c.amountPaidCents, 0),
        outstandingCents: rows.reduce((sum, c) => sum + Math.max(c.balanceCents || 0, 0), 0),
        chargeCount: rows.length,
        approvedReadings: typeReadings.filter((r) => r.status === 'APPROVED').length,
        pendingReadings: typeReadings.filter((r) => r.status === 'RECORDED').length,
        rejectedReadings: typeReadings.filter((r) => r.status === 'REJECTED').length,
        readingCount: typeReadings.length,
      };
    };
    const activityRows = activity.map((a) => ({
      _id: a._id,
      action: a.action,
      resource: a.resource || null,
      resourceId: a.resourceId ? String(a.resourceId) : null,
      description: a.description || null,
      createdAt: a.createdAt,
    }));

    return {
      ...tenant,
      house: house
        ? {
            _id: house._id,
            houseNumber: house.houseNumber,
            status: house.status,
            houseTypeId: house.houseTypeId,
            isActive: house.isActive !== false,
          }
        : null,
      estate: estate ? { _id: estate._id, name: estate.name, address: estate.address, currency: estate.currency } : null,
      tenancies: tenancyRows,
      currentTenancy,
      previousTenancies: tenancyRows.filter((t) => t.status !== 'ACTIVE'),
      statements: statements.map((st) => ({
        _id: st._id,
        tenancyId: st.tenancyId,
        houseId: st.houseId,
        period: st.period,
        revision: st.revision,
        reason: st.reason || 'INITIAL',
        dueDate: st.dueDate || null,
        totals: st.totals || null,
        lineCount: Array.isArray(st.lineItems) ? st.lineItems.length : 0,
        createdAt: st.createdAt,
      })),
      adjustments: adjustments.map((a) => ({
        _id: a._id,
        rentChargeId: a.rentChargeId,
        tenancyId: a.tenancyId,
        period: a.period,
        direction: a.direction,
        amountCents: a.amountCents,
        appliedChargeCents: a.appliedChargeCents || 0,
        creditCarryCents: a.creditCarryCents || 0,
        reasonCode: a.reasonCode,
        note: a.note || '',
        status: a.status,
        createdAt: a.createdAt,
      })),
      utilityReadings: utilityReadingRows,
      utilityCharges: utilityChargeRows,
      otherCharges: otherChargeRows,
      utilitySummary: {
        // Totals below cover every period; `currentPeriod` carries the current period slice.
        scope: 'all_periods',
        period: dateUtil.currentPeriod(),
        approvedReadingCount: utilityReadingRows.filter((r) => r.status === 'APPROVED').length,
        pendingReadingCount: utilityReadingRows.filter((r) => r.status === 'RECORDED').length,
        rejectedReadingCount: utilityReadingRows.filter((r) => r.status === 'REJECTED').length,
        readingCount: utilityReadingRows.length,
        billedCents: utilityChargeRows.reduce((sum, c) => sum + c.netDueCents, 0),
        paidCents: utilityChargeRows.reduce((sum, c) => sum + c.amountPaidCents, 0),
        outstandingCents: utilityChargeRows.reduce((sum, c) => sum + Math.max(c.balanceCents || 0, 0), 0),
        chargeCount: utilityChargeRows.length,
        currentPeriod: (() => {
          const period = dateUtil.currentPeriod();
          const rows = utilityChargeRows.filter((c) => c.period === period);
          return {
            scope: 'current_period',
            period,
            billedCents: rows.reduce((sum, c) => sum + c.netDueCents, 0),
            paidCents: rows.reduce((sum, c) => sum + c.amountPaidCents, 0),
            outstandingCents: rows.reduce((sum, c) => sum + Math.max(c.balanceCents || 0, 0), 0),
            chargeCount: rows.length,
          };
        })(),
        byType: {
          WATER: utilityTypeSummary('WATER'),
          ELECTRICITY: utilityTypeSummary('ELECTRICITY'),
        },
        other: {
          chargeType: 'OTHER',
          billedCents: otherChargeRows.reduce((sum, c) => sum + c.netDueCents, 0),
          paidCents: otherChargeRows.reduce((sum, c) => sum + c.amountPaidCents, 0),
          outstandingCents: otherChargeRows.reduce((sum, c) => sum + Math.max(c.balanceCents || 0, 0), 0),
          chargeCount: otherChargeRows.length,
        },
      },
      smsPreference: {
        smsOptOut: Boolean(tenant.smsOptOut),
        smsOptOutAt: tenant.smsOptOutAt || null,
        hasPhone: Boolean(tenant.phone),
      },
      financials: {
        billedCents,
        adjustmentsCents: charges.reduce((sum, c) => sum + (c.adjustmentCents || 0), 0),
        paidCents,
        outstandingCents: account.account.outstandingCents,
        knownArrearsCents,
        historicalCoverage: ledgerCoverage?.historicalCoverage ?? 'UNVERIFIED',
        verifiedFullObligation: ownTenancies.length > 0
          && availableTenancyBalances.length === ownTenancies.length
          && availableTenancyBalances.every((balance) => balance.verifiedFullObligation === true),
        balanceSource: availableTenancyBalances.length ? 'ledger_tenancy_sum' : 'unavailable',
        overdueCents: charges
          .filter((c) => Math.max(c.balanceCents || 0, 0) > 0 && c.dueDate && new Date(c.dueDate) < new Date())
          .reduce((s, c) => s + Math.max(c.balanceCents || 0, 0), 0),
        oldestUnpaidPeriod: (() => {
          const open = charges
            .filter((c) => Math.max(c.balanceCents || 0, 0) > 0)
            .map((c) => c.period)
            .sort();
          return open[0] || null;
        })(),
        currentPeriod: dateUtil.currentPeriod(),
      },
      account: account.account,
      paymentHistory: account.paymentHistory,
      payments: payments.map((p) => ({
        _id: p._id,
        amountCents: p.amountCents,
        paymentDate: p.paymentDate,
        paymentReference: p.paymentReference,
        period: p.period,
        houseId: p.houseId,
        status: p.status,
      })),
      monthly,
      billingHistory: charges.slice(0, 50).map((c) => ({
        _id: c._id,
        period: c.period,
        chargeType: c.chargeType,
        description: c.description || '',
        billingMethod: c.billingMethod || 'FIXED',
        utilityType: c.utilityType || null,
        unitLabel: c.unitLabel || null,
        amountDueCents: c.amountDueCents,
        adjustmentCents: c.adjustmentCents || 0,
        netDueCents: (c.amountDueCents || 0) + (c.adjustmentCents || 0),
        amountPaidCents: c.amountPaidCents,
        balanceCents: c.balanceCents,
        status: c.status,
        dueDate: c.dueDate || null,
        readingMilli: c.readingMilli ?? null,
        previousReadingMilli: c.previousReadingMilli ?? null,
        consumptionMilli: c.consumptionMilli ?? null,
        rateMilliCentsPerUnit: c.rateMilliCentsPerUnit ?? null,
        rateEffectiveFromPeriod: c.rateEffectiveFromPeriod ?? null,
        rateVersion: c.rateVersion ?? null,
      })),
      smsHistory: sms.map((m) => {
        const protectedDetails = m.deliveryMode === 'G5_PROTECTED'
          ? protectedSmsHistoryDetails(m)
          : null;
        return {
          _id: m._id,
          phoneNumber: protectedDetails?.phoneNumber ?? m.phoneNumber,
          message: protectedDetails?.message ?? m.message,
          status: m.status,
          failureReason: m.failureReason || null,
          type: m.type,
          notificationVersion: m.notificationVersion || null,
          templateVersion: m.templateVersion || null,
          statementId: m.statementId || null,
          statementRevision: m.statementRevision ?? null,
          segmentCount: m.segmentCount ?? null,
          deliveryMode: m.deliveryMode || 'STANDARD',
          dispatchMode: m.dispatchMode || 'ENABLED',
          createdAt: m.createdAt,
          sentAt: m.sentAt,
        };
      }),
      activity: activityRows,
    };
  },

  async update(clientId, tenantId, updates, estateFilter = null, actorUserId = null) {
    const tenant = await Tenant.findOneAndUpdate(
      { _id: tenantId, clientId, ...estateFilterClause(estateFilter) },
      updates,
      { new: true }
    );
    if (!tenant) throw Errors.TenantNotFound();

    if (updates.status === 'moved_out') {
      const active = await tenancyService.getActiveForHouse(clientId, tenant.houseId);
      if (active && String(active.tenantId) === String(tenant._id)) {
        await tenancyService.close(clientId, active._id, { reason: 'MOVE_OUT', actorUserId });
      } else {
        await House.updateOne(
          { _id: tenant.houseId, clientId, ...estateFilterClause(estateFilter) },
          { tenantId: null, status: 'vacant' }
        );
      }
    }
    return tenant;
  },

  async moveToHouse(clientId, tenantId, newHouseId, estateFilter = null, actorUserId = null) {
    await tenancyService.moveToHouse(clientId, tenantId, newHouseId, estateFilter, actorUserId);
    const tenant = await Tenant.findOne({ _id: tenantId, clientId });
    if (!tenant) throw Errors.TenantNotFound();
    return tenant;
  },
};
