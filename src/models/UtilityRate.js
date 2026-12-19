// Append-only effective-dated utility rate versions.
// rateMilliCentsPerUnit = currency major units * 100 * 1000 (milli-cents per unit).
import mongoose from 'mongoose';

const { Schema } = mongoose;

const UtilityRateSchema = new Schema(
  {
    clientId: { type: Schema.Types.ObjectId, ref: 'Client', required: true, index: true },
    estateId: { type: Schema.Types.ObjectId, ref: 'Estate', required: true, index: true },
    utilityType: { type: String, enum: ['WATER', 'ELECTRICITY'], required: true },
    rateMilliCentsPerUnit: { type: Number, required: true, min: 1 },
    effectiveFromPeriod: { type: String, required: true, match: /^\d{4}-(0[1-9]|1[0-2])$/ },
    version: { type: Number, required: true, min: 1 },
    authorId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    note: { type: String, default: '', trim: true, maxlength: 500 },
  },
  { timestamps: { createdAt: true, updatedAt: false }, autoIndex: false }
);

UtilityRateSchema.path('rateMilliCentsPerUnit').validate(Number.isSafeInteger, 'Rate must be a safe integer');

for (const op of ['updateOne', 'updateMany', 'findOneAndUpdate', 'findOneAndReplace',
  'replaceOne', 'deleteOne', 'deleteMany', 'findOneAndDelete']) {
  UtilityRateSchema.pre(op, function immutable() {
    throw new Error('UtilityRate versions are append-only');
  });
}

UtilityRateSchema.index(
  { clientId: 1, estateId: 1, utilityType: 1, effectiveFromPeriod: 1, version: 1 },
  { unique: true, name: 'uniq_utility_rate_effective_version' }
);
UtilityRateSchema.index({ clientId: 1, estateId: 1, utilityType: 1, effectiveFromPeriod: -1, version: -1 });

export const UtilityRate = mongoose.model('UtilityRate', UtilityRateSchema);
