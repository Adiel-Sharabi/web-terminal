// @ts-check
// #506 - the Answer now / My to-do routes on the real server: GET /api/mc/now, POST
// /api/mc/todo, POST /api/mc/todo/:id and POST /api/mc/later, with auth on each. The rules
// (rank, why, which cards, what each action may do) are pinned in mc-needs.spec.js.
//
// The session here is a plain shell, so the gated prompt refuses the park message
// (`no-agent`): that is what lets this spec prove the message is ATTEMPTED once, recorded,
// and never sent again by itself. Delivery to a real claude session (ONE user turn in its
// transcript) is proven on the rig (scripts/rig), never here.
const fs = require('fs');
const path = require('path');
const { test, expect, request: pwRequest } = require('@playwright/test');
const { BASE, authCtx, noAuthCtx, readHookToken } = require('./test-helpers');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function report(id, body) {
  const c = await pwRequest.newContext({ baseURL: BASE });
  const r = await c.post(`/api/session/${id}/report`, { data: body, headers: { 'X-WT-Hook-Token': readHookToken() } });
  expect(r.status()).toBe(200);
  await c.dispose();
}

/** GET /api/mc/now until [pred] holds (the view is cached 3 s). */
async function nowUntil(ctx, pred) {
  let body = null;
  for (let i = 0; i < 40; i++) {
    if (i) await sleep(300);
    const r = await ctx.get('/api/mc/now');
    expect(r.status()).toBe(200);
    body = await r.json();
    if (pred(body)) return body;
  }
  return body;
}

