// @ts-check
// #699 - the push levels live in two languages that cannot import each other: the server's
// matrix (lib/notify-push.js LEVEL_KINDS, LEVEL_NAMES) and the companion's table
// (ai-terminal/lib/util/notify_levels.dart kNotifyLevels), which drives the picker and the
// desktop alert gate. This spec reads the Dart source and fails when the two disagree on a
// level's wire value, its name, its order or the kinds it lets through.
const fs = require('fs');
const path = require('path');
const { test, expect } = require('@playwright/test');
const np = require('../lib/notify-push');

const DART = path.join(__dirname, '..', 'ai-terminal', 'lib', 'util', 'notify_levels.dart');

/** [{wire, name, kinds}] in source order, from the `const List<NotifyLevel> kNotifyLevels` body. */
function dartLevels() {
  const src = fs.readFileSync(DART, 'utf8');
  const body = /const\s+List<NotifyLevel>\s+kNotifyLevels\s*=\s*\[([\s\S]*?)\];/.exec(src);
  if (!body) throw new Error('kNotifyLevels not found in notify_levels.dart');
  const out = [];
  const re = /NotifyLevel\(\s*'([^']+)'\s*,\s*'([^']+)'\s*,[\s\S]*?\[([^\]]*)\]\s*,?\s*\)/g;
  let m;
  while ((m = re.exec(body[1]))) {
    const kinds = [...m[3].matchAll(/'([^']+)'/g)].map((k) => k[1]);
    out.push({ wire: m[1], name: m[2], kinds });
  }
  return out;
}

test('the companion level table equals the server matrix (#699)', () => {
  const dart = dartLevels();
  // The parse itself must find every level, or the comparison below passes over nothing.
  expect(dart.length).toBe(np.LEVELS.length);
  expect(dart.map((l) => l.wire)).toEqual(np.LEVELS);
  for (const l of dart) {
    expect(l.name, `name of ${l.wire}`).toBe(np.LEVEL_NAMES[l.wire]);
    expect([...l.kinds].sort(), `kinds of ${l.wire}`).toEqual([...np.LEVEL_KINDS[l.wire]].sort());
  }
});
