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
const REST_MS = 15 * 60e3; // a machine that refused a start rests this long, doubled each time
const REST_MAX_MS = 6 * 60 * 60e3;
const WAIT_MS = 4 * 60 * 60e3; // a fix waits this long for a busy landing session, then the manager hears of it
const STALE_MS = 5 * 60e3; // a session graph older than this says nothing about now
/** The gated prompt's refusals that only say "not now" (lib/safe-prompt.js). */
const BUSY = Object.freeze(['not-idle', 'busy', 'in-flight', 'typing', 'draft', 'check-in', 'compacting', 'capped', 'api-error', 'not-ready', 'handoff', 'waiting', 'restart-hold', 'usage-freeze', 'owner-wait', 'menu', 'blocked-prompt']);

/** What one mode remembers. Each has its own: a dry run did nothing, so what it noted is never read as done, and `on` finds its own again after one. */
const emptyState = () => ({ open: [], missing: {}, nudged: {}, pending: {}, queued: {}, paused: {}, requeue: [], landing: [], landers: {}, toldLander: {}, did: {}, cases: [], workers: null });

/**
 * @param {object} deps
 *   config() raw `bugDispatch`; authority() is this the server that decides; now()
 *   read: graph() {at, nodes, aliases, servers} | null, exec(server, command) {ok, stdout, why}, items(ids) {ok, byId}, qa(cfg.qa) {ok, items},
 *         machines(names) {name: {ok, why}}, accounts() [...]
 *   log(lines), save(state), load() state | null (no file yet); it throws when there is one that cannot be read: then nothing is done
 *   act: exec(server, command), prompt({server, id, text}) {delivered, why, uncertain}, start({server, name, brief, project, model}) {ok, uncertain, why},
 *        close({server, id, turnAt}) {closed, uncertain, why}, model(model, prompt) {ok, reply, why}, alert(text), frozen() - `on` mode only
 */
