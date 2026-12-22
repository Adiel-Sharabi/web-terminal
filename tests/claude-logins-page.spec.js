// #764: the Claude logins page. No server: every request is fulfilled by page.route on a fake origin.
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, '..', 'claude-logins.html');
const HTML = fs.readFileSync(FILE, 'utf8');
const EVIL_IMG = '<img src=x onerror="window.__pwned=1">';
const EVIL_SCRIPT = '<script>window.__pwned=1</script>';

const future = (days) => Date.now() + days * 86400e3;
function login(label, email, daysLeft, extra) {
  return { label, email, organization: 'Org', active: false, refreshExpiresAt: future(daysLeft), daysLeft, ...extra };
}
function relogin(email, phase, extra) {
  return { email, phase, attempt: 1, createdAt: Date.now() - 60e3, ceilingAt: future(0.3), ...extra };
}
function overview(over) {
  return {
    at: Date.now(), self: 'm1', options: { windowDays: 25, recentDays: 3, alertDays: 5 },
    machines: [], relay: [], relayFailed: {}, ...over,
  };
}

// Serves the page and canned API answers from a fake origin; returns the calls made.
async function setup(page, origin, getOverview) {
  const calls = { overview: 0, posts: [] };
  const dialogs = [];
  page.on('dialog', (d) => { dialogs.push(d.message()); d.dismiss(); });
  await page.route(`${origin}/**`, async (route) => {
    const req = route.request();
    const u = new URL(req.url());
    if (u.pathname === '/claude-logins') return route.fulfill({ status: 200, contentType: 'text/html', body: HTML });
    if (u.pathname === '/api/claude-account/relogin/overview') {
      calls.overview += 1;
      const o = getOverview(calls.overview);
      if (o === null) return route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"x"}' });
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
    }
    if (req.method() === 'POST' && u.pathname.startsWith('/api/claude-account/relogin/')) {
      calls.posts.push({ path: u.pathname, body: JSON.parse(req.postData() || 'null'), type: req.headers()['content-type'] });
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ started: [{ machine: 'm1', email: 'a@example.com', ok: true }], skipped: [], unknown: [] }) });
    }
    return route.fulfill({ status: 404, body: '' });
  });
  return { calls, dialogs };
}

const LOCAL = 'http://localhost:7681';
const STD = overview({
  machines: [
    {
      name: 'm1', self: true, reachable: true, supported: true,
      logins: [login('Work', 'A@Example.com', 3), login('Other', 'b@example.com', 40)],
      relogins: [relogin('a@example.com', 'waiting', { url: 'https://claude.com/cai/oauth/authorize?x=1' })],
    },
    {
      name: 'm2', reachable: true, supported: true,
      logins: [login('Work', 'a@example.com', 12)],
      relogins: [relogin('a@example.com', 'installed', { finishedAt: Date.now() - 3 * 60e3, createdAt: Date.now() - 600e3 })],
    },
    { name: 'm3', reachable: false, reason: 'timed out', logins: [], relogins: [] },
    { name: 'm4', reachable: true, supported: false, reason: 'update this machine', logins: [], relogins: [] },
  ],
});

test('groups by account, lists machines that cannot take part, relative times', async ({ page }) => {
  await setup(page, LOCAL, () => STD);
  await page.goto(`${LOCAL}/claude-logins`);
  await expect(page.getByRole('heading', { name: 'Sign in to claude.ai as A@Example.com first' })).toBeVisible();
  await expect(page.getByText('Sign in to claude.ai as A@Example.com in this browser, then click each Authorize below.')).toBeVisible();
  // one group for a@ (two machines, case-insensitive), one for b@
  await expect(page.locator('section.group')).toHaveCount(2);
  const first = page.locator('section.group').first();
  await expect(first.locator('.row')).toHaveCount(2);
  await expect(first).toContainText('3 days left');
  await expect(first).toContainText('waiting for your approval');
  await expect(first).toContainText('installed 3 min ago');
  await expect(first).toContainText('\u2713 approved');
  await expect(first.locator('.days.red')).toHaveCount(1);
  await expect(page.locator('#others')).toContainText('m3: not reachable (timed out)');
  await expect(page.locator('#others')).toContainText('m4: not supported (update this machine)');
  await expect(page.locator('#banner .banner')).toHaveCount(0);
});

