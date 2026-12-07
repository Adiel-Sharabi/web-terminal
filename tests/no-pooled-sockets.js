// @ts-check
// #616 - no request of the suite may be sent on a connection the server is about to close.
//
// Node's HTTP server announces `Keep-Alive: timeout=5` and closes an idle connection at 6 s
// (a 1 s buffer; measured on 20.20.2, which CI runs, and on 22.17.1). A Playwright request
// context pools its sockets and ignores that announcement (its agent sets no `timeout`), so a
// request sent about 6 s after the last one is written into a closing connection and fails
// with `read ECONNRESET`. Specs pause 5.5 to 8 s all over the suite, so the rule is here once,
// for every `http.Agent` client in a test process, instead of at each pause: an agent keeps no
// socket for later. `Agent.keepSocketAlive` is Node's documented override for exactly that, and
// https.Agent inherits it. playwright.config.js requires this, and every worker loads the
// config. Servers under test are separate processes and are not touched.
const http = require('http');

http.Agent.prototype.keepSocketAlive = () => false;
