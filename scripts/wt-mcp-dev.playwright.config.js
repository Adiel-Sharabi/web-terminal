// The repo's Playwright config minus the shared test server: the wt-mcp specs that run
// against a stub (or no server at all) need nothing on port 17681, so scripts/wt-mcp-dev.js
// runs them in a few seconds, even while another session's full suite holds that port.
const path = require('path');
const base = require('../playwright.config.js');

module.exports = {
  ...base,
  testDir: path.join(__dirname, '..', 'tests'),
  webServer: undefined,
  globalSetup: undefined,
  globalTeardown: undefined,
};
