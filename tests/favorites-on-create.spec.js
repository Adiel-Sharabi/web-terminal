// @ts-check
// #595 - a session a PERSON starts is pinned to the favorites by default. The companion sends
// `favorite: true` on POST /api/sessions; the server pins the new session through setFavorite (the
// one write path, timestamp rank) and echoes `favorite` + `favoriteRank`. An agent's call sends
// nothing, so automation (children, hand-off successors, bug-hunter workers) is never pinned.
const { test, expect } = require('@playwright/test');
const { authCtx } = require('./test-helpers');

/** Unique per call: a same name + folder inside 2 s is a 409 (the dedup window). */
let seq = 0;
const nameOf = (tag) => `fav-create-${tag}-${Date.now()}-${++seq}`;

test.describe('#595 POST /api/sessions favorite', () => {
  /** @type {string[]} */
  const made = [];
  /** @type {import('@playwright/test').APIRequestContext} */
  let ctx;
  test.beforeAll(async () => { ctx = await authCtx(); });
  test.afterAll(async () => {
    for (const id of made) { try { await ctx.delete(`/api/sessions/${id}`); } catch {} }
    await ctx.dispose();
  });

  async function create(tag, extra = {}) {
    const r = await ctx.post('/api/sessions', { data: { name: nameOf(tag), ...extra } });
    const j = await r.json();
    if (j.id) made.push(j.id);
    return { status: r.status(), body: j };
  }
  const favOf = async (id) => (await ctx.get(`/api/sessions/${id}/favorite`)).json();

  test('favorite:true pins the new session, echoes it, and the list agrees', async () => {
    const { status, body } = await create('on', { favorite: true });
    expect(status).toBe(200);
    expect(body.favorite).toBe(true);
    expect(body.favoriteRank).toBeLessThan(0);
    // The one store: the per-session route and both lists read the same map.
    expect(await favOf(body.id)).toEqual({ id: body.id, favorite: true, favoriteRank: body.favoriteRank });
    const row = (await (await ctx.get('/api/sessions')).json()).find((s) => s.id === body.id);
    expect(row.favorite).toBe(true);
    expect(row.favoriteRank).toBe(body.favoriteRank);
  });

  test('no favorite field (an agent-started session) is never pinned, and the answer says so', async () => {
    const { status, body } = await create('off');
    expect(status).toBe(200);
    expect(body.favorite).toBe(false);
    expect(body.favoriteRank).toBeNull();
    expect(await favOf(body.id)).toEqual({ id: body.id, favorite: false, favoriteRank: null });
  });

  test('anything but the boolean true is ignored: the session is created, not pinned', async () => {
    for (const bad of [false, 'true', 1, 'yes', null, {}, []]) {
      const { status, body } = await create('bad', { favorite: bad });
      expect(status, `favorite=${JSON.stringify(bad)}`).toBe(200);
      expect(body.favorite, `favorite=${JSON.stringify(bad)}`).toBe(false);
      expect((await favOf(body.id)).favorite, `favorite=${JSON.stringify(bad)}`).toBe(false);
    }
  });

  test('pins rank by when they were made (the timestamp rank), so the newest sits FIRST (#714)', async () => {
    const a = await create('rank-a', { favorite: true });
    const b = await create('rank-b', { favorite: true });
    expect(b.body.favoriteRank).toBeLessThan(a.body.favoriteRank); // #714: the newer pin is first
  });
});
