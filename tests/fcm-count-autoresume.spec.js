// @ts-check
// #699: the FCM data carries `count` only for a held summary of several, and `autoresume`
// (auto-resume after a usage-limit reset) is a high-priority, one-hour push like an API error.
const { test, expect } = require('@playwright/test');
const fcm = require('../lib/fcm');

const base = { serverName: 'Home', sessionId: 's1', ts: 1, deepLink: 'https://h/app/s1', token: 'T' };

test.describe('fcm count + autoresume (#699)', () => {
  test('count is sent as a string only when it is an integer above 1', () => {
    expect(fcm.buildFcmMessage('idle', { ...base, count: 3 }).message.data.count).toBe('3');
    for (const c of [1, 0, undefined, '3', 2.5, NaN]) {
      expect('count' in fcm.buildFcmMessage('idle', { ...base, count: c }).message.data).toBe(false);
    }
  });

  test('autoresume is high priority with a one-hour TTL', () => {
    const m = fcm.buildFcmMessage('autoresume', base).message;
    expect(m.android.priority).toBe('high');
    expect(m.android.ttl).toBe('3600s');
    // The negative: a kind outside HIGH_PRIORITY_KINDS stays normal priority.
    expect(fcm.buildFcmMessage('finished', base).message.android.priority).toBe('normal');
  });
});
