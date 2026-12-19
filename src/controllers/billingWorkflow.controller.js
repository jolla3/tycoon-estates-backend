import { utilityReadingService } from '../services/utilityReading.service.js';
import { utilityRateService } from '../services/utilityRate.service.js';
import { utilityBillingService } from '../services/utilityBilling.service.js';
import { chargeAdjustmentService } from '../services/chargeAdjustment.service.js';
import { billingStatementService } from '../services/billingStatement.service.js';
import { notificationSettingsService } from '../services/notificationSettings.service.js';
import { smsService } from '../services/sms.service.js';
import { apiResponse } from '../utils/apiResponse.js';

function meta(req) {
  return { ip: req.ip, userAgent: req.headers['user-agent'] };
}

export const billingWorkflowController = {
  async listReadings(req, res, next) {
    try {
      apiResponse.success(res, await utilityReadingService.list(
        req.clientId, req.estateFilter, req.query
      ));
    } catch (err) { next(err); }
  },
  async listHouseReadings(req, res, next) {
    try {
      apiResponse.success(res, await utilityReadingService.listForHouse(
        req.clientId, req.params.houseId, req.estateFilter, req.query
      ));
    } catch (err) { next(err); }
  },
  async captureReading(req, res, next) {
    try {
      const result = await utilityReadingService.capture(
        req.clientId, req.params.houseId, req.body, req.estateFilter, req.currentUser
      );
      apiResponse.success(res, result, result.reused ? 'Reading already recorded' : 'Reading recorded', result.reused ? 200 : 201);
    } catch (err) { next(err); }
  },
  async approveReading(req, res, next) {
    try {
      const reading = await utilityReadingService.approve(
        req.clientId, req.params.id, req.estateFilter, req.currentUser
      );
      apiResponse.success(res, reading, 'Reading approved');
    } catch (err) { next(err); }
  },
  async rejectReading(req, res, next) {
    try {
      const reading = await utilityReadingService.reject(
        req.clientId, req.params.id, req.body, req.estateFilter, req.currentUser
      );
      apiResponse.success(res, reading, 'Reading rejected');
    } catch (err) { next(err); }
  },
  async correctReading(req, res, next) {
    try {
      const reading = await utilityReadingService.correct(
        req.clientId, req.params.id, req.body, req.estateFilter, req.currentUser
      );
      apiResponse.success(res, reading, 'Correction recorded for approval', 201);
    } catch (err) { next(err); }
  },
  async listRates(req, res, next) {
    try {
      apiResponse.success(res, await utilityRateService.list(
        req.clientId, req.estateFilter, req.query
      ));
    } catch (err) { next(err); }
  },
  async createRate(req, res, next) {
    try {
      const rate = await utilityRateService.create(
        req.clientId, req.body, req.estateFilter, req.currentUser
      );
      apiResponse.success(res, rate, 'Utility rate recorded', 201);
    } catch (err) { next(err); }
  },
  async updateRate(req, res, next) {
    try {
      const rate = await utilityRateService.update(
        req.clientId, req.params.id, req.body, req.estateFilter, req.currentUser
      );
      apiResponse.success(res, rate, 'New utility rate version recorded', 201);
    } catch (err) { next(err); }
  },
  async previewUtilities(req, res, next) {
    try {
      apiResponse.success(res, await utilityBillingService.preview(
        req.clientId, req.estateFilter, req.body
      ));
    } catch (err) { next(err); }
  },
  async finalizeUtilities(req, res, next) {
    try {
      const result = await utilityBillingService.finalize(
        req.clientId, req.estateFilter, req.body, req.currentUser, meta(req)
      );
      apiResponse.success(res, result, 'Utility billing finalized');
    } catch (err) { next(err); }
  },
  async createManualUtilityCharge(req, res, next) {
    try {
      const result = await utilityBillingService.createManualUtilityCharge(
        req.clientId, req.params.houseId, req.body, req.estateFilter, req.currentUser, meta(req)
      );
      apiResponse.success(res, result, result.reused ? 'Manual utility charge already exists' : 'Manual utility charge created', result.reused ? 200 : 201);
    } catch (err) { next(err); }
  },
  async createAdjustment(req, res, next) {
    try {
      const result = await chargeAdjustmentService.create(req.clientId, {
        chargeId: req.params.id,
        body: req.body,
        estateFilter: req.estateFilter,
        actor: req.currentUser,
        reqMeta: meta(req),
      });
      apiResponse.success(
        res, result,
        result.reused ? 'Adjustment already applied' : 'Charge adjustment applied',
        result.reused ? 200 : 201
      );
    } catch (err) { next(err); }
  },
  async listAdjustments(req, res, next) {
    try {
      apiResponse.success(res, await chargeAdjustmentService.listForCharge(
        req.clientId, req.params.id, req.estateFilter
      ));
    } catch (err) { next(err); }
  },
  async listTenantStatements(req, res, next) {
    try {
      apiResponse.success(res, await billingStatementService.listForTenant(
        req.clientId, req.estateFilter, req.params.id
      ));
    } catch (err) { next(err); }
  },
  async getStatement(req, res, next) {
    try {
      apiResponse.success(res, await billingStatementService.getById(
        req.clientId, req.estateFilter, req.params.id
      ));
    } catch (err) { next(err); }
  },
  async getNotificationSettings(req, res, next) {
    try {
      apiResponse.success(res, await notificationSettingsService.get(
        req.clientId, req.estateFilter, req.query
      ));
    } catch (err) { next(err); }
  },
  async updateNotificationSettings(req, res, next) {
    try {
      apiResponse.success(res, await notificationSettingsService.updateEstate(
        req.clientId, req.body, req.estateFilter, req.currentUser, meta(req)
      ), 'Notification settings updated');
    } catch (err) { next(err); }
  },
  async updateTenantSmsPreference(req, res, next) {
    try {
      apiResponse.success(res, await notificationSettingsService.updateTenantPreference(
        req.clientId, req.params.id, req.body, req.estateFilter, req.currentUser, meta(req)
      ), 'Tenant SMS preference updated');
    } catch (err) { next(err); }
  },
  async smsMetrics(req, res, next) {
    try {
      apiResponse.success(res, await smsService.deliveryMetrics(
        req.clientId, req.estateFilter, req.query
      ));
    } catch (err) { next(err); }
  },
};
