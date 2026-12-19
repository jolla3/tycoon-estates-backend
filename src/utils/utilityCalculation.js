// Exact metered-utility arithmetic. Parsing is strict (no float rounding);
// multiplication uses BigInt and rounds half up to integer cents.
import { Errors } from './errors.js';

const READING_DECIMALS = 3; // milli-units
const RATE_DECIMALS = 5; // milli-cents per unit => 5 decimal places of currency
const MILLI = 1000n;
const RATE_MILLI = 100000n;

function invalid(message) {
  const err = Errors.InvalidRequest(message);
  err.code = 'INVALID_UTILITY_VALUE';
  return err;
}

/**
 * Parse a non-negative decimal with at most `decimals` places into a scaled
 * BigInt. Rejects signs, exponents, fractions, unsafe strings and overflow.
 */
export function parseScaledDecimal(value, decimals, field) {
  const raw = typeof value === 'number'
    ? (Number.isFinite(value) ? String(value) : '')
    : String(value ?? '').trim();
  if (!/^\d+(?:\.\d+)?$/.test(raw)) {
    throw invalid(`${field} must be a non-negative decimal`);
  }
  const [whole, frac = ''] = raw.split('.');
  if (frac.length > decimals) {
    throw invalid(`${field} must have at most ${decimals} decimal places`);
  }
  if (whole.length > 18) throw invalid(`${field} is too large`);
  const scaled = BigInt(whole) * (10n ** BigInt(decimals))
    + BigInt((frac + '0'.repeat(decimals)).slice(0, decimals) || '0');
  if (scaled > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw invalid(`${field} exceeds the safe integer range`);
  }
  return scaled;
}

export function parseReadingMilli(value) {
  return Number(parseScaledDecimal(value, READING_DECIMALS, 'reading'));
}

export function parseRateMilliCents(value) {
  return Number(parseScaledDecimal(value, RATE_DECIMALS, 'rate'));
}

export function formatScaled(value, decimals) {
  if (!Number.isSafeInteger(value) || value < 0) return null;
  const base = 10n ** BigInt(decimals);
  const v = BigInt(value);
  const whole = v / base;
  const frac = String(v % base).padStart(decimals, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : String(whole);
}

export function readingToUnits(readingMilli) {
  return formatScaled(readingMilli, READING_DECIMALS);
}

export function rateToCurrency(rateMilliCentsPerUnit) {
  return formatScaled(rateMilliCentsPerUnit, RATE_DECIMALS);
}

/** roundHalfUp(consumptionMilli * rateMilliCentsPerUnit / 1_000_000) */
export function calculateUtilityChargeCents(consumptionMilli, rateMilliCentsPerUnit) {
  if (!Number.isSafeInteger(consumptionMilli) || consumptionMilli < 0) {
    throw invalid('consumptionMilli must be a non-negative safe integer');
  }
  if (!Number.isSafeInteger(rateMilliCentsPerUnit) || rateMilliCentsPerUnit < 0) {
    throw invalid('rateMilliCentsPerUnit must be a non-negative safe integer');
  }
  const numerator = BigInt(consumptionMilli) * BigInt(rateMilliCentsPerUnit);
  const scaled = (numerator + 500000n) / 1000000n;
  if (scaled > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw invalid('Calculated utility charge exceeds the safe integer range');
  }
  return Number(scaled);
}

export function utilityConsumptionMilli({ readingMilli, previousReadingMilli }) {
  if (!Number.isSafeInteger(readingMilli) || readingMilli < 0) {
    throw invalid('readingMilli must be a non-negative safe integer');
  }
  if (!Number.isSafeInteger(previousReadingMilli) || previousReadingMilli < 0) {
    throw invalid('previousReadingMilli must be a non-negative safe integer');
  }
  if (readingMilli < previousReadingMilli) {
    const err = Errors.InvalidRequest('Current reading cannot be below the previous approved reading');
    err.code = 'UTILITY_READING_BACKWARDS';
    throw err;
  }
  const consumption = readingMilli - previousReadingMilli;
  if (!Number.isSafeInteger(consumption)) throw invalid('Consumption exceeds the safe integer range');
  return consumption;
}

export function smsSegments(message) {
  const body = String(message || '');
  if (!body) return 0;
  const gsm = /^[\x20-\x7E\r\n]*$/.test(body) && !/[\[\]{}^~\\|€]/.test(body);
  const single = gsm ? 160 : 70;
  const multi = gsm ? 153 : 67;
  if (body.length <= single) return 1;
  return Math.ceil(body.length / multi);
}

export const UTILITY_CALCULATION_CONSTANTS = Object.freeze({
  READING_DECIMALS,
  RATE_DECIMALS,
  MILLI: String(MILLI),
  RATE_MILLI: String(RATE_MILLI),
});
