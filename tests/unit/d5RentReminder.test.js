import { previewSms } from '../../src/services/sms.service.js';
import { dateUtil } from '../../src/utils/date.js';

describe('G5 D-5 rent reminder', () => {
  const variables = {
    tenantName: 'Sample Tenant',
    houseNumber: 'A-01',
    period: '2026-12',
    dueDate: '05 Dec 2026',
    chargeLines: [
      { description: 'Rent', outstandingCents: 650000 },
      { description: 'Water', outstandingCents: 20000 },
      { description: 'Other', outstandingCents: 10000 },
    ],
    previousArrearsCents: 50000,
    totalOutstandingCents: 730000,
    currency: 'KES',
  };

  test('includes per-charge outstanding lines, arrears and the saved due date', () => {
    const message = previewSms('rent_reminder_d5', variables);
    expect(message).toContain('Rent due in five days on 05 Dec 2026');
    expect(message).toContain('Rent: KES 6,500');
    expect(message).toContain('Water: KES 200');
    expect(message).toContain('Other: KES 100');
    expect(message).toContain('Previous arrears: KES 500');
    expect(message).toContain('Total outstanding: KES 7,300');
    expect(message).not.toContain('Electricity');
    expect(message).not.toContain('undefined');
  });

  test('rejects incomplete financial or due-date data instead of printing zero/undefined', () => {
    const { previousArrearsCents, ...missingArrears } = variables;
    expect(() => previewSms('rent_reminder_d5', missingArrears)).toThrow(/previousArrearsCents/);
    expect(() => previewSms('rent_reminder_d5', { ...variables, chargeLines: 'not-an-array' })).toThrow(/chargeLines/);
    expect(() => previewSms('rent_reminder_d5', {
      ...variables,
      chargeLines: [{ description: 'Rent', outstandingCents: -1 }],
    })).toThrow(/outstandingCents/);
    expect(() => previewSms('rent_reminder_d5', {
      ...variables,
      chargeLines: [{ description: '', outstandingCents: 1000 }],
    })).toThrow(/description/);
    expect(() => previewSms('rent_reminder_d5', { ...variables, dueDate: '' })).toThrow(/dueDate/);
    expect(() => previewSms('rent_reminder_d5', { ...variables, totalOutstandingCents: NaN })).toThrow(/totalOutstandingCents/);
  });

  test('uses Nairobi calendar-day boundaries for saved due dates', () => {
    const range = dateUtil.parseNairobiDateOnly('2026-12-05');
    expect(range).not.toBeNull();
    expect(dateUtil.format(range.start, 'YYYY-MM-DD HH:mm')).toBe('2026-12-05 00:00');
    expect(dateUtil.format(range.end, 'YYYY-MM-DD HH:mm')).toBe('2026-12-05 23:59');
    expect(dateUtil.parseNairobiDateOnly('2026-02-31')).toBeNull();
  });
});
