'use strict';
// --- #1021 step 2: the bug-hunt dispatcher, ONE TICK --------------------------------------------
//
// lib/bug-dispatch.js decides; this reads the facts, writes the log and, in `on` mode only, acts. Every way to the outside is a
// function handed in (server.js), so the promise of each mode is visible in one place:
//
//   off  tick() reads the config and returns. No file, no request, no memory kept.
//   dry  reads the facts and writes the log. `deps.act` is never touched: no session is started or closed, nothing is typed, no
//        model is called (tests/bug-dispatch.spec.js runs it with an `act` that throws on any use).
//   on   acts, each decision once: it is written down BEFORE it is done, so a crash in the middle is a case for the manager and
//        never a second start.
const D = require('./bug-dispatch');

const TRIES = 3; // a refusal (nothing happened) is tried again on later ticks, this often
const PER_TICK = 4; // things done in one tick
const UNHEARD_MS = 60 * 60e3; // the manager could not be told for this long: the owner is
const KEEP_MS = 14 * 24 * 60 * 60e3;
const TEXT_MAX = 511;

const emptyState = (mode) => ({ v: 1, mode, open: [], missing: {}, nudged: {}, pending: {}, requeue: [], did: {}, cases: [], workers: null });

/**
 * @param {object} deps
 *   config() raw `bugDispatch`; authority() is this the server that decides; now()
 *   read: graph() {at, nodes, aliases, servers} | null, exec(server, command) {ok, stdout, why}, items(ids) {ok, byId}, qa(cfg.qa) {ok, items},
 *         machines(names) {name: {ok, why}}, accounts() [...]
 *   log(lines), load() state | null, save(state)
 *   act: exec(server, command), prompt({server, id, text}) {delivered, why, uncertain}, start({server, name, brief, project, model}) {ok, uncertain, why},
 *        model(model, prompt) {ok, reply, why}, alert(text), frozen() - `on` mode only
 */
