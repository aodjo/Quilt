import { test } from 'node:test';
import assert from 'node:assert/strict';
import { editedTime } from '../src/lib/editedTime.ts';

test('edit ages cross second, minute, hour, day, month and year boundaries', () => {
  const now = Date.UTC(2026, 9, 29);
  for (const [seconds, expected] of [
    [0, '0초 전'],
    [59, '59초 전'],
    [60, '1분 전'],
    [3599, '59분 전'],
    [3600, '1시간 전'],
    [86400, '1일 전'],
    [30 * 86400, '1개월 전'],
    [365 * 86400, '1년 전'],
  ] as const) {
    assert.equal(editedTime(now - seconds * 1000, now, 'ko'), expected);
  }
  assert.equal(editedTime(now + 10000, now, 'ko'), '0초 전');
  assert.equal(editedTime(now - 60000, now, 'en'), '1 minute ago');
});
