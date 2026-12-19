import '../setup.js';
import { reportPeriodHelpers } from '../../src/services/report.service.js';

describe('reportPeriodHelpers', () => {
  test('builds six-period window ending at selected month across year boundary', () => {
    expect(reportPeriodHelpers.periodRangeEndingAt('2026-02', 6)).toEqual([
      '2025-09', '2025-10', '2025-11', '2025-12', '2026-01', '2026-02',
    ]);
    expect(reportPeriodHelpers.previousPeriodOf('2026-01')).toBe('2025-12');
  });

  test('compares amounts with backend-owned direction and percentage', () => {
    const up = reportPeriodHelpers.compareAmounts(12500, 10000, true);
    expect(up).toMatchObject({ available: true, deltaCents: 2500, deltaPercent: 25, direction: 'up', higherIsBetter: true });
    const down = reportPeriodHelpers.compareAmounts(0, 10000, false);
    expect(down).toMatchObject({ available: true, deltaCents: -10000, deltaPercent: -100, direction: 'down', higherIsBetter: false });
    const zeroPrevious = reportPeriodHelpers.compareAmounts(500, 0, true);
    expect(zeroPrevious).toMatchObject({ available: true, deltaCents: 500, deltaPercent: null, direction: 'up' });
    const missing = reportPeriodHelpers.compareAmounts(500, null, true);
    expect(missing.available).toBe(false);
  });

  test('compares rates in percentage points and distinguishes undefined denominators', () => {
    const up = reportPeriodHelpers.compareRates(62.5, 50);
    expect(up).toMatchObject({ available: true, deltaPoints: 12.5, direction: 'up', higherIsBetter: true });
    const flat = reportPeriodHelpers.compareRates(50, 50);
    expect(flat).toMatchObject({ available: true, deltaPoints: 0, direction: 'flat' });
    const undefinedCurrent = reportPeriodHelpers.compareRates(null, 50);
    expect(undefinedCurrent.available).toBe(false);
    expect(undefinedCurrent.reason).toMatch(/selected period/i);
    const undefinedPrevious = reportPeriodHelpers.compareRates(50, null);
    expect(undefinedPrevious.available).toBe(false);
    expect(undefinedPrevious.reason).toMatch(/previous period/i);
  });
});