test('Authorize link only for https, with noopener and a new tab', async ({ page }) => {
  const { dialogs } = await setup(page, LOCAL, () => overview({
    machines: [
      { name: 'm1', reachable: true, supported: true, logins: [login('L', 'a@example.com', 2)], relogins: [relogin('a@example.com', 'waiting', { url: 'https://claude.com/x?y=1' })] },
      { name: 'm2', reachable: true, supported: true, logins: [login('L', 'a@example.com', 2)], relogins: [relogin('a@example.com', 'waiting', { url: 'javascript:alert(1)' })] },
    ],
  }));
  await page.goto(`${LOCAL}/claude-logins`);
  const links = page.getByRole('link', { name: 'Authorize' });
  await expect(links).toHaveCount(1);
  await expect(links).toHaveAttribute('href', 'https://claude.com/x?y=1');
  await expect(links).toHaveAttribute('target', '_blank');
  expect(await links.getAttribute('rel')).toContain('noopener');
  await expect(page.getByText('no valid login address')).toHaveCount(1);
  expect(await page.locator('a[href^="javascript"]').count()).toBe(0);
  expect(dialogs).toEqual([]);
});

test('hostile data is text, never markup', async ({ page }) => {
  const { dialogs } = await setup(page, LOCAL, () => overview({
    machines: [
      {
        name: EVIL_IMG + 'm1', reachable: true, supported: true,
        logins: [login(EVIL_SCRIPT, 'a@example.com', 2, { organization: EVIL_IMG })],
        relogins: [relogin('a@example.com', 'failed', { error: EVIL_IMG + EVIL_SCRIPT, result: { warning: EVIL_IMG } })],
      },
      { name: 'm2' + EVIL_SCRIPT, reachable: false, reason: EVIL_IMG, logins: [], relogins: [] },
    ],
  }));
  await page.goto(`${LOCAL}/claude-logins`);
  await expect(page.locator('main')).toContainText('<img src=x onerror=');
  await expect(page.locator('main')).toContainText('<script>window.__pwned=1</script>');
  expect(await page.locator('main img').count()).toBe(0);
  expect(await page.locator('main script').count()).toBe(0);
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => window.__pwned)).toBeUndefined();
  expect(dialogs).toEqual([]);
});

test('banner only off loopback', async ({ page }) => {
  const origin = 'http://wt.example.test';
  await setup(page, origin, () => STD);
  await page.goto(`${origin}/claude-logins`);
  await expect(page.locator('#banner')).toContainText('Open this page from web-terminal on the PC you are sitting at (http://localhost:');
  await expect(page.locator('#banner')).toContainText('/claude-logins), so Authorize lands on this PC.');
});

test('Renew, Restart and Cancel post the documented bodies', async ({ page }) => {
  const { calls } = await setup(page, LOCAL, () => overview({
    machines: [{
      name: 'm1', reachable: true, supported: true,
      logins: [login('L', 'a@example.com', 2), login('L2', 'b@example.com', 2)],
      relogins: [
        relogin('a@example.com', 'wrong-account', { error: 'approved as c@example.com, wanted a@example.com', code: 'wrong-account' }),
        relogin('b@example.com', 'waiting', { url: 'https://claude.com/z' }),
      ],
    }],
  }));
  await page.goto(`${LOCAL}/claude-logins`);
  await expect(page.getByText('approved as c@example.com, wanted a@example.com')).toBeVisible();

  await page.getByRole('button', { name: 'Renew logins' }).click();
  await expect(page.locator('#renewOut')).toContainText('1 started');
  await page.getByRole('button', { name: 'Restart' }).click();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect.poll(() => calls.posts.length).toBe(3);

  expect(calls.posts[0]).toMatchObject({ path: '/api/claude-account/relogin/renew', body: {} });
  expect(calls.posts[0].type).toContain('application/json');
  expect(calls.posts[1]).toMatchObject({ path: '/api/claude-account/relogin/renew', body: { only: [{ machine: 'm1', email: 'a@example.com' }], force: true } });
  expect(calls.posts[2]).toMatchObject({ path: '/api/claude-account/relogin/cancel', body: { machine: 'm1', email: 'b@example.com' } });
});

test('relay failure text is shown', async ({ page }) => {
  await setup(page, LOCAL, () => overview({
    machines: [{ name: 'm2', reachable: true, supported: true, logins: [login('L', 'a@example.com', 2)], relogins: [relogin('a@example.com', 'waiting', { url: 'https://claude.com/z', port: 1234 })] }],
    relayFailed: { 'm2|a@example.com': 'port is in use' },
  }));
  await page.goto(`${LOCAL}/claude-logins`);
  await expect(page.getByText('this PC cannot listen for the approval: port is in use')).toBeVisible();
  // never a port, code or token on the page
  await expect(page.locator('main')).not.toContainText('1234');
});

test('keeps polling, and a failed poll keeps the last data with a connection-lost note', async ({ page }) => {
  const { calls } = await setup(page, LOCAL, (n) => (n === 2 ? null : STD));
  await page.goto(`${LOCAL}/claude-logins`);
  await expect(page.locator('section.group')).toHaveCount(2);
  await expect.poll(() => calls.overview, { timeout: 9000 }).toBeGreaterThanOrEqual(2);
  await expect(page.getByText('Connection lost')).toBeVisible();
  await expect(page.locator('section.group')).toHaveCount(2);
  await expect.poll(() => calls.overview, { timeout: 9000 }).toBeGreaterThanOrEqual(3);
  await expect(page.getByText('Connection lost')).toHaveCount(0);
});

