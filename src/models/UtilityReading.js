// Meter reading captured against a house + utility + tenancy + billing cycle.
// There is deliberately no physical meter registry or shared-meter model.
import mongoose from 'mongoose';

const { Schema } = mongoose;

export const UTILITY_TYPES = Object.freeze(['WATER', 'ELECTRICITY']);
export const READING_KINDS = Object.freeze(['REGULAR', 'CLOSING', 'OPENING', 'RESET', 'CORRECTION']);
export const READING_STATUSES = Object.freeze(['RECORDED', 'APPROVED', 'REJECTED', 'SUPERSEDED']);
export const BASELINE_REASONS = Object.freeze(['INITIAL', 'METER_REPLACED', 'MOVE_IN', 'CORRECTION']);

const UtilityReadingSchema = new Schema(
  {
    clientId: { type: Schema.Types.ObjectId, ref: 'Client', required: true, index: true },
    estateId: { type: Schema.Types.ObjectId, ref: 'Estate', required: true, index: true },
    houseId: { type: Schema.Types.ObjectId, ref: 'House', required: true, index: true },
    utilityType: { type: String, enum: UTILITY_TYPES, required: true },
    tenancyId: { type: Schema.Types.ObjectId, ref: 'Tenancy', required: true, index: true },
    period: { type: String, required: true, match: /^\d{4}-(0[1-9]|1[0-2])$/ },
    kind: { type: String, enum: READING_KINDS, default: 'REGULAR' },
    status: { type: String, enum: READING_STATUSES, default: 'RECORDED', index: true },
    readingMilli: { type: Number, required: true, min: 0 },
    previousReadingMilli: { type: Number, default: null, min: 0 },
    consumptionMilli: { type: Number, default: null, min: 0 },
    baselineReason: { type: String, enum: [...BASELINE_REASONS, null], default: null },
    readingAt: { type: Date, default: null },
    note: { type: String, default: '', trim: true, maxlength: 500 },
    reason: { type: String, default: '', trim: true, maxlength: 500 },
    supersedesId: { type: Schema.Types.ObjectId, ref: 'UtilityReading', default: null },
    supersededById: { type: Schema.Types.ObjectId, ref: 'UtilityReading', default: null },
    idempotencyKey: { type: String, default: null },
    recordedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    approvedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    approvedAt: { type: Date, default: null },
    rejectedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    rejectedAt: { type: Date, default: null },
  },
  { timestamps: true, autoIndex: false }
);

UtilityReadingSchema.path('readingMilli').validate(Number.isSafeInteger, 'readingMilli must be a safe integer');
UtilityReadingSchema.path('previousReadingMilli').validate(
  (v) => v == null || Number.isSafeInteger(v), 'previousReadingMilli must be a safe integer'
);

UtilityReadingSchema.index(
  { clientId: 1, houseId: 1, utilityType: 1, tenancyId: 1, period: 1, kind: 1, status: 1 },
  { name: 'idx_utility_reading_scope' }
);
UtilityReadingSchema.index({ clientId: 1, estateId: 1, period: 1, utilityType: 1 });
UtilityReadingSchema.index({ clientId: 1, tenancyId: 1, period: -1, utilityType: 1 });
UtilityReadingSchema.index(
  { clientId: 1, idempotencyKey: 1 },
  {
    unique: true,
    name: 'uniq_utility_reading_idempotency',
    partialFilterExpression: { idempotencyKey: { $type: 'string' } },
  }
);
// Approved billable reading uniqueness for a boundary kind is migration-controlled.
UtilityReadingSchema.index(
  { clientId: 1, houseId: 1, utilityType: 1, tenancyId: 1, period: 1, kind: 1 },
  {
    unique: true,
    name: 'uniq_approved_billable_utility_reading',
    partialFilterExpression: { status: 'APPROVED', kind: { $in: ['REGULAR', 'CLOSING'] } },
  }
);

export const UtilityReading = mongoose.model('UtilityReading', UtilityReadingSchema);

export const UTILITY_READING_INDEXES = Object.freeze({
  APPROVED_BILLABLE: 'uniq_approved_billable_utility_reading',
  IDEMPOTENCY: 'uniq_utility_reading_idempotency',
});