function createDispatcher(deps) {
  const now = deps.now || Date.now;
  let busy = false, at = 0, said = null, last = null;

  async function tick({ force = false } = {}) {
    const cfg = D.configOf(deps.config());
    if (cfg.mode === 'off') {
      if (cfg.why && said !== cfg.why) console.error(`[bug-dispatch] off: ${cfg.why}`);
      said = cfg.why; last = null; at = 0;
      return null;
    }
    said = null;
    if (busy || !deps.authority() || (!force && now() - at < cfg.everyMs)) return null;
    busy = true; at = now();
    try { return await run(cfg); } catch (e) { console.error(`[bug-dispatch] ${e.message}`); return null; } finally { busy = false; }
  }

  async function run(cfg) {
    const graph = deps.read.graph();
    if (!graph) return null; // no scan yet: nothing is known
    const saved = deps.load();
    // A dry run did nothing, so what it noted is never read as done.
    const mem = saved && saved.v === 1 && saved.mode === cfg.mode ? { ...emptyState(cfg.mode), ...saved } : emptyState(cfg.mode);
    const facts = await gather(cfg, graph);
    const t = facts.now;
    mem.missing = D.missingNow(facts, mem.missing);
    const real = D.realEvents(facts.runs, mem.workers);
    mem.workers = real.seen;
    for (const [id, p] of Object.entries(mem.pending)) if (t - p.at >= D.PENDING_MS) delete mem.pending[id];
    mem.requeue = mem.requeue.filter((q) => !facts.runs.some((r) => r.ok && r.workers.some((w) => D.isLive(w) && w.item === q.ids[0] && w.startedAt > q.at)));
    const decisions = D.decide(facts, cfg, mem);
    const was = new Set(mem.open);
    const lines = [...real.events.map((e) => ({ ...e, at: t, realAt: e.at })), ...decisions.filter((d) => !was.has(d.key)).map((d) => lineOf(d, t))];
    if (lines.length) deps.log(lines.map((l) => ({ mode: cfg.mode, ...l })));
    mem.open = decisions.map((d) => d.key);
    if (cfg.mode === 'on') await perform(cfg, facts, decisions, mem);
    else for (const d of decisions) if (d.act === 'nudge') mem.nudged[d.nudge] = mem.nudged[d.nudge] || t; // so a worker still idle later shows as stuck, as it would
    for (const box of [mem.nudged, mem.did]) for (const [k, v] of Object.entries(box)) if (t - (v.at || v) > KEEP_MS) delete box[k];
    deps.save(mem);
    last = { at: t, mode: cfg.mode, decisions: decisions.map((d) => lineOf(d, t)) };
    return { decisions, facts, mem };
  }

  /** Everything the rules read. A read that fails is a fact too: the rules start nothing on it. */
  async function gather(cfg, graph) {
    const text = async (server, command) => { const r = await deps.read.exec(server, command); return r.ok ? { ok: true, stdout: r.stdout } : { ok: false, why: r.why || 'no answer' }; };
    const runs = await Promise.all(cfg.runs.map(async (r) => {
      const a = await text(r.server, D.readRunCommand(r.dir));
      if (!a.ok) return { ok: false, server: r.server, dir: r.dir, why: a.why };
      const run = D.runOf(a.stdout, r);
      const live = run.ok ? run.workers.filter(D.isLive) : [];
      if (!live.length) return run;
      const s = await text(r.server, D.readStatusCommand(r.dir, live.map((w) => w.item)));
      if (!s.ok) return { ok: false, server: r.server, dir: r.dir, why: `its workers' status files: ${s.why}` };
      const texts = D.splitStatus(s.stdout);
      for (const w of live) {
        const st = D.statusOf(texts[w.item], w.item);
        // The file of an earlier attempt says nothing about this one.
        w.status = st && !(st.updated !== null && w.startedAt !== null && st.updated < w.startedAt) ? st : null;
      }
      return run;
    }));
    const [q, qa, machines, accounts] = await Promise.all([text(cfg.queue.server, D.readFileCommand(cfg.queue.file)), deps.read.qa(cfg.qa),
      deps.read.machines(cfg.runs.map((r) => r.server)), deps.read.accounts()]);
    const list = q.ok ? D.parseQueue(q.stdout, cfg.queue.section) : { ok: false, why: q.why };
    const ids = [...new Set([...(list.ok ? list.batches.flatMap((b) => b.ids) : []), ...(qa.ok ? qa.items.map((i) => i.id) : [])])];
    const items = ids.length ? await deps.read.items(ids) : { ok: true, byId: {} };
    return { now: now(), nodes: graph.nodes, aliases: graph.aliases || {}, servers: graph.servers, runs, list, qa, items, machines, accounts };
  }

  /** `on`: do what is new, the workers' ends before the new starts. */
  async function perform(cfg, facts, decisions, mem) {
    const act = deps.act;
    const t = facts.now;
    const manager = D.managerOf(facts.nodes, cfg);
    const note = (d, result, why) => deps.log([{ ...lineOf(d, now()), mode: cfg.mode, act: `did-${d.act}`, result, ...(why ? { why } : {}) }]);
    const tellManager = (d, why) => { if (!mem.cases.some((c) => c.key === d.key)) mem.cases.push({ key: d.key, item: d.item, also: d.also, server: d.server, why, at: t, status: d.status || null }); };
    // What was being done when this server stopped: it may have happened.
    for (const [key, v] of Object.entries(mem.did)) if (v.state === 'trying') { mem.did[key] = { ...v, state: 'unsure' }; tellManager({ ...v.d, key }, `the script stopped in the middle of "${v.d.act}": look whether it happened`); }
    if (act.frozen()) { deps.log([{ at: t, mode: cfg.mode, act: 'hold', on: 'freeze', why: 'a usage freeze is on: nothing is done' }].filter(() => mem.froze !== true)); mem.froze = true; return; }
    mem.froze = false;

    // How each act is done. `done`, `refused` (nothing happened), `unsure` (it may have), or `told` (it became the manager's).
    const HOW = {
      async start(d) {
        const r = await act.exec(d.server, D.startCommand(d));
        const id = r.ok ? D.startedIn(r.stdout, d.item) : null;
        if (!id) return r.ok ? { state: 'refused', why: lastLine(r.stdout) } : { state: r.uncertain === false ? 'refused' : 'unsure', why: r.why };
        mem.pending[d.item] = { at: now(), server: d.server, slot: d.slot };
        mem.requeue = mem.requeue.filter((q) => q.ids[0] !== d.item);
        return { state: 'done' };
      },
      async close(d) {
        const run = facts.runs.find((r) => r.ok && r.server === d.server && r.dir === d.dir);
        const r = await act.exec(d.server, D.closeCommand({ ...d, scripts: run && run.scripts }));
        if (r.ok) return D.closedIn(r.stdout) ? { state: 'done' } : { state: 'refused', why: lastLine(r.stdout) };
        return { state: 'refused', why: r.why }; // closing twice does nothing the second time
      },
      async land(d) { // what a case answered `land` does
        const lander = D.landerOf(facts.nodes, d.server, manager);
        if (lander) return sent(await act.prompt({ server: lander.server, id: lander.id, text: D.landText(d) }));
        const r = await act.start({ server: d.server, name: `${d.item} - ${D.LANDER_NAME} (${d.server})`, brief: D.landBrief(d), project: cfg.project, model: cfg.model });
        return r.ok ? { state: 'done' } : { state: r.uncertain ? 'unsure' : 'refused', why: r.why };
      },
      async requeue(d) { mem.requeue.push({ ids: [d.item, ...d.also], at: t }); return { state: 'done' }; },
      async nudge(d) {
        const r = sent(await act.prompt({ server: d.server, id: liveId(d.sessionId), text: D.NUDGE }));
        if (r.state !== 'refused') mem.nudged[d.nudge] = now();
        return r;
      },
      async case(d) {
        const r = await act.model(cfg.model, D.casePrompt(d));
        const a = r.ok ? D.caseAnswer(d.kind, r.reply) : null;
        deps.log([{ ...lineOf(d, now()), mode: cfg.mode, act: 'case-answer', kind: d.kind, answer: a ? a.answer : null, why: a ? a.why : r.why || 'an answer that is not one of the allowed ones' }]);
        if (!a || a.answer === 'manager') { tellManager(d, a && a.why ? `${d.why} ${a.why}` : d.why); return { state: 'told' }; }
        if (a.answer === 'land') return HOW.land(d);
        // The run still counts a lost worker as running: its record is closed first (the script takes a session that is gone), then it starts again.
        if (a.answer === 'requeue') { const c = await HOW.close(d); return c.state === 'done' ? HOW.requeue(d) : c; }
        return sent(await act.prompt({ server: d.server, id: liveId(d.sessionId), text: `Bug-hunt dispatcher (a script), not the owner: ${a.text}` }));
      },
    };

    let left = PER_TICK;
    const order = { case: 0, requeue: 1, close: 2, nudge: 3, start: 4 };
    for (const d of decisions.filter((x) => x.act in order).sort((a, b) => order[a.act] - order[b.act])) {
      if (left <= 0) break;
      const did = mem.did[d.key];
      if (did && did.state !== 'refused') continue;
      // A worker is closed only once what it leaves has been taken over: sent to the lander, or handed to the manager.
      if (d.act === 'close' && !taken(d, decisions, mem)) continue;
      left--;
      mem.did[d.key] = { state: 'trying', at: t, n: ((did && did.n) || 0) + 1, d: { act: d.act, item: d.item, also: d.also, server: d.server } };
      deps.save(mem);
      let r;
      try { r = await HOW[d.act](d); } catch (e) { r = { state: 'refused', why: e.message }; }
      const n = mem.did[d.key].n;
      mem.did[d.key] = { ...mem.did[d.key], state: r.state, at: now() };
      note(d, r.state, r.why);
      if (r.state === 'unsure') tellManager(d, `"${d.act}" was sent and not confirmed: look whether it happened${r.why ? ` (${r.why})` : ''}`);
      else if (r.state === 'refused' && n >= TRIES) { mem.did[d.key].state = 'gave-up'; tellManager(d, `"${d.act}" was refused ${n} times: ${r.why || 'no reason given'}`); }
      deps.save(mem);
    }
    for (const d of decisions.filter((x) => x.act === 'manager')) if (!mem.did[d.key]) { mem.did[d.key] = { state: 'told', at: t, d: { act: d.act } }; tellManager(d, d.why); }
    await sendCases();

    function taken(d, all, m) {
      const same = (x) => x.item === d.item && x.server === d.server && x.sessionId === d.sessionId && ['case', 'requeue'].includes(x.act);
      const first = all.find(same);
      return !first || ['done', 'told', 'gave-up', 'unsure'].includes((m.did[first.key] || {}).state);
    }

    async function sendCases() {
      if (!mem.cases.length) return;
      const m = D.managerText(mem.cases, TEXT_MAX - 40); // room for the tag the prompt is typed under
      const r = manager ? await act.prompt({ server: manager.server, id: manager.id, text: m.text }) : { why: 'no manager session is running' };
      if (r.delivered || r.uncertain) { deps.log([{ at: now(), mode: cfg.mode, act: 'told-manager', n: m.n, items: mem.cases.slice(0, m.n).map((c) => c.item) }]); mem.cases.splice(0, m.n); mem.unheard = null; mem.alerted = false; return; }
      mem.unheard = mem.unheard || t;
      if (t - mem.unheard >= UNHEARD_MS && !mem.alerted) { mem.alerted = true; await act.alert(`The bug-hunt dispatcher has ${mem.cases.length} question(s) for its manager and cannot reach it (${r.why || 'no answer'}).`); }
    }

    function liveId(id) { return facts.nodes.some((n) => n.id === id) ? id : facts.aliases[id]; }
    function sent(r) { return r.delivered ? { state: 'done' } : r.uncertain ? { state: 'unsure' } : { state: 'refused', why: r.why }; }
  }

  return { tick, last: () => last };
}

const lastLine = (s) => String(s || '').trim().split(/\r?\n/).pop().slice(0, 200) || 'it said nothing';

/** A decision as the log keeps it: what, on what, why. */
function lineOf(d, at) {
  const { act, key, item, also, server, slot, sessionId, kind, on, source, branch, sha, base, ownPr, why, status, asks } = d;
  const o = { at, act, key, item, also: also && also.length ? also : undefined, server, slot, sessionId, kind, on, source, branch, sha, base, ownPr, why, asks,
    ...(status ? { outcome: status.outcome || undefined, note: (status.note || '').slice(0, 600) || undefined, phase: status.phase || undefined } : {}) };
  for (const k of Object.keys(o)) if (o[k] === undefined || o[k] === null) delete o[k];
  return o;
}

module.exports = { createDispatcher, emptyState, TRIES, PER_TICK, UNHEARD_MS };
