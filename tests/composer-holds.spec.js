// @ts-check
// #864 - is a prompt the server typed still unsent in the agent's input line? The byte shapes
// are the ones scripts/rig/probe-held-notice.js measured (claude 2.1.358), written by hand.
const { test, expect } = require('@playwright/test');
const { composerHolds } = require('../lib/composer-holds');
const { backPrompt } = require('../lib/maintenance');
const { readinessMarker } = require('../lib/agents');

const ESC = String.fromCodePoint(0x1b);
const BEL = String.fromCodePoint(0x07);
const CARET = String.fromCodePoint(0x276f);
const NBSP = String.fromCodePoint(0xa0);
const COMPOSER = readinessMarker('claude');
const TEXT = backPrompt('Windows update');
const EMPTY = `${ESC}[38;2;168;168;168m${CARET}${NBSP}${ESC}[39m\r\n-----\r\n${ESC}[3Gheld${ESC}[15G|${ESC}[17Gno-git`;
// Words placed by cursor moves instead of spaces, over two rows, as the TUI draws them.
const drawn = TEXT.split(' ').map((w, i) => `${w}${ESC}[${(i * 7) % 100 + 3}G`).join('').replace('Check', `${ESC}[K\r\n  Check`);
const ECHO = `${ESC}[48;2;50;50;50m${CARET} ${ESC}[39m${TEXT}${ESC}[49m\r\n`;
const holds = (out, text = TEXT) => composerHolds(out, text, COMPOSER);

test.describe('#864 composerHolds', () => {
  test('held: the text is drawn after the last composer marker', () => {
    expect(holds(`${EMPTY}${drawn}\r\n${ESC}[?25h`)).toBe(true);
    expect(holds(`${EMPTY}${drawn}${ESC}]0;title${BEL}${ESC}[2A`)).toBe(true);
  });
  test('held: a full redraw puts the marker in front of the text', () => {
    expect(holds(`${EMPTY}${drawn}${ESC}[2J${CARET}${NBSP}${TEXT}\r\n-----`)).toBe(true);
  });
  test('held: a redraw by difference that skipped a few characters', () => {
    expect(holds(`${EMPTY}${drawn.replace('machine', `mach${ESC}[9Gne`).replace('intact', `int${ESC}[9Gct`)}`)).toBe(true);
  });
  test('submitted: the echo, then an empty composer', () => {
    expect(holds(`${EMPTY}${ECHO}${EMPTY}`)).toBe(false);
    expect(holds(`${EMPTY}${drawn}${ECHO}${EMPTY}`)).toBe(false);
  });
  test('not held: an empty box, other text, the tag alone, or no marker to anchor on', () => {
    expect(holds(EMPTY)).toBe(false);
    expect(holds(`${EMPTY}fix the login page and then run the tests again please`)).toBe(false);
    expect(holds(`${EMPTY}[web-terminal restart] A question, not an order`)).toBe(false);
    expect(holds(drawn)).toBe(false);
    expect(composerHolds(`${EMPTY}${drawn}`, TEXT, null)).toBe(false);
    expect(composerHolds(undefined, TEXT, COMPOSER)).toBe(false);
    expect(holds(`${EMPTY}${drawn}`, '')).toBe(false);
  });
});
