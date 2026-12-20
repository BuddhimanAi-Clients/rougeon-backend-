import assert from 'node:assert/strict';
import { test } from 'node:test';
import { previousPeriod } from '../../src/admin/reports/report.service.js';

test('reports compare a period with the right earlier period', () => {
  assert.deepEqual(previousPeriod('2026-12-15', '2026-12-21'), { from: '2026-12-08', to: '2026-12-14' }, 'seven days: the seven before');
  assert.deepEqual(previousPeriod('2026-12-21', '2026-12-21'), { from: '2026-12-20', to: '2026-12-20' }, 'one day: the day before');
  assert.deepEqual(previousPeriod('2026-12-01', '2026-12-21'), { from: '2026-11-01', to: '2026-11-21' }, 'month to date: same days last month');
  assert.deepEqual(previousPeriod('2026-03-01', '2026-03-31'), { from: '2026-02-01', to: '2026-02-28' }, 'whole month: whole month before');
  assert.deepEqual(previousPeriod('2026-03-01', '2026-03-30'), { from: '2026-02-01', to: '2026-02-28' }, 'day clipped to a short month');
  assert.deepEqual(previousPeriod('2026-01-01', '2026-01-31'), { from: '2025-12-01', to: '2025-12-31' }, 'January: December before');
  assert.deepEqual(previousPeriod('2026-01-01', '2026-12-21'), { from: '2025-01-01', to: '2025-12-21' }, 'year to date: same dates last year');
  assert.deepEqual(previousPeriod('2028-01-01', '2028-02-29'), { from: '2027-01-01', to: '2027-02-28' }, 'leap day clipped');
});
