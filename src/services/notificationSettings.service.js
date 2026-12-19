// Estate-level billing SMS workflow settings + per-tenant preference capture.
import { Estate } from '../models/Estate.js';
import { Tenant } from '../models/Tenant.js';
import { NOTIFICATION_VERSIONS } from '../models/SmsMessage.js';
import { estateFilterClause } from '../utils/estateFilter.js';
import { Errors } from '../utils/errors.js';
import { audit } from './audit.service.js';

const TEMPLATE_CATALOG = [
  { type: 'billing_notification', version: NOTIFICATION_VERSIONS.billing_notification, statementBased: true, automatic: true },
  { type: 'rent_reminder', version: NOTIFICATION_VERSIONS.rent_reminder, statementBased: false, automatic: false },
  { type: 'arrears_notice', version: NOTIFICATION_VERSIONS.arrears_notice, statementBased: false, automatic: false },
  { type: 'payment_confirmation', version: NOTIFICATION_VERSIONS.payment_confirmation, statementBased: false, automatic: false },
  { type: 'broadcast', version: NOTIFICATION_VERSIONS.broadcast, statementBased: false, automatic: false },
];

export const notificationSettingsService = {
  async get(clientId, estateFilter, query = {}) {
    const filter = { clientId, ...estateFilterClause(estateFilter) };
    if (query.estateId) filter._id = query.estateId;
    const estates = await Estate.find(filter)
      .select('name billingSmsMode billingSmsTemplateVersion isActive')
      .sort({ name: 1 }).lean();
    if (query.estateId && !estates.length) throw Errors.EstateNotFound();
    return {
      estates: estates.map((e) => ({
        estateId: e._id,
        name: e.name,
        billingSmsMode: e.billingSmsMode || 'MANUAL',
        billingSmsTemplateVersion: e.billingSmsTemplateVersion || NOTIFICATION_VERSIONS.billing_notification,
        isActive: e.isActive !== false,
      })),
      templates: TEMPLATE_CATALOG,
      automaticModePolicy: 'MANUAL default: scheduled billing statements queue automatically only when an estate is explicitly set to AUTO.',
      deliveryMetricsEndpoint: '/api/v1/sms/metrics',
    };
  },

  async updateEstate(clientId, body = {}, estateFilter, actor, reqMeta = {}) {
    const estateId = String(body.estateId || '').trim();
    if (!estateId) throw Errors.InvalidRequest('estateId is required');
    const mode = String(body.billingSmsMode || '').toUpperCase();
    if (!['MANUAL', 'AUTO'].includes(mode)) {
      throw Errors.InvalidRequest('billingSmsMode must be MANUAL or AUTO');
    }
    const estate = await Estate.findOneAndUpdate(
      { _id: estateId, clientId, ...estateFilterClause(estateFilter) },
      { $set: { billingSmsMode: mode } },
      { new: true }
    ).select('name billingSmsMode billingSmsTemplateVersion estateId').lean();
    if (!estate) throw Errors.EstateNotFound();
    await audit({
      clientId,
      estateId: estate._id,
      userId: actor?._id,
      action: 'NOTIFICATION_SETTINGS_UPDATED',
      resource: 'Estate',
      resourceId: estate._id,
      description: `Billing SMS mode set to ${mode}`,
      metadata: { billingSmsMode: mode },
      ipAddress: reqMeta.ip,
      userAgent: reqMeta.userAgent,
    });
    return {
      estateId: estate._id,
      name: estate.name,
      billingSmsMode: estate.billingSmsMode,
      billingSmsTemplateVersion: estate.billingSmsTemplateVersion || NOTIFICATION_VERSIONS.billing_notification,
    };
  },

  async updateTenantPreference(clientId, tenantId, body = {}, estateFilter, actor, reqMeta = {}) {
    if (typeof body.smsOptOut !== 'boolean') {
      throw Errors.InvalidRequest('smsOptOut must be a boolean');
    }
    const tenant = await Tenant.findOneAndUpdate(
      { _id: tenantId, clientId, ...estateFilterClause(estateFilter) },
      { $set: { smsOptOut: body.smsOptOut, smsOptOutAt: new Date() } },
      { new: true }
    ).select('name phone estateId houseId smsOptOut smsOptOutAt').lean();
    if (!tenant) throw Errors.TenantNotFound();
    await audit({
      clientId,
      estateId: tenant.estateId,
      userId: actor?._id,
      action: 'TENANT_SMS_PREFERENCE_UPDATED',
      resource: 'Tenant',
      resourceId: tenant._id,
      description: `Tenant SMS opt-out set to ${tenant.smsOptOut}`,
      metadata: { smsOptOut: tenant.smsOptOut },
      ipAddress: reqMeta.ip,
      userAgent: reqMeta.userAgent,
    });
    return {
      tenantId: tenant._id,
      name: tenant.name,
      hasPhone: Boolean(tenant.phone),
      smsOptOut: tenant.smsOptOut,
      smsOptOutAt: tenant.smsOptOutAt || null,
    };
  },
};
