// Immutable, auditable adjustment against one RentCharge.
// Identity is client-scoped idempotencyKey; reversal is represented by a new
// POSTED adjustment with an explicit opposite direction, never a mutation.
import mongoose from 'mongoose';

const { Schema } = mongoose;

export const ADJUSTMENT_DIRECTIONS = Object.freeze(['DEBIT', 'CREDIT']);
export const ADJUSTMENT_REASON_CODES = Object.freeze([
  'GOODWILL', 'BILLING_CORRECTION', 'UTILITY_CORRECTION', 'LATE_FEE_WAIVER',
  'LEASE_CONCESSION', 'OTHER',
]);

const ChargeAdjustmentSchema = new Schema(
  {
    clientId: { type: Schema.Types.ObjectId, ref: 'Client', required: true, index: true },
    estateId: { type: Schema.Types.ObjectId, ref: 'Estate', required: true, index: true },
    houseId: { type: Schema.Types.ObjectId, ref: 'House', required: true, index: true },
    tenancyId: { type: Schema.Types.ObjectId, ref: 'Tenancy', required: true, index: true },
    tenantId: { type: Schema.Types.ObjectId, ref: 'Tenant', default: null, index: true },
    rentChargeId: { type: Schema.Types.ObjectId, ref: 'RentCharge', required: true, index: true },
    period: { type: String, required: true, match: /^\d{4}-(0[1-9]|1[0-2])$/ },
    direction: { type: String, enum: ADJUSTMENT_DIRECTIONS, required: true },
    amountCents: { type: Number, required: true },
    appliedChargeCents: { type: Number, default: 0, min: 0 },
    creditCarryCents: { type: Number, default: 0, min: 0 },
    reasonCode: { type: String, enum: ADJUSTMENT_REASON_CODES, required: true },
    note: { type: String, default: '', trim: true, maxlength: 500 },
    idempotencyKey: { type: String, required: true },
    status: { type: String, enum: ['POSTED', 'REVERSED'], default: 'POSTED' },
    ledgerEntryId: { type: Schema.Types.ObjectId, ref: 'Ledger', default: null },
    creditMovementId: { type: Schema.Types.ObjectId, ref: 'TenantCreditMovement', default: null },
    statementId: { type: Schema.Types.ObjectId, ref: 'BillingStatement', default: null },
    statementRevision: { type: Number, default: null },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false }, autoIndex: false }
);

ChargeAdjustmentSchema.path('amountCents').validate(
  (v) => Number.isSafeInteger(v) && v > 0,
  'amountCents must be a positive safe integer'
);

for (const op of ['updateOne', 'updateMany', 'findOneAndUpdate', 'findOneAndReplace',
  'replaceOne', 'deleteOne', 'deleteMany', 'findOneAndDelete']) {
  ChargeAdjustmentSchema.pre(op, function immutable() {
    throw new Error('ChargeAdjustment is immutable');
  });
}

ChargeAdjustmentSchema.index(
  { clientId: 1, idempotencyKey: 1 },
  { unique: true, name: 'uniq_charge_adjustment_client_idempotency' }
);
ChargeAdjustmentSchema.index({ clientId: 1, rentChargeId: 1, createdAt: -1 });
ChargeAdjustmentSchema.index({ clientId: 1, tenancyId: 1, period: 1, createdAt: 1 });

export const ChargeAdjustment = mongoose.model('ChargeAdjustment', ChargeAdjustmentSchema);