test('the page builds DOM only with textContent: no HTML-injection sink in the file', () => {
  expect(HTML).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  expect(HTML).not.toMatch(/localStorage|sessionStorage/);
  expect(HTML).not.toMatch(/(?:src|href)\s*=\s*["']https?:/i); // no external requests
});

// #817: the Duet bridge is its own row under the same account - usually the same email as the host's.
test('the bridge is a labelled row of its own; Restart, Cancel and a relay failure stay on their own target', async ({ page }) => {
  const EMAIL = 'a@example.com';
  const { calls } = await setup(page, LOCAL, () => overview({
    machines: [{
      name: 'm1', reachable: true, supported: true,
      logins: [login('L', EMAIL, 2), login('L', EMAIL, 9, { target: 'bridge' })],
      relogins: [
        relogin(EMAIL, 'wrong-account', { error: 'host error text', code: 'wrong-account' }),
        relogin(EMAIL, 'waiting', { target: 'bridge', url: 'https://claude.com/z' }),
      ],
    }],
    relayFailed: { [`m1|bridge|${EMAIL}`]: 'port is in use' },
  }));
  await page.goto(`${LOCAL}/claude-logins`);
  await expect(page.locator('section.group')).toHaveCount(1);
  const rows = page.locator('.row');
  await expect(rows).toHaveCount(2);
  const host = rows.nth(0); const bridge = rows.nth(1);
  await expect(host).not.toContainText('Duet bridge');
  await expect(host).toContainText('host error text');
  await expect(host).not.toContainText('port is in use');
  await expect(host.getByRole('link', { name: 'Authorize' })).toHaveCount(0);
  await expect(bridge).toContainText('Duet bridge');
  await expect(bridge).toContainText('9 days left');
  await expect(bridge).toContainText('port is in use');
  await expect(bridge).not.toContainText('host error text');

  await bridge.getByRole('button', { name: 'Cancel' }).click();
  await host.getByRole('button', { name: 'Restart' }).click();
  await expect.poll(() => calls.posts.length).toBe(2);
  expect(calls.posts[0].body).toEqual({ machine: 'm1', email: EMAIL, target: 'bridge' });
  expect(calls.posts[1].body).toEqual({ only: [{ machine: 'm1', email: EMAIL }], force: true });
});

test('a bridge renewal is not hidden by the host row of the same email', async ({ page }) => {
  await setup(page, LOCAL, () => overview({
    machines: [{ name: 'm1', reachable: true, supported: true, logins: [login('L', 'a@example.com', 2)], relogins: [relogin('a@example.com', 'failed', { target: 'bridge', error: 'boom' })] }],
  }));
  await page.goto(`${LOCAL}/claude-logins`);
  await expect(page.locator('.row')).toHaveCount(2);
  await expect(page.locator('.row').nth(1)).toContainText('boom');
});

test('a bridge renewal with no bridge login listed still shows as the bridge', async ({ page }) => {
  await setup(page, LOCAL, () => overview({
    machines: [{ name: 'm1', reachable: true, supported: true, logins: [], relogins: [relogin('a@example.com', 'failed', { target: 'bridge', error: 'boom' })] }],
  }));
  await page.goto(`${LOCAL}/claude-logins`);
  await expect(page.locator('.row')).toContainText('Duet bridge');
});

test('under the signed link, Restart on the bridge row names the bridge and Restart on the host row does not', async ({ page }) => {
  const { calls } = await setup(page, LOCAL, () => overview({
    machines: [{
      name: 'm1', reachable: true, supported: true, logins: [login('L', 'a@example.com', 2)],
      relogins: [relogin('a@example.com', 'expired'), relogin('a@example.com', 'expired', { target: 'bridge' })],
    }],
  }));
  await page.goto(`${LOCAL}/claude-logins?t=abc.def`);
  const rows = page.locator('.row');
  await rows.nth(1).getByRole('button', { name: 'Restart' }).click();
  await rows.nth(0).getByRole('button', { name: 'Restart' }).click();
  await expect.poll(() => calls.posts.length).toBe(2);
  expect(calls.posts.map((p) => p.path)).toEqual(['/api/claude-account/relogin/link-restart', '/api/claude-account/relogin/link-restart']);
  expect(calls.posts[0].body).toEqual({ machine: 'm1', email: 'a@example.com', target: 'bridge' });
  expect(calls.posts[1].body).toEqual({ machine: 'm1', email: 'a@example.com' });
});