test.describe('#506 Answer now / My to-do routes', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(90000);

  test('every new route needs auth', async () => {
    const ctx = await noAuthCtx();
    expect((await ctx.get('/api/mc/now', { maxRedirects: 0 })).status()).toBe(401);
    for (const url of ['/api/mc/todo', '/api/mc/todo/t-0123456789abcdef', '/api/mc/later', '/api/mc/later/cancel']) {
      expect((await ctx.post(url, { data: {}, maxRedirects: 0 })).status(), url).toBe(401);
    }
    await ctx.dispose();
  });

  test('a reported wait is an Answer-now card; To my to-do moves it, the park is tried ONCE; done, reopen, back, later', async () => {
    const ctx = await authCtx();
    const made = await ctx.post('/api/sessions', { data: { name: `mc-needs-${Date.now()}`, autoCommand: '' } });
    expect(made.status()).toBe(200);
    const id = (await made.json()).id;
    try {
      await report(id, { headline: 'h', items: [{ ref: 'ado:4711', title: 'Try the build', state: 'in-progress' }], wait: { on: 'you', what: 'try the build on the desk', ref: 'ado:4711' } });
      let body = await nowUntil(ctx, (b) => b.answerNow.some((c) => c.sessionId === id));
      expect(Object.keys(body).sort()).toEqual(['actions', 'answerNow', 'generatedAt', 'laters', 'lines', 'moving', 'projects', 'todo']);
      const card = body.answerNow.find((c) => c.sessionId === id);
      // #541: the wait names its item ("ref"), through the real report route and validator.
      expect(card).toMatchObject({ kind: 'wait', subjectKey: 'ado:4711', ref: 'ado:4711', title: 'Try the build', what: 'try the build on the desk', hasQuestion: false, decision: null,
        why: { blocks: 1, subjects: ['ado:4711'], text: 'blocks this session and 1 work item' } });
      expect(card.id).toMatch(new RegExp(`\\|${id}\\|wait:\\d+$`));
      expect(Number.isInteger(card.rank) && card.rank >= 1).toBe(true);
      expect(Number.isFinite(body.moving.total)).toBe(true);

      // Bad input is refused with the reason; a card that is not pending is 404.
      expect((await ctx.post('/api/mc/todo', { data: { cardId: '' } })).status()).toBe(400);
      expect((await ctx.post('/api/mc/todo', { data: { cardId: 'alpha|nope|wait:1' } })).status()).toBe(404);
      expect((await ctx.post('/api/mc/later', { data: { cardId: card.id, hours: 0 } })).status()).toBe(400);
      expect((await ctx.post('/api/mc/later', { data: { cardId: 'alpha|nope|wait:1', hours: 1 } })).status()).toBe(404);
      expect((await ctx.post('/api/mc/todo/t-0123456789abcdef', { data: { action: 'done' } })).status()).toBe(404);
      expect((await ctx.post('/api/mc/todo/not-an-id', { data: { action: 'done' } })).status()).toBe(404);

      // To my to-do: recorded, and the park message tried (a plain shell refuses it: no-agent).
      const first = await ctx.post('/api/mc/todo', { data: { cardId: card.id, text: 'try it at the desk' } });
      expect(first.status()).toBe(200);
      const f = await first.json();
      expect(f.parked).toEqual({ delivered: false, refused: 'no-agent', reason: 'no agent runs in it' });
      expect(f.todo).toMatchObject({ cardId: card.id, ref: 'ado:4711', text: 'try it at the desk', sessionId: id, doneAt: null,
        park: { state: 'refused', refused: 'no-agent' } });
      const todoId = f.todo.id;
      expect(todoId).toMatch(/^t-[0-9a-f]{16}$/);

      // Pressed again: the same to-do, and nothing sent again (its park time is unchanged).
      await sleep(20);
      const again = await (await ctx.post('/api/mc/todo', { data: { cardId: card.id } })).json();
      expect(again.todo.id).toBe(todoId);
      expect(again.parked).toMatchObject({ already: true, refused: 'no-agent' });
      expect(again.todo.park.at).toBe(f.todo.park.at);

      // It left Answer now and is on My to-do.
      body = await (await ctx.get('/api/mc/now')).json();
      expect(body.answerNow.some((c) => c.id === card.id)).toBe(false);
      expect(body.todo.map((t) => t.id)).toContain(todoId);

      // A refused park is retried only when the person asks.
      const retry = await (await ctx.post(`/api/mc/todo/${todoId}`, { data: { action: 'park' } })).json();
      expect(retry.parked).toMatchObject({ delivered: false, refused: 'no-agent' });
      expect(retry.todo.park.at).toBeGreaterThan(f.todo.park.at);

      // Done, reopen; an unknown action is 400.
      expect((await ctx.post(`/api/mc/todo/${todoId}`, { data: { action: 'nope' } })).status()).toBe(400);
      const firstDoneAt = (await (await ctx.post(`/api/mc/todo/${todoId}`, { data: { action: 'done' } })).json()).todo.doneAt;
      expect(firstDoneAt).toBeGreaterThan(0);
      // #711: a second Done is a success that changes nothing (same doneAt), not "already done".
      const secondDone = await ctx.post(`/api/mc/todo/${todoId}`, { data: { action: 'done' } });
      expect(secondDone.status()).toBe(200);
      expect((await secondDone.json()).todo.doneAt).toBe(firstDoneAt);
      expect((await (await ctx.post(`/api/mc/todo/${todoId}`, { data: { action: 'reopen' } })).json()).todo.doneAt).toBe(null);

      // Back to Answer now: the card is there again; moving it once more sends nothing new.
      expect((await ctx.post(`/api/mc/todo/${todoId}`, { data: { action: 'back' } })).status()).toBe(200);
      body = await (await ctx.get('/api/mc/now')).json();
      expect(body.answerNow.some((c) => c.id === card.id)).toBe(true);
      expect(body.todo.some((t) => t.id === todoId)).toBe(false);
      const third = await (await ctx.post('/api/mc/todo', { data: { cardId: card.id } })).json();
      expect(third.todo.id).toBe(todoId);
      expect(third.parked.already).toBe(true);
      expect(third.todo.park.at).toBe(retry.todo.park.at);
      expect((await ctx.post(`/api/mc/todo/${todoId}`, { data: { action: 'back' } })).status()).toBe(200);
      // #711: and a second Send back is no "no such to-do".
      expect((await ctx.post(`/api/mc/todo/${todoId}`, { data: { action: 'back' } })).status()).toBe(200);

      // Later: hidden for the hours asked.
      const later = await ctx.post('/api/mc/later', { data: { cardId: card.id, hours: 2 } });
      expect(later.status()).toBe(200);
      const l = await later.json();
      expect(l.until - l.generatedAt).toBe(2 * 60 * 60 * 1000);
      body = await (await ctx.get('/api/mc/now')).json();
      expect(body.answerNow.some((c) => c.id === card.id)).toBe(false);
      expect(body.todo.some((t) => t.id === todoId)).toBe(false);
      // #724: the Later running is reported with its card, so any device draws its row.
      expect(body.laters.map((x) => [x.cardId, x.until, x.card.id])).toEqual([[card.id, l.until, card.id]]);

      // #712: bring it back now; a second cancel is a success that says nothing was running.
      expect((await ctx.post('/api/mc/later/cancel', { data: {} })).status()).toBe(400);
      const c1 = await ctx.post('/api/mc/later/cancel', { data: { cardId: card.id } });
      expect(c1.status()).toBe(200);
      expect((await c1.json()).cancelled).toBe(true);
      body = await (await ctx.get('/api/mc/now')).json();
      expect(body.answerNow.some((c) => c.id === card.id)).toBe(true);
      expect(body.laters).toEqual([]);
      expect((await (await ctx.post('/api/mc/later/cancel', { data: { cardId: card.id } })).json()).cancelled).toBe(false);
      expect((await ctx.post('/api/mc/later', { data: { cardId: card.id, hours: 2 } })).status()).toBe(200);

      // A new wait of the same session is a new card: neither the later nor the old to-do hides it.
      await report(id, { headline: 'h', wait: { on: 'you', what: 'and now this' } });
      body = await nowUntil(ctx, (b) => b.answerNow.some((c) => c.sessionId === id && c.what === 'and now this'));
      expect(body.answerNow.find((c) => c.sessionId === id).id).not.toBe(card.id);
    } finally {
      await ctx.delete(`/api/sessions/${id}`).catch(() => {});
      await ctx.dispose();
    }
  });

  test('a to-do that cannot be written to disk is refused (500) and nothing is recorded or sent', async () => {
    const STATE = process.env.WT_MC_STATE_FILE || path.join(__dirname, '..', 'mc-state.test.json');
    const ctx = await authCtx();
    const made = await ctx.post('/api/sessions', { data: { name: `mc-needs-w-${Date.now()}`, autoCommand: '' } });
    const id = (await made.json()).id;
    const aside = `${STATE}.aside-${Date.now()}`;
    let blocked = false;
    try {
      await report(id, { headline: 'h', items: [{ ref: 'ado:4712', state: 'in-progress' }], wait: { on: 'you', what: 'flash the board' } });
      const body = await nowUntil(ctx, (b) => b.answerNow.some((c) => c.sessionId === id));
      const card = body.answerNow.find((c) => c.sessionId === id);
      // A directory where the state file goes: the write (tmp + rename onto it) fails.
      if (fs.existsSync(STATE)) fs.renameSync(STATE, aside);
      fs.mkdirSync(STATE);
      blocked = true;
      const r = await ctx.post('/api/mc/todo', { data: { cardId: card.id } });
      expect(r.status()).toBe(500);
      expect((await r.json()).error).toBe('could not record the to-do');
      const after = await (await ctx.get('/api/mc/now')).json();
      expect(after.answerNow.some((c) => c.id === card.id)).toBe(true);
      expect(after.todo.some((t) => t.cardId === card.id)).toBe(false);
      expect((await ctx.post('/api/mc/later', { data: { cardId: card.id, hours: 1 } })).status()).toBe(200);
      // Writable again: the same card is recorded and its park tried, as the first time.
      fs.rmdirSync(STATE);
      if (fs.existsSync(aside)) fs.renameSync(aside, STATE);
      blocked = false;
      const ok = await (await ctx.post('/api/mc/todo', { data: { cardId: card.id } })).json();
      expect(ok.parked).toMatchObject({ delivered: false, refused: 'no-agent' });
      expect(ok.parked.already).toBeUndefined();
    } finally {
      if (blocked) {
        try { fs.rmdirSync(STATE); } catch { /* not there */ }
        if (fs.existsSync(aside)) fs.renameSync(aside, STATE);
      }
      try { fs.rmSync(`${STATE}.tmp`, { force: true }); } catch { /* best effort */ }
      await ctx.delete(`/api/sessions/${id}`).catch(() => {});
      await ctx.dispose();
    }
  });
});
