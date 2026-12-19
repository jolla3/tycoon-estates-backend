// Immutable billing statement revision header + snapshot.
// Live paid/balance values are derived from RentCharge projections on read;
// this collection preserves what was communicated at issue time.
import mongoose from 'mongoose';

const { Schema } = mongoose;

const StatementLineSchema = new Schema({
  rentChargeId: { type: Schema.Types.ObjectId, ref: 'RentCharge', required: true },
  chargeType: { type: String, enum: ['RENT', 'WATER', 'ELECTRICITY', 'OTHER'], required: true },
  description: { type: String, default: '' },
  billingMethod: { type: String, enum: ['FIXED', 'METERED', 'MANUAL'], default: 'FIXED' },
  amountDueCents: { type: Number, required: true },
  adjustmentCents: { type: Number, default: 0 },
  netDueCents: { type: Number, required: true },
  paidCents: { type: Number, default: 0 },
  balanceCents: { type: Number, default: 0 },
  status: { type: String, default: null },
  dueDate: { type: Date, default: null },
  utilityType: { type: String, enum: ['WATER', 'ELECTRICITY', null], default: null },
  unitLabel: { type: String, default: null },
  readingMilli: { type: Number, default: null },
  previousReadingMilli: { type: Number, default: null },
  consumptionMilli: { type: Number, default: null },
  rateMilliCentsPerUnit: { type: Number, default: null },
  rateEffectiveFromPeriod: { type: String, default: null },
  rateVersion: { type: Number, default: null },
  calculationText: { type: String, default: '' },
}, { _id: false });

const BillingStatementSchema = new Schema(
  {
    clientId: { type: Schema.Types.ObjectId, ref: 'Client', required: true, index: true },
    estateId: { type: Schema.Types.ObjectId, ref: 'Estate', required: true, index: true },
    houseId: { type: Schema.Types.ObjectId, ref: 'House', default: null, index: true },
    tenantId: { type: Schema.Types.ObjectId, ref: 'Tenant', required: true, index: true },
    tenancyId: { type: Schema.Types.ObjectId, ref: 'Tenancy', required: true, index: true },
    period: { type: String, required: true, match: /^\d{4}-(0[1-9]|1[0-2])$/ },
    revision: { type: Number, required: true, min: 1 },
    statementKey: { type: String, default: null },
    dueDate: { type: Date, default: null },
    previousStatementId: { type: Schema.Types.ObjectId, ref: 'BillingStatement', default: null },
    reason: { type: String, default: 'INITIAL', maxlength: 200 },
    lineItems: { type: [StatementLineSchema], default: [] },
    chargeIds: { type: [{ type: Schema.Types.ObjectId, ref: 'RentCharge' }], default: [] },
    adjustmentIds: { type: [{ type: Schema.Types.ObjectId, ref: 'ChargeAdjustment' }], default: [] },
    totals: {
      billedCents: { type: Number, default: 0 },
      adjustmentsCents: { type: Number, default: 0 },
      netDueCents: { type: Number, default: 0 },
      paidCents: { type: Number, default: 0 },
      balanceCents: { type: Number, default: 0 },
    },
    issuedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false }, autoIndex: false }
);

for (const op of ['updateOne', 'updateMany', 'findOneAndUpdate', 'findOneAndReplace',
  'replaceOne', 'deleteOne', 'deleteMany', 'findOneAndDelete']) {
  BillingStatementSchema.pre(op, function immutable() {
    throw new Error('BillingStatement revisions are immutable');
  });
}

BillingStatementSchema.index(
  { clientId: 1, tenancyId: 1, period: 1, revision: 1 },
  { unique: true, name: 'uniq_billing_statement_revision' }
);
BillingStatementSchema.index({ clientId: 1, tenantId: 1, period: -1, revision: -1 });
BillingStatementSchema.index({ clientId: 1, estateId: 1, period: 1 });
BillingStatementSchema.index({ clientId: 1, chargeIds: 1 });
BillingStatementSchema.index({ clientId: 1, adjustmentIds: 1 });

export const BillingStatement = mongoose.model('BillingStatement', BillingStatementSchema);
