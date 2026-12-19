import {
  parseReadingMilli,
  parseRateMilliCents,
  calculateUtilityChargeCents,
  utilityConsumptionMilli,
  readingToUnits,
  rateToCurrency,
  smsSegments,
} from '../../src/utils/utilityCalculation.js';

describe('V2 utility exact calculation', () => {
  test('parses readings to milli-units with strict 3 decimal places', () => {
    expect(parseReadingMilli('30.250')).toBe(30250);
    expect(parseReadingMilli('001.5')).toBe(1500);
    expect(parseReadingMilli(0)).toBe(0);
    expect(() => parseReadingMilli('-1')).toThrow(/non-negative decimal/);
    expect(() => parseReadingMilli('1.2345')).toThrow(/at most 3 decimal/);
    expect(() => parseReadingMilli('1e3')).toThrow(/non-negative decimal/);
    expect(() => parseReadingMilli('NaN')).toThrow(/non-negative decimal/);
  });

  test('parses rates to milli-cents with at most 5 decimals', () => {
    expect(parseRateMilliCents('50.00')).toBe(5000000);
    expect(parseRateMilliCents('0.125')).toBe(12500);
    expect(parseRateMilliCents('0.005')).toBe(500);
    expect(() => parseRateMilliCents('0.000123')).toThrow(/at most 5 decimal/);
    expect(() => parseRateMilliCents('-0.5')).toThrow();
  });

  test('implements the worked half-up cases with BigInt arithmetic', () => {
    expect(calculateUtilityChargeCents(30250, 5000000)).toBe(151250); // 30.250 x 50.00
    expect(calculateUtilityChargeCents(30250, 12500)).toBe(378); // 378.125 -> 378
    expect(calculateUtilityChargeCents(1000, 500)).toBe(1); // 0.5 cents -> 1 half-up
    expect(calculateUtilityChargeCents(1, 500)).toBe(0); // 0.0005 cents -> 0, no charge line
    expect(calculateUtilityChargeCents(0, 5000000)).toBe(0);
  });

  test('rejects overflow and backwards/negative consumption', () => {
    expect(() => calculateUtilityChargeCents(Number.MAX_SAFE_INTEGER, 5000000))
      .toThrow(/safe integer range/);
    expect(() => calculateUtilityChargeCents(-1, 1)).toThrow();
    expect(utilityConsumptionMilli({ readingMilli: 1500, previousReadingMilli: 500 })).toBe(1000);
    expect(() => utilityConsumptionMilli({ readingMilli: 400, previousReadingMilli: 500 }))
      .toThrow(/below the previous/);
  });

  test('formats snapshots without floating point trailing zeros and counts SMS segments', () => {
    expect(readingToUnits(30250)).toBe('30.25');
    expect(rateToCurrency(5000000)).toBe('50');
    expect(rateToCurrency(12500)).toBe('0.125');
    expect(smsSegments('a'.repeat(161))).toBe(2);
    expect(smsSegments('é'.repeat(71))).toBe(2);
  });
});