function createDispatcher(deps) {
  const now = deps.now || Date.now;
  let busy = false, at = 0, said = null, last = null, stopped = null, file = {}, keep = () => {};
  /** Why a whole look was not made, once per reason. */
  function note(why) { const k = why.replace(/\d+/g, ''); if (stopped !== k) deps.log([{ at: now(), act: 'hold', on: 'self', why }]); stopped = k; last = { at: now(), decisions: [], why }; }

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
    if (now() - graph.at > STALE_MS) { note(`the session list is ${Math.round((now() - graph.at) / 60e3)} minutes old: nothing is decided on it`); return null; }
    try { file = deps.load() || {}; } catch (e) { note(`its memory cannot be read (${e.message}): nothing is done until that file is repaired or removed`); return null; }
    const mem = { ...emptyState(), ...(file[cfg.mode] || {}) };
    keep = (m) => deps.save({ ...file, v: 1, [cfg.mode]: m });
    const facts = await gather(cfg, graph, mem);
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
    for (const box of [mem.nudged, mem.did, mem.queued, mem.landers, mem.toldLander]) for (const [k, v] of Object.entries(box)) if (t - (v.at || v) > KEEP_MS) delete box[k];
    keep(mem);
    stopped = null;
    last = { at: t, mode: cfg.mode, decisions: decisions.map((d) => lineOf(d, t)) };
    return { decisions, facts, mem };
  }

  /** Everything the rules read. A read that fails is a fact too: the rules start nothing on it. */
  async function gather(cfg, graph, mem) {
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
    const ids = [...new Set([...(list.ok ? list.batches.flatMap((b) => b.ids) : []), ...(qa.ok ? qa.items.map((i) => i.id) : []), ...mem.requeue.flatMap((q) => q.ids)])];
    const items = ids.length ? await deps.read.items(ids) : { ok: true, byId: {} };
    return { now: now(), at: graph.at, nodes: graph.nodes, aliases: graph.aliases || {}, servers: graph.servers, runs, list, qa, items, machines, accounts };
  }

  /** `on`: do what is new, the workers' ends before the new starts. */
  async function perform(cfg, facts, decisions, mem) {
    const act = deps.act;
    const t = facts.now;
    const manager = D.managerOf(facts.nodes, cfg);
    const log = (l) => deps.log([{ at: now(), mode: cfg.mode, ...l }]);
    const tellManager = (d, why) => { if (!mem.cases.some((c) => c.key === d.key)) mem.cases.push({ key: d.key, item: d.item, also: d.also, server: d.server, why }); };
    /** Is a usage freeze on? Asked before every act: one may begin in the middle of a tick. */
    const frozen = () => { const f = act.frozen(); if (f && !mem.froze) log({ act: 'hold', on: 'freeze', why: 'a usage freeze is on: nothing is done' }); mem.froze = f; return f; };
    // What was being done when this server stopped: it may have happened.
    for (const [key, v] of Object.entries(mem.did)) if (v.state === 'trying') { mem.did[key] = { ...v, state: 'unsure' }; tellManager({ ...v.d, key }, `the script stopped in the middle of "${v.d.act}": look whether it happened`); }
    for (const l of mem.landing) if (l.state === 'trying') { l.state = 'over'; tellManager({ ...l, key: `land|${l.key}` }, `the script stopped while it handed ${l.branch} over for landing: look whether it arrived`); }

    // How each act is done. `done`, `refused` (nothing happened), `unsure` (it may have), or `told` (it became the manager's).
    const HOW = {
      async start(d) {
        const ids = [d.item, ...d.also];
        for (const id of ids) mem.queued[`${d.server}|${id}`] = t;
        const r = await act.exec(d.server, D.startCommand(d));
        const id = D.startedIn(r.stdout, d.item);
        if (id) {
          mem.pending[d.item] = { at: now(), server: d.server, slot: d.slot };
          mem.requeue = mem.requeue.filter((q) => q.ids[0] !== d.item);
          for (const id of ids) delete mem.queued[`${d.server}|${id}`];
          delete mem.paused[d.server];
          return { state: 'done' };
        }
        const no = D.refusedIn(r.stdout) || (r.uncertain === false ? r.why : null);
        // The next line would most likely be refused there too: that machine rests, longer each time, and the list stays whole.
        const n = ((mem.paused[d.server] || {}).n || 0) + 1;
        const why = no || r.why || lastLine(r.stdout);
        mem.paused[d.server] = { n, until: t + Math.min(REST_MS * 2 ** (n - 1), REST_MAX_MS), why: why.slice(0, 160) };
        return { state: no ? 'refused' : 'unsure', why };
      },
      async close(d) {
        // The run knows the session by the id it began with. One that handed over goes on under another, and is closed first, by its own server's rules.
        if (d.liveId && d.liveId !== d.sessionId) {
          const c = await act.close({ server: d.server, id: d.liveId, turnAt: d.turnAt });
          if (!c.closed) return { state: c.uncertain ? 'unsure' : 'refused', why: c.why };
        }
        const run = facts.runs.find((r) => r.ok && r.server === d.server && r.dir === d.dir);
        const r = await act.exec(d.server, D.closeCommand({ ...d, scripts: run && run.scripts }));
        if (r.ok) return D.closedIn(r.stdout) ? { state: 'done' } : { state: 'refused', why: lastLine(r.stdout) };
        return { state: 'refused', why: r.why }; // closing twice does nothing the second time
      },
      async requeue(d) { mem.requeue.push({ ids: [d.item, ...d.also], server: d.server, at: t }); return { state: 'done' }; },
      async nudge(d) {
        const r = sent(await act.prompt({ server: d.server, id: liveId(d.sessionId), text: D.NUDGE }));
        if (r.state !== 'refused') mem.nudged[d.nudge] = now();
        return r;
      },
      async case(d) {
        const r = await act.model(cfg.model, D.casePrompt(d));
        const a = r.ok ? D.caseAnswer(d.kind, r.reply) : null;
        log({ ...lineOf(d, now()), act: 'case-answer', answer: a ? a.answer : null, why: a ? a.why : r.why || 'an answer that is not one of the allowed ones' });
        if (!a || a.answer === 'manager') { tellManager(d, a && a.why ? `${d.why} ${a.why}` : d.why); return { state: 'told' }; }
        if (a.answer === 'land') { 
          mem.landing = mem.landing.filter((l) => l.item !== d.item || l.server !== d.server); // a newer commit takes the place of one that still waits
          mem.landing.push({ key: d.key, item: d.item, also: d.also, server: d.server, branch: d.branch, sha: d.sha, base: d.base, ownPr: d.ownPr, at: t, n: 0, state: 'waits' });
          return { state: 'done' };
        }
        // The run still counts a lost worker as running: its record is closed first (the script takes a session that is gone), then it starts again.
        if (a.answer === 'requeue') { const c = await HOW.close(d); return c.state === 'done' ? HOW.requeue(d) : c; }
        return sent(await act.prompt({ server: d.server, id: liveId(d.sessionId), text: `Bug-hunt dispatcher (a script), not the owner: ${a.text}` }));
      },
    };

    let left = PER_TICK;
    const order = { case: 0, requeue: 1, close: 2, nudge: 3, start: 4 };
    for (const d of decisions.filter((x) => x.act in order).sort((a, b) => order[a.act] - order[b.act])) {
      if (left <= 0 || frozen()) break;
      const did = mem.did[d.key];
      if (did && did.state !== 'refused') continue;
      // A worker is closed only once what it leaves is written down here for the landing session, or handed to the manager.
      if (d.act === 'close' && !taken(d)) continue;
      if (d.act === 'start' && mem.paused[d.server] && t < mem.paused[d.server].until) continue; // refused a moment ago, in this tick
      left--;
      const n = ((did && did.n) || 0) + 1;
      mem.did[d.key] = { state: 'trying', at: t, n, d: { act: d.act, item: d.item, also: d.also, server: d.server } };
      keep(mem);
      let r;
      try { r = await HOW[d.act](d); } catch (e) { r = { state: 'refused', why: e.message }; }
      mem.did[d.key] = { ...mem.did[d.key], state: r.state, at: now() };
      log({ ...lineOf(d, now()), act: `did-${d.act}`, result: r.state, ...(r.why ? { why: r.why } : {}) });
      if (r.state === 'unsure') tellManager(d, `"${d.act}" was sent and not confirmed: look whether it happened${r.why ? ` (${r.why})` : ''}`);
      else if (r.state === 'refused' && n >= TRIES) { mem.did[d.key].state = 'gave-up'; tellManager(d, `"${d.act}" was refused ${n} times: ${r.why || 'no reason given'}`); }
      keep(mem);
    }
    await handOver();
    for (const d of decisions.filter((x) => x.act === 'manager')) if (!mem.did[d.key]) { mem.did[d.key] = { state: 'told', at: t, d: { act: d.act } }; tellManager(d, d.why); }
    keep(mem);
    if (!frozen()) await sendCases();

    function taken(d) {
      const first = decisions.find((x) => x.item === d.item && x.server === d.server && x.sessionId === d.sessionId && ['case', 'requeue'].includes(x.act));
      return !first || ['done', 'told', 'gave-up', 'unsure'].includes((mem.did[first.key] || {}).state);
    }

    /** The fixes that wait to be landed: each to the session that lands on its machine, or the first of them to a new one. A lander is mostly busy, and
     *  that is no refusal: the fix waits its turn here, and its worker's slot is free meanwhile. */
    async function handOver() {
      for (const l of mem.landing.filter((x) => x.state === 'waits')) {
        if (frozen()) return;
        if (!facts.servers.some((x) => x.name === l.server && x.ok) && t - l.at < WAIT_MS) continue; // is one running there? not known now
        const lander = D.landerOf(facts.nodes, l.server, manager);
        if (!lander && mem.landers[l.server] && t - mem.landers[l.server] < D.PENDING_MS) continue; // one was started a moment ago
        if (lander && (lander.status !== 'idle' || told(lander)) && t - l.at < WAIT_MS) continue;
        l.state = 'trying'; l.n++;
        keep(mem);
        let r;
        try {
          if (lander) { r = sent(await act.prompt({ server: lander.server, id: lander.id, text: D.landText(l) })); if (r.state === 'done') mem.toldLander[lander.id] = now(); } else {
            const s = await act.start({ server: l.server, name: `${l.item} - ${D.LANDER_NAME} (${l.server})`, brief: D.landBrief(l), project: cfg.project, model: cfg.model });
            r = s.ok ? { state: 'done' } : { state: s.uncertain ? 'unsure' : 'refused', why: s.why };
            if (r.state !== 'refused') mem.landers[l.server] = t;
          }
        } catch (e) { r = { state: 'refused', why: e.message }; }
        log({ act: 'did-land', item: l.item, also: l.also, server: l.server, branch: l.branch, sha: l.sha, on: lander ? 'the landing session' : 'a new landing session', result: r.state, ...(r.why ? { why: r.why } : {}) });
        const over = r.state === 'refused' && (BUSY.includes(r.why) ? t - l.at >= WAIT_MS : l.n >= TRIES);
        if (r.state === 'refused' && BUSY.includes(r.why)) l.n--;
        l.state = r.state === 'refused' && !over ? 'waits' : 'over';
        if (over || r.state === 'unsure') tellManager({ ...l, key: `land|${l.key}` }, `${l.branch} at ${l.sha} is to be landed and ${r.state === 'unsure' ? 'the hand-over was not confirmed' : `could not be handed over (${r.why})`}`);
        keep(mem);
      }
      mem.landing = mem.landing.filter((l) => l.state === 'waits');
    }
    /** Was [lander] given something that its row does not show yet? The next one would be typed on top of it. */
    function told(lander) { return mem.toldLander[lander.id] > (facts.at || 0); }

    async function sendCases() {
      if (!mem.cases.length) return;
      const m = D.managerText(mem.cases, TEXT_MAX - 40); // room for the tag the prompt is typed under
      const r = manager ? await act.prompt({ server: manager.server, id: manager.id, text: m.text }) : { why: 'no manager session is running' };
      if (r.delivered || r.uncertain || r.mayHaveLanded) { log({ act: 'told-manager', n: m.n, items: mem.cases.slice(0, m.n).map((c) => c.item) }); mem.cases.splice(0, m.n); mem.unheard = null; mem.alerted = false; return; }
      mem.unheard = mem.unheard || t;
      if (t - mem.unheard >= UNHEARD_MS && !mem.alerted) { mem.alerted = true; await act.alert(`The bug-hunt dispatcher has ${mem.cases.length} question(s) for its manager and cannot reach it (${r.why || 'no answer'}).`); }
    }

    function liveId(id) { return facts.nodes.some((n) => n.id === id) ? id : facts.aliases[id]; }
    function sent(r) { return r.delivered ? { state: 'done' } : r.uncertain || r.mayHaveLanded ? { state: 'unsure', why: r.why } : { state: 'refused', why: r.why }; }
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

module.exports = { createDispatcher, TRIES, PER_TICK, UNHEARD_MS };
