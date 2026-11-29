// @ts-check
// #589 - GET /api/mc/home on the real server: auth, the `mc-home` capability, the shape, and a lead with a child
// that waits on the person as ONE mission whose card sits on the item it names. The rules are pinned in
// mc-home.spec.js (pure).
const fs = require('fs');
const path = require('path');
const { test, expect, request: pwRequest } = require('@playwright/test');
const { BASE, authCtx, noAuthCtx, readHookToken } = require('./test-helpers');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test.describe('#589 GET /api/mc/home', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(90000);

  test('needs auth, and the capability is advertised', async () => {
    const anon = await noAuthCtx();
    expect((await anon.get('/api/mc/home', { maxRedirects: 0 })).status()).toBe(401);
    await anon.dispose();
    const ctx = await authCtx();
    expect((await (await ctx.get('/api/version')).json()).capabilities).toContain('mc-home');
    await ctx.dispose();
  });

  test('a lead and its child are ONE mission; the child\'s wait sits on the item it names, and is in order once', async () => {
    const ctx = await authCtx();
    const stamp = Date.now();
    const made = await ctx.post('/api/sessions', { data: { name: `mc-home-lead-${stamp}`, autoCommand: '' } });
    expect(made.status()).toBe(200);
    const lead = (await made.json()).id;
    let kid = null;
    try {
      const k = await ctx.post('/api/sessions', { data: { name: `mc-home-kid-${stamp}`, autoCommand: '', parentId: lead } });
      expect(k.status()).toBe(200);
      kid = (await k.json()).id;
      const hook = { 'X-WT-Hook-Token': readHookToken() };
      const c = await pwRequest.newContext({ baseURL: BASE });
      expect((await c.post(`/api/session/${lead}/report`, { headers: hook, data: {
        items: [{ ref: 'ado:9301', state: 'in-progress', stage: 'fixing' }], wait: { on: 'external', what: 'review' } } })).status()).toBe(200);
      expect((await c.post(`/api/session/${kid}/report`, { headers: hook, data: {
        items: [{ ref: 'ado:9302', state: 'in-progress', stage: 'fixing' }], wait: { on: 'you', what: 'OK to re-run?', ref: 'ado:9302' } } })).status()).toBe(200);
      await c.dispose();
      let body = null;
      let mission = null;
      let project = null;
      for (let i = 0; i < 40; i++) {
        if (i) await sleep(300);
        const r = await ctx.get('/api/mc/home');
        expect(r.status()).toBe(200);
        body = await r.json();
        project = body.projects.find((p) => p.missions.some((m) => m.id === lead));
        mission = project ? project.missions.find((m) => m.id === lead) : null;
        if (mission && mission.owed === 1) break;
      }
      expect(Array.isArray(body.projects)).toBe(true);
      expect(Array.isArray(body.order)).toBe(true);
      expect(body.complete).toBe(true);
      expect(mission, 'the lead is a mission').toBeTruthy();
      expect(body.projects.some((p) => p.missions.some((m) => m.id === kid)), 'the child is no mission of its own').toBe(false);
      expect(mission.state).toBe('needs-you');
      const it = mission.items.find((i) => i.key === 'ado:9302');
      expect(it.cards.map((x) => [x.sessionId, x.what])).toEqual([[kid, 'OK to re-run?']]);
      expect(mission.cards).toEqual([]);
      expect(body.order.filter((id) => id === it.cards[0].id)).toHaveLength(1);
      expect(project.owed).toBeGreaterThanOrEqual(1);
    } finally {
      if (kid) await ctx.delete(`/api/sessions/${kid}`).catch(() => {});
      await ctx.delete(`/api/sessions/${lead}`).catch(() => {});
      await ctx.dispose();
    }
  });

  test('wiring (source gate): the home places the cards the efforts were built from - ONE compute, behind mcRefusal', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    const route = src.slice(src.indexOf("app.get('/api/mc/home'"), src.indexOf('// --- API: #567 Mission Control: the work board'));
    expect(route).toContain('mcRefusal(supervisorAuthority())');
    expect(route).toContain('mcEffortsParts(v, reqUser)');
    expect(route).not.toContain('mcBuildNow');
    expect(route).not.toContain('buildEfforts');
  });
});
