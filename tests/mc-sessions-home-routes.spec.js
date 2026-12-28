// @ts-check
// #603 - GET /api/mc/sessions and POST /api/mc/sessions/:id/attach on the real server: auth, the `mc-sessions`
// capability, a lead with a child that waits on the person as ONE row whose card names its chain, and an
// attachment that is refused for a non-lead or a bad ref and shows on the row once made. The rules are pinned in
// mc-sessions-home.spec.js (pure).
const fs = require('fs');
const path = require('path');
const { test, expect, request: pwRequest } = require('@playwright/test');
const { BASE, authCtx, noAuthCtx, readHookToken } = require('./test-helpers');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test.describe('#603 the sessions home routes', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(90000);

  test('both routes need auth, and the capability is advertised', async () => {
    const anon = await noAuthCtx();
    expect((await anon.get('/api/mc/sessions', { maxRedirects: 0 })).status()).toBe(401);
    expect((await anon.post('/api/mc/sessions/x/attach', { data: { ref: 'ado:1' }, maxRedirects: 0 })).status()).toBe(401);
    await anon.dispose();
    const ctx = await authCtx();
    expect((await (await ctx.get('/api/version')).json()).capabilities).toContain('mc-sessions');
    await ctx.dispose();
  });

  test('a lead and its child are ONE row; the child\'s wait names its chain; attach a tracker item to the lead', async () => {
    const ctx = await authCtx();
    const stamp = Date.now();
    const made = await ctx.post('/api/sessions', { data: { name: `mc603-lead-${stamp}`, autoCommand: '' } });
    expect(made.status()).toBe(200);
    const lead = (await made.json()).id;
    let kid = null;
    try {
      const k = await ctx.post('/api/sessions', { data: { name: `mc603-kid-${stamp}`, autoCommand: '', parentId: lead } });
      expect(k.status()).toBe(200);
      kid = (await k.json()).id;
      const hook = { 'X-WT-Hook-Token': readHookToken() };
      const c = await pwRequest.newContext({ baseURL: BASE });
      expect((await c.post(`/api/session/${lead}/report`, { headers: hook, data: {
        items: [{ ref: 'ado:96031', state: 'in-progress', stage: 'fixing' }], wait: { on: 'external', what: 'review' } } })).status()).toBe(200);
      expect((await c.post(`/api/session/${kid}/report`, { headers: hook, data: {
        items: [{ ref: 'ado:96032', state: 'in-progress', stage: 'merged' }], wait: { on: 'you', what: 'OK to re-run?', ref: 'ado:96032' } } })).status()).toBe(200);
      await c.dispose();
      let body = null;
      let r = null;
      for (let i = 0; i < 40; i++) {
        if (i) await sleep(300);
        const res = await ctx.get('/api/mc/sessions');
        expect(res.status()).toBe(200);
        body = await res.json();
        r = body.rows.find((x) => x.id === lead);
        if (r && r.waitsYou) break;
      }
      expect(body.complete).toBe(true);
      expect(r, 'the lead is a row').toBeTruthy();
      expect(body.rows.some((x) => x.id === kid), 'the child is no row of its own').toBe(false);
      expect(r.kids.map((x) => x.id)).toEqual([kid]);
      expect(r.waitsYou).toMatchObject({ depth: 1, sessionId: kid });
      expect(r.open).toEqual([{ stage: 'fixing', count: 1 }]);
      expect(r.finished).toMatchObject({ total: 1, merged: 1 });
      const w = body.waiting.find((x) => x.sessionId === kid);
      expect(w.mission.id).toBe(lead);
      expect(w.chain.map((x) => x.id)).toEqual([kid]);
      expect(r.suggest).toMatchObject({ key: 'ado:96031' });

      // Attach: a child is no mission's lead; a ref must be a tracker item; the lead takes one, and null detaches.
      expect((await ctx.post(`/api/mc/sessions/${kid}/attach`, { data: { ref: 'ado:96030' } })).status()).toBe(404);
      expect((await ctx.post(`/api/mc/sessions/${lead}/attach`, { data: { ref: 'not a ref' } })).status()).toBe(400);
      const ok = await ctx.post(`/api/mc/sessions/${lead}/attach`, { data: { ref: 'ado:96030' } });
      expect(ok.status()).toBe(200);
      expect((await ok.json()).item).toMatchObject({ key: 'ado:96030' });
      const after = (await (await ctx.get('/api/mc/sessions')).json()).rows.find((x) => x.id === lead);
      expect(after.item).toMatchObject({ key: 'ado:96030' });
      expect(after.suggest).toBeNull();
      expect((await ctx.post(`/api/mc/sessions/${lead}/attach`, { data: { ref: null } })).status()).toBe(200);
      const off = (await (await ctx.get('/api/mc/sessions')).json()).rows.find((x) => x.id === lead);
      expect(off.item).toBeNull();
    } finally {
      if (kid) await ctx.delete(`/api/sessions/${kid}`).catch(() => {});
      await ctx.delete(`/api/sessions/${lead}`).catch(() => {});
      await ctx.dispose();
    }
  });

  test('wiring (source gate): the home reads the efforts ONE compute, behind mcRefusal', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    const route = src.slice(src.indexOf("app.get('/api/mc/sessions'"), src.indexOf("app.post('/api/mc/sessions/:id/attach'"));
    expect(route).toContain('mcRefusal(supervisorAuthority())');
    expect(route).toContain('mcEffortsParts(v, reqUser)');
    expect(route).not.toContain('buildEfforts');
    const attach = src.slice(src.indexOf("app.post('/api/mc/sessions/:id/attach'"), src.indexOf('// --- API: #567 Mission Control: the work board'));
    expect(attach).toContain('mcRefusal(supervisorAuthority())');
    // #917 - both need the nodes, or an attached item stops following a lead through a hand-off.
    expect(route).toContain('nodes: v.nodes');
    expect(attach).toContain('mcSessionsHome.attach(mcState, id, item, v.nodes)');
  });
});
