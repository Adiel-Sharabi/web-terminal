'use strict';
// What may ride inside the double quotes of a launch command, and the one sentence that refuses what may not.
// A leaf (it requires nothing): lib/mc-start.js builds commands with it, and lib/wt-mcp-tools.js refuses a task
// with it before a request leaves, also in the gateway that runs outside the cluster (scripts/wt-gateway.js),
// whose whole program must stay a handful of files.

/** Text that goes inside the double quotes of a launch command, which a shell then reads
 *  (bash, PowerShell or cmd.exe: whichever the machine runs). Kept: letters and digits in
 *  any script, spaces and plain punctuation. Dropped: every character any of those shells
 *  acts on inside double quotes (`` ` $ " \ ! % ^ ``, and `& | < >` for good measure) and
 *  every control character; whitespace runs become one space. */
function safeText(s, max) {
  const t = String(s == null ? '' : s)
    .replace(/[^\p{L}\p{N}\p{M} .,:;#/()'?@+=_[\]-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (t.length <= max) return t;
  // Never half a surrogate pair (a letter outside the BMP).
  const cut = /[\uD800-\uDBFF]$/.test(t.slice(0, max)) ? max - 1 : max;
  return t.slice(0, cut).trimEnd();
}

/** The characters `safeText` would drop from `s` (blanks apart: runs of spaces become one),
 *  each named once; [] when it keeps every one. A brief is REFUSED, never quietly changed. */
function droppedChars(s) {
  const out = [];
  for (const c of String(s).replace(/[\p{L}\p{N}\p{M} .,:;#/()'?@+=_[\]-]/gu, '')) {
    const name = /[\x00-\x1f\x7f]/.test(c) ? 'a line break or control character' : c;
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

/** The sentence that refuses a brief [s] the launch command cannot carry (it names what to leave out), or null. The ONE
 *  text of that refusal: parseStart says it at the server, lib/wt-mcp-tools.js before a request leaves. */
function briefRefusal(s) {
  const bad = droppedChars(s);
  return bad.length ? `the brief is typed into a shell, so it cannot contain ${bad.join(' ')} - leave ${bad.length > 1 ? 'them' : 'it'} out` : null;
}

module.exports = { safeText, droppedChars, briefRefusal };
