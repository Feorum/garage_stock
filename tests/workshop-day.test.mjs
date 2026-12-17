import assert from 'node:assert/strict';
import test from 'node:test';
import { workshopDay } from '../src/workspace-types.ts';

test('workshop days roll over at Minsk midnight across ordinary days, leap days and year ends', () => {
  for (const [before, after] of [
    ['2026-03-31', '2026-04-01'], ['2024-02-28', '2024-02-29'], ['2026-12-31', '2027-01-01'],
  ]) {
    assert.equal(workshopDay(before + 'T20:59:59.999Z'), before);
    assert.equal(workshopDay(new Date(before + 'T21:00:00Z')), after);
    assert.equal(workshopDay(after + 'T00:00:00+03:00'), after);
  }
  assert.equal(workshopDay('not a timestamp'), '');
});
