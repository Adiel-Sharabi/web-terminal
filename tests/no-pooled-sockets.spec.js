// @ts-check
// #616 - a request of the suite must not be lost to a server closing an idle connection.
// The rule is tests/no-pooled-sockets.js; why it exists is written there.
const { test, expect, request: pwRequest } = require('@playwright/test');
const http = require('http');

/**
 * A server that resets any connection used a second time: the idle close winning the race,
 * every time instead of once in many runs.
 */
async function resettingServer() {
  const used = new WeakSet();
  const server = http.createServer((req, res) => {
    if (used.has(req.socket)) { req.socket.resetAndDestroy(); return; }
    used.add(req.socket);
    res.end('ok');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
  const { port } = /** @type {import('net').AddressInfo} */ (server.address());
  return { url: `http://127.0.0.1:${port}/`, close: () => new Promise((r) => server.close(r)) };
}

// Long enough for a finished request's socket to be back in the client's pool, were it kept.
const pause = () => new Promise((r) => setTimeout(r, 100));

test('#616: neither the request fixture nor a new request context sends on a used connection', async ({ request }) => {
  const server = await resettingServer();
  const own = await pwRequest.newContext();
  try {
    for (const [name, ctx] of /** @type {const} */ ([['the request fixture', request], ['newContext()', own]])) {
      expect((await ctx.get(server.url)).status(), name).toBe(200);
      await pause();
      expect((await ctx.post(server.url, { data: {} })).status(), name).toBe(200);
    }
  } finally {
    await own.dispose();
    await server.close();
  }
});
