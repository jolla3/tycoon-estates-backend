// src/middlewares/errorHandler.js — centralized error handling (section 28).
import { AppError } from '../utils/errors.js';
import { apiResponse } from '../utils/apiResponse.js';
import { logger } from '../config/logger.js';
import { isProduction } from '../config/environment.js';

function v2IndexDetails(report) {
  const safeReport = report && typeof report === 'object' ? report : {};
  return {
    reason: safeReport.reason || 'v2_unique_indexes_missing',
    missing: Array.isArray(safeReport.missing) ? safeReport.missing : [],
    misconfigured: Array.isArray(safeReport.misconfigured) ? safeReport.misconfigured : [],
    remediation: {
      kind: 'migration_required',
      dryRunByDefault: true,
      command: 'node scripts/migrations/20261218_v2_billing_indexes.js',
      preflightCommand: 'node scripts/diagnostics/v2IndexPreflight.js',
      note: 'Index creation is migration-controlled. Financial writers fail closed until the unique indexes are aligned.',
    },
  };
}

export function errorHandler(err, req, res, _next) {
  if (err instanceof AppError) {
    return apiResponse.error(res, err.code, err.message, err.status, err.details);
  }

  // V2 financial writers call assertV2IndexesAligned() before mutating. That
  // plain Error must surface as an actionable dependency-unavailable response
  // (503), never as an unexplained 500.
  if (err?.code === 'V2_BILLING_INDEXES_MISALIGNED') {
    const details = v2IndexDetails(err.report);
    logger.warn(
      { error: err.message, reason: details.reason, missing: details.missing, path: req.path },
      'V2 billing write rejected because required indexes are not aligned'
    );
    return apiResponse.error(
      res,
      'V2_BILLING_INDEXES_UNAVAILABLE',
      'Billing writes are temporarily unavailable because V2 billing indexes are not aligned. '
        + 'No reading, rate, adjustment or statement was written. A controlled index migration is required; '
        + 'run the read-only preflight diagnostics for details.',
      503,
      details
    );
  }

  logger.error({ error: err.message, stack: isProduction ? undefined : err.stack, path: req.path }, 'Unhandled error');
  return apiResponse.error(res, 'INTERNAL_ERROR', 'Something went wrong', 500);
}

export function notFoundHandler(req, res) {
  return apiResponse.error(res, 'NOT_FOUND', `No route for ${req.method} ${req.path}`, 404);
}
