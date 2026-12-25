'use strict';
// The monitor's log rotation (#929): shift `<log>.1` .. `<log>.<keep>`, newest first, once the live
// log is over the size. The oldest one is overwritten.
const fs = require('fs');

/** @returns {boolean} whether [logPath] was rotated. Throws when a rename fails. */
function rotateLog(logPath, maxSize, keep) {
  if (!fs.existsSync(logPath) || fs.statSync(logPath).size < maxSize) return false;
  for (let i = keep - 1; i >= 1; i--) {
    if (fs.existsSync(`${logPath}.${i}`)) fs.renameSync(`${logPath}.${i}`, `${logPath}.${i + 1}`);
  }
  fs.renameSync(logPath, `${logPath}.1`);
  return true;
}

module.exports = { rotateLog };
