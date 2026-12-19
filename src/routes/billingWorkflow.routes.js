// V2 billing workflow routes: readings, rates, metered/manual utilities,
// adjustments, statements and notification settings.
import { Router } from 'express';
import { z } from 'zod';
import { billingWorkflowController } from '../controllers/billingWorkflow.controller.js';
import { authenticate } from '../middlewares/authenticate.js';
import { authorize } from '../middlewares/authorize.js';
import { clientContext } from '../middlewares/clientContext.js';
import { validate } from '../middlewares/validate.js';

const router = Router();
const ownerAdmin = authorize('CLIENT_OWNER', 'CLIENT_ADMIN');
const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id');
const period = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Period must use YYYY-MM');
const utilityType = z.enum(['WATER', 'ELECTRICITY']);

const readingSchema = z.object({
  utilityType,
  period,
  tenancyId: objectId.optional(),
  reading: z.union([z.string().min(1), z.number()]).optional(),
  readingMilli: z.number().int().min(0).optional(),
  previousReading: z.union([z.string().min(1), z.number()]).optional(),
  previousReadingMilli: z.number().int().min(0).optional(),
  kind: z.enum(['REGULAR', 'CLOSING', 'OPENING', 'RESET']).optional(),
  baselineReason: z.enum(['INITIAL', 'METER_REPLACED', 'MOVE_IN', 'CORRECTION']).optional(),
  readingAt: z.string().optional(),
  note: z.string().max(500).optional(),
  idempotencyKey: z.string().min(1).max(200).optional(),
}).strict();

const rejectSchema = z.object({ reason: z.string().max(500).optional() }).strict();
const correctSchema = z.object({
  reading: z.union([z.string().min(1), z.number()]).optional(),
  readingMilli: z.number().int().min(0).optional(),
  previousReading: z.union([z.string().min(1), z.number()]).optional(),
  previousReadingMilli: z.number().int().min(0).optional(),
  readingAt: z.string().optional(),
  note: z.string().max(500).optional(),
  reason: z.string().max(500).optional(),
  idempotencyKey: z.string().min(1).max(200).optional(),
}).strict();

const rateSchema = z.object({
  estateId: objectId.optional(),
  utilityType: utilityType.optional(),
  rate: z.union([z.string().min(1), z.number()]).optional(),
  rateMilliCentsPerUnit: z.number().int().positive().optional(),
  effectiveFromPeriod: period.optional(),
  period: period.optional(),
  note: z.string().max(500).optional(),
}).strict();

const utilityFinalizeSchema = z.object({
  estateId: objectId,
  period: period.optional(),
}).strict();

const manualUtilitySchema = z.object({
  utilityType,
  period: period.optional(),
  tenancyId: objectId.optional(),
  amountCents: z.number().int().positive(),
  description: z.string().max(120).optional(),
  note: z.string().max(500).optional(),
  dueDate: z.string().optional(),
  idempotencyKey: z.string().min(1).max(200),
}).strict();

const adjustmentSchema = z.object({
  direction: z.enum(['DEBIT', 'CREDIT', 'debit', 'credit']),
  amountCents: z.number().int().positive(),
  reasonCode: z.enum([
    'GOODWILL', 'BILLING_CORRECTION', 'UTILITY_CORRECTION', 'LATE_FEE_WAIVER',
    'LEASE_CONCESSION', 'OTHER',
  ]),
  note: z.string().max(500).optional(),
  idempotencyKey: z.string().min(1).max(200),
}).strict();

const notificationSettingsSchema = z.object({
  estateId: objectId,
  billingSmsMode: z.enum(['MANUAL', 'AUTO']),
}).strict();

const tenantSmsSchema = z.object({ smsOptOut: z.boolean() }).strict();

// Readings
router.get('/houses/:houseId/readings', authenticate, clientContext,
  validate(z.object({ estateId: objectId.optional(), period: period.optional(), utilityType: utilityType.optional() }).strict(), 'query'),
  billingWorkflowController.listHouseReadings);
router.post('/houses/:houseId/readings', authenticate, clientContext, ownerAdmin,
  validate(readingSchema), billingWorkflowController.captureReading);
router.get('/readings', authenticate, clientContext, billingWorkflowController.listReadings);
router.post('/readings/:id/approve', authenticate, clientContext, ownerAdmin,
  validate(z.object({}).strict()), billingWorkflowController.approveReading);
router.post('/readings/:id/reject', authenticate, clientContext, ownerAdmin,
  validate(rejectSchema), billingWorkflowController.rejectReading);
router.post('/readings/:id/correct', authenticate, clientContext, ownerAdmin,
  validate(correctSchema), billingWorkflowController.correctReading);

// Effective-dated rates
router.get('/utility-rates', authenticate, clientContext, billingWorkflowController.listRates);
router.post('/utility-rates', authenticate, clientContext, ownerAdmin,
  validate(rateSchema), billingWorkflowController.createRate);
router.put('/utility-rates/:id', authenticate, clientContext, ownerAdmin,
  validate(rateSchema), billingWorkflowController.updateRate);

// Metered utility preview/finalize and manual utility charges
router.post('/billing/utilities/preview', authenticate, clientContext,
  validate(utilityFinalizeSchema), billingWorkflowController.previewUtilities);
router.post('/billing/utilities/finalize', authenticate, clientContext, ownerAdmin,
  validate(utilityFinalizeSchema), billingWorkflowController.finalizeUtilities);
router.post('/houses/:houseId/manual-utility-charges', authenticate, clientContext, ownerAdmin,
  validate(manualUtilitySchema), billingWorkflowController.createManualUtilityCharge);

// Charge adjustments and statements
router.get('/charges/:id/adjustments', authenticate, clientContext, billingWorkflowController.listAdjustments);
router.post('/charges/:id/adjustments', authenticate, clientContext, ownerAdmin,
  validate(adjustmentSchema), billingWorkflowController.createAdjustment);
router.get('/tenants/:id/statements', authenticate, clientContext, billingWorkflowController.listTenantStatements);
router.get('/statements/:id', authenticate, clientContext, billingWorkflowController.getStatement);

// Notification settings/preferences and delivery metrics
router.get('/notification-settings', authenticate, clientContext, billingWorkflowController.getNotificationSettings);
router.put('/notification-settings', authenticate, clientContext, ownerAdmin,
  validate(notificationSettingsSchema), billingWorkflowController.updateNotificationSettings);
router.patch('/tenants/:id/sms-preference', authenticate, clientContext, ownerAdmin,
  validate(tenantSmsSchema), billingWorkflowController.updateTenantSmsPreference);
router.get('/sms/metrics', authenticate, clientContext, billingWorkflowController.smsMetrics);

export default router;
