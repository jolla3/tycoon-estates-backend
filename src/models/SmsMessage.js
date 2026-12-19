// src/models/SmsMessage.js
import mongoose from 'mongoose';
const { Schema } = mongoose;

const SmsMessageSchema = new Schema(
  {
    clientId: { type: Schema.Types.ObjectId, ref: 'Client', required: true, index: true },
    estateId: { type: Schema.Types.ObjectId, ref: 'Estate', required: true, index: true },
    tenantId: { type: Schema.Types.ObjectId, ref: 'Tenant' },
    houseId: { type: Schema.Types.ObjectId, ref: 'House' },
    phoneNumber: { type: String, required: true },
    message: { type: String, required: true },
    provider: { type: String, default: 'celcom' },
    type: {
      type: String,
      enum: [
        'rent_reminder',
        'payment_confirmation',
        'arrears_notice',
        'billing_notification',
        'broadcast',
        'general',
        'g5_onboarding_link',
        'tenant_registration',
      ],
      default: 'general',
    },
    // e.g. billing_notification:v3 — persisted so historical records stay unambiguous
    notificationVersion: { type: String, default: null, index: true },
    templateVersion: { type: String, default: null },
    statementId: { type: Schema.Types.ObjectId, ref: 'BillingStatement', default: null },
    statementRevision: { type: Number, default: null },
    segmentCount: { type: Number, default: null },
    // Shared id for all per-recipient jobs created by one broadcast request
    broadcastId: { type: String, default: null, index: true },
    period: { type: String, default: null }, // YYYY-MM when applicable
    priority: { type: Number, default: 0 },
    status: {
      type: String,
      enum: ['queued', 'processing', 'sent', 'failed', 'unknown', 'cancelled'],
      default: 'queued',
      index: true,
    },
    providerMessageId: { type: String, default: null },
    idempotencyKey: { type: String, required: true, unique: true },
    retryCount: { type: Number, default: 0 },
    maxRetries: { type: Number, default: 3 },
    nextRetryAt: Date,
    processingStartedAt: Date,
    sentAt: Date,
    failedAt: Date,
    failureReason: String,
    // G5 protected outbox. STANDARD rows behave exactly as before.
    deliveryMode: { type: String, enum: ['STANDARD', 'G5_PROTECTED'], default: 'STANDARD' },
    // Encrypted { phone, body } envelope (AAD binds it to this row). phoneNumber/message hold a placeholder.
    payloadEnvelope: { type: String, default: null, select: false },
    payloadKeyId: { type: String, default: null },
    dispatchMode: { type: String, enum: ['ENABLED', 'SUPPRESSED'], default: 'ENABLED' },
    dispatchLeaseToken: { type: String, default: null, select: false },
    dispatchLeaseExpiresAt: { type: Date, default: null },
    sendStartedAt: { type: Date, default: null },
    g5LinkId: { type: Schema.Types.ObjectId, default: null },
    g5LinkVersion: { type: Number, default: null },
  },
  { timestamps: true }
);

SmsMessageSchema.index({ estateId: 1, houseId: 1, createdAt: -1 });
SmsMessageSchema.index({ clientId: 1, status: 1 });
SmsMessageSchema.index({ deliveryMode: 1, status: 1, dispatchMode: 1, nextRetryAt: 1 });
SmsMessageSchema.index({ clientId: 1, broadcastId: 1 });
SmsMessageSchema.index({ clientId: 1, tenantId: 1, type: 1, period: 1, notificationVersion: 1 });

export const SmsMessage = mongoose.model('SmsMessage', SmsMessageSchema);

export const NOTIFICATION_VERSIONS = {
  billing_notification: 'billing_notification:v3',
  rent_reminder: 'rent_reminder:v2',
  arrears_notice: 'arrears_notice:v1',
  payment_confirmation: 'payment_confirmation:v1',
  broadcast: 'broadcast:v1',
  tenant_registration: 'tenant_registration:v1',
};
