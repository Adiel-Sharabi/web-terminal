'use strict';
// #512 - Mission Control's "Start work": what a start request means, what the started
// session is called and told, and which machine to suggest.
//
// POST /api/mc/start creates the session through the ordinary create path (this server's
// own POST /api/sessions logic, or that route on a peer with the stored cluster token);
// this module only decides WHAT to create. GET /api/mc/machines ranks the cluster's
// machines from the cluster view the authority already holds. The binding the start
// records is lib/mc-binding.js. docs/mission-control.md "Start work" is the contract.
//
// Pure: the server passes the config, the tracker titles and the cluster view.
const { MAX_SUBJECTS } = require('./mc-binding');
const mcLines = require('./mc-lines');
const { DUET_START_WORDS } = require('./user-turn');
const { withItem, itemOfReport } = require('./session-name');
const { isSupervisor } = require('./mc-subjects');
const { buildTree } = require('./mc-tree');

/** A session id as POST /api/sessions takes `parentId` (lib/spawn-reaper.js parentIdOf). */
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What a session started here runs, unless config `mc.startCommand` says otherwise: the
 *  supervisor dispatcher's default (lib/supervisor-cases.js), the agent the owner runs. */
const DEFAULT_START_COMMAND = 'claude --dangerously-skip-permissions';
const NAME_MAX = 100;
// #650 - the brief (or, with no work item and no hunt, the task itself) is the person's words. It rides in
// the launch command when it fits there whole; else it comes back as `firstPrompt` for the app to paste.
// Bounded by the route's 16 kB body, far below the app's compose cap.
const BRIEF_MAX = 8000;
/** A caller that cannot paste (an older companion, a script) keeps the old rule: a brief that does not
 *  ride in the launch command whole is REFUSED, never silently dropped from it. */
const BRIEF_MAX_NO_PASTE = 500;
const { safeText, droppedChars, briefRefusal } = require('./shell-text');
const { parseModel, applyModel, modelOf } = require('./model-flag');
const { AUTO_COMMAND_MAX } = require('./auto-command'); // POST /api/sessions refuses a longer command
/** Project ids named in a refusal, at most: wt-mcp shows 400 characters of it. */
const PROJECTS_NAMED = 8;
const GOAL_MAX = 300; // lib/spawn-store.js goalOf

/** config `mc.startCommand`: a plain command line (letters, digits, space and `.:/\=_-`
 *  only - it is typed into a shell with the brief appended), else the default. */
function startCommand(mcCfg) {
  const c = mcCfg && typeof mcCfg.startCommand === 'string' ? mcCfg.startCommand.trim() : '';
  return c && c.length <= 200 && /^[\w .:/\\=-]+$/.test(c) ? c : DEFAULT_START_COMMAND;
}

/** #763 - the launch command of a start that asks for [model] (null: none): `{command}`, or `{error}`. The config's own model is never
 *  overridden: a start that asks for another one is refused, not run on a model its caller did not choose. */
function startCommandFor(mcCfg, model = null) {
  const base = startCommand(mcCfg);
  if (!model) return { command: base };
  const own = modelOf(base);
  if (own && own !== model) return { error: `this server starts every session with model ${own} (config mc.startCommand): ask without a model` };
  const r = applyModel(base, model);
  return r.error ? { error: r.error } : { command: r.cmd };
}

/** The ids a request may name, for the refusal of one that names none of them: a caller that may not read
 *  /api/mc/projects (the Duet bridge) has no other way to learn them. Ids only (lib/projects.js ID_RE), never names. */
function projectIds(projects) {
  if (!projects.length) return '. No project is configured';
  const more = projects.length - PROJECTS_NAMED;
  return `. The ids are: ${projects.slice(0, PROJECTS_NAMED).map((p) => p.id).join(', ')}${more > 0 ? `, and ${more} more` : ''}`;
}

/** The body of POST /api/mc/start, read against the configured projects (lib/projects.js
 *  validateProjects' list). `{value}` or `{error}` (a 400 in words meant for a person).
 *  `parseRef` is lib/tracker-meta.js's: a bare `#N` is qualified with the project's first
 *  repo; one the project cannot qualify is refused, never guessed. */
function parseStart(body, { projects, parseRef, lines = [] }) {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const known = Array.isArray(projects) ? projects : [];
  if (typeof b.project !== 'string' || !b.project) return { error: `project is required: a project id${projectIds(known)}` };
  const project = known.find((p) => p.id === b.project);
  if (!project) return { error: `no project ${JSON.stringify(b.project.slice(0, 40))}: add it under Projects in Settings first${projectIds(known)}` };
  if (b.hunt !== undefined && typeof b.hunt !== 'boolean') return { error: 'hunt must be true or false' };
  const hunt = b.hunt === true;
  if (b.subjects !== undefined && !Array.isArray(b.subjects)) return { error: 'subjects must be a list of work-item refs' };
  const raw = Array.isArray(b.subjects) ? b.subjects : [];
  if (raw.length > MAX_SUBJECTS) return { error: `at most ${MAX_SUBJECTS} work items in one start` };
  const repo = project.match.repos[0];
  const subjects = [];
  for (const s of raw) {
    if (typeof s !== 'string' || !s.trim() || s.length > 100) return { error: 'each work item is a ref such as #123, owner/repo#123 or ado:123' };
    const r = parseRef(s.trim(), repo ? { repo } : {});
    if (!r) return { error: `not a work-item ref: ${safeText(s, 60)} (#123, owner/repo#123 or ado:123)` };
    if (r.unqualified) return { error: `${safeText(s, 20)} names no repo, and ${project.name} has no GitHub repo: write owner/repo#N or ado:N` };
    if (!subjects.some((x) => x.key === r.key)) subjects.push({ key: r.key, ref: r.ref });
  }
  // #650 - no work item and no hunt: the brief IS the task (its agent finds or opens the work item).
  const hasBrief = typeof b.brief === 'string' && b.brief.trim() !== '';
  if (!hunt && !subjects.length && !hasBrief) return { error: 'pick at least one work item, start a hunt, or describe the task' };
  if (typeof b.server !== 'string' || !b.server.trim() || b.server.length > 100) return { error: 'server is required: a machine name from /api/mc/machines' };
  // #650 - `paste: true`: the caller pastes `firstPrompt` into the new session itself.
  if (b.paste !== undefined && typeof b.paste !== 'boolean') return { error: 'paste must be true or false' };
  const paste = b.paste === true;
  // #763 - `typed: true`: no one is there to paste, and the SERVER types what the launch command cannot carry
  // (`firstPrompt` on POST /api/sessions, lib/first-prompt.js): what an approved start request runs.
  if (b.typed !== undefined && typeof b.typed !== 'boolean') return { error: 'typed must be true or false' };
  const typed = b.typed === true;
  if (typed && paste) return { error: 'give paste or typed, not both' };
  for (const [k, max] of [['name', NAME_MAX], ['brief', paste || typed ? BRIEF_MAX : BRIEF_MAX_NO_PASTE]]) {
    const v = b[k];
    if (v === undefined || v === null || v === '') continue;
    if (typeof v !== 'string' || v.length > max) return { error: `${k} must be text of at most ${max} characters` };
  }
  // Without the paste (or the typing), the brief can only ride in the launch command: what a shell would act on there is
  // refused and named, never dropped behind the person's back.
  const refused = !paste && !typed && hasBrief ? briefRefusal(b.brief.trim()) : null; // the kept brief is trimmed: its edge blanks are no character
  if (refused) return { error: refused };
  for (const k of ['favorite', 'noItem']) if (b[k] !== undefined && typeof b[k] !== 'boolean') return { error: `${k} must be true or false` };
  // #763 - the model the session runs, by the one check every model name takes (lib/model-flag.js).
  const m = parseModel(b.model);
  if (m.error) return { error: m.error };
  // #593 - a start from a mission names it (its id: lib/mc-efforts.js, the id of its lead).
  if (b.mission !== undefined && b.mission !== null && (typeof b.mission !== 'string' || !SESSION_ID_RE.test(b.mission))) {
    return { error: 'mission must be the id of a mission on the home' };
  }
  const mission = typeof b.mission === 'string' ? b.mission.toLowerCase() : null;
  const cwd = project.match.paths[0];
  if (!cwd) return { error: `${project.name} has no folder to start in: add one to its paths (Settings, Projects)` };
  // #523 - the line of work: one the view shows (`line`, an id) or a new one (`lineName`).
  let line = null;
  if ((b.line !== undefined && b.line !== null) || (b.lineName !== undefined && b.lineName !== null && b.lineName !== '')) {
    if (b.line !== undefined && b.line !== null && b.lineName !== undefined && b.lineName !== null && b.lineName !== '') {
      return { error: 'give a line from the list or a new line name, not both' };
    }
    const t = mcLines.moveTarget(b.line !== undefined && b.line !== null ? { line: b.line } : { name: b.lineName }, { projects, lines });
    if (!t.ok) return { error: `the line: ${t.error}` };
    line = t.line;
  }
  return {
    value: {
      project, subjects, hunt, server: b.server.trim(), cwd, line, mission, paste, typed,
      name: typeof b.name === 'string' ? b.name.replace(/[\x00-\x1f\x7f]/g, ' ').trim() || null : null,
      // Kept as written (line breaks too): it goes to the agent whole, in the command or pasted (#650).
      brief: hasBrief ? b.brief.trim() : null,
      ...(m.model ? { model: m.model } : {}),
      ...(b.favorite === true ? { favorite: true } : {}), // pinned from birth, as one a person starts (#595)
      ...(b.noItem === true ? { noItem: true } : {}),
    },
  };
}

/** #650 - what a start with no work item and no hunt tells its agent before the person's words: the
 *  work is traced in the project's tracker, so the agent finds the item or opens it first. [noItem]: the asker wants none. */
function describeTask(projectName, alone = false, noItem = false) {
  // #763 - with no Approve pressed, nobody but the asker has read the task: the agent is told, and asks before what cannot be undone.
  return `Work in project ${projectName}. ${alone ? `${DUET_START_WORDS}: ask them before anything that cannot be undone. ` : ''}${noItem ? 'Do the task:'
    : 'First find the work item this task belongs to in the project\'s tracker (search open and closed items), or open one if none exists, and report it on the dashboard. Then do the task:'}`;
}

/** The new session's name, launch command and goal. `titles`: tracker titles by key; the server's
 *  own words (task, title) are shortened to fit, the person's (the brief) never changed or cut.
 *  #650 - the whole first prompt rides in the launch command only when it fits there whole: within
 *  the create route's 500 characters, with nothing a shell acts on inside double quotes. Otherwise
 *  the command is the agent alone, and `firstPrompt` is the prompt for the app to paste into the
 *  new session's compose bar (sent by the person, never auto-sent), or, for a `typed` start (#763), for the
 *  server to type. [alone] (#763): it starts with no Approve. [typable]: the command starts an agent the server can tell is ready (without one it types nothing). */
function startPlan({ project, subjects, hunt, name, brief, paste = false, typed = false, noItem = false }, { titles = {}, command = DEFAULT_START_COMMAND, typable = false, alone = false } = {}) {
  const first = subjects[0] || null;
  const gloss = first && titles[first.key] ? safeText(titles[first.key], 60) : '';
  const refs = subjects.map((s) => s.key);
  const described = !hunt && !first;
  const what = hunt ? 'hunt' : described ? safeText(brief, 60) : `${first.ref}${subjects.length > 1 ? ` +${subjects.length - 1}` : ''}`;
  const autoName = `${project.name} ${what}${gloss ? ` ${gloss}` : ''}`;
  const task = safeText(hunt
    ? `Bug hunt in project ${project.name}${refs.length ? `, starting from ${refs.join(', ')}` : ''}.`
    : described ? describeTask(project.name, alone, noItem)
      : `Fix ${refs.join(', ')}${gloss ? ` (${gloss})` : ''} in project ${project.name}.`, AUTO_COMMAND_MAX);
  const room = AUTO_COMMAND_MAX - command.length - 3; // a space and the two quotes
  const whole = brief ? `${task} ${brief}` : task;
  // Runs of blanks become one in the command (safeText); any other character it would drop sends the
  // prompt to the paste instead, as does a prompt too long for the command.
  const inCommand = droppedChars(whole).length === 0 && safeText(whole, AUTO_COMMAND_MAX + 1).length <= room;
  if (!inCommand && typed) {
    if (!typable) return { error: `the task does not fit the ${AUTO_COMMAND_MAX}-character launch command, and "${command}" starts no agent the server can type it into: shorten it, in plain words on one line` };
    if (whole.length > BRIEF_MAX) return { error: `the task is ${whole.length - BRIEF_MAX} characters too long: with the words before it, a first prompt holds ${BRIEF_MAX}` };
  } else if (!inCommand && !paste) {
    const over = safeText(whole, AUTO_COMMAND_MAX * 20).length - room;
    return { error: `the brief is ${over} character${over === 1 ? '' : 's'} too long for this start: it shares one ${AUTO_COMMAND_MAX}-character launch command with the task` };
  }
  return {
    // A name the person gave carries the number of the work item it starts too (lib/session-name.js): of several, the first.
    name: withItem((name || autoName).slice(0, NAME_MAX), first ? itemOfReport([first]) : null),
    autoCommand: inCommand ? `${command} "${safeText(whole, room)}"` : command,
    firstPrompt: inCommand ? null : whole,
    goal: safeText(described ? brief : task, GOAL_MAX),
  };
}

const num = (v) => (Number.isFinite(v) ? v : null);

/** #593 - the session a start from mission `missionId` is opened under, so it is one of that
 *  mission from birth: the mission's lead while it runs, else its top live session (the
 *  shallowest, then the most recently active, then the lowest id). `nodes`: the Mission Control
 *  view's (lib/mc-subjects.js), closed ones included; the tree is lib/mc-tree.js's, the same one
 *  lib/mc-efforts.js groups a mission by (a lead handed off resolves to its successor).
 *  `{id, server, name}`, or `{error}` when the mission runs nothing (refused, never started
 *  loose). */
function missionParent(missionId, nodes) {
  const tree = buildTree((Array.isArray(nodes) ? nodes : []).filter((n) => n && !isSupervisor(n)));
  const top = tree.resolve(typeof missionId === 'string' ? missionId.toLowerCase() : null);
  const live = top ? [top, ...tree.descendantsOf(top)].filter((n) => !n.closed) : [];
  // Not found is also a lead on a machine that did not answer: the words cover both.
  if (!live.length) return { error: 'that mission runs no session this server can see (it ended, or its machine did not answer): start the work on its own, or from a running mission' };
  const at = (n) => num(n.lastActivity) || num(n.reportAt) || 0;
  const depth = new Map(live.map((n) => [n, tree.ancestorsOf(n).length]));
  const pick = [...live].sort((a, b) => depth.get(a) - depth.get(b) || at(b) - at(a) || (a.id < b.id ? -1 : 1))[0];
  return { id: pick.id, server: pick.server || null, name: pick.name || null };
}

/** GET /api/mc/machines: every server of the cluster view (`servers` as
 *  /api/cluster/sessions lists them, this one first), with its sessions (`rows`, the same
 *  view's) and its restart hold (`holds[name]`: `{held, reason}`; absent = not read).
 *  `ok` = reachable, signed in and known not to be held. `suggested` = the ok machine with
 *  the fewest WORKING sessions, then the fewest sessions, then the lowest CPU, then list
 *  order; null when none is ok. */
function machinesView({ servers, rows, holds = {} }) {
  const list = Array.isArray(servers) ? servers.filter((s) => s && typeof s.name === 'string') : [];
  // #532: the supervisor's dispatcher is the fleet's, not one of a machine's sessions.
  const sessions = (Array.isArray(rows) ? rows : []).filter((r) => !isSupervisor(r));
  const machines = list.map((s, i) => {
    const mine = sessions.filter((r) => r && r.server === s.name);
    const h = holds[s.name];
    const held = h ? h.held === true : null;
    const reachable = s.online !== false && s.needsAuth !== true;
    const why = s.online === false ? 'offline'
      : s.needsAuth ? 'this server is not signed in to it'
        : held ? `restart hold${h.reason ? `: ${safeText(h.reason, 80)}` : ''}`
          : held === null ? 'its restart hold could not be read' : null;
    return {
      name: s.name, url: typeof s.url === 'string' ? s.url : null,
      ok: reachable && held === false, why,
      sessions: mine.length, working: mine.filter((r) => r.status === 'working').length,
      load: s.resources ? num(s.resources.cpuPct) : null,
      _i: i,
    };
  });
  const ranked = machines.filter((m) => m.ok).sort((a, b) => a.working - b.working || a.sessions - b.sessions
    || (a.load === null) - (b.load === null) || (a.load || 0) - (b.load || 0) || a._i - b._i);
  for (const m of machines) delete m._i;
  return { machines, suggested: ranked.length ? ranked[0].name : null };
}

module.exports = { DEFAULT_START_COMMAND, BRIEF_MAX, safeText, droppedChars, briefRefusal, startCommand, startCommandFor, parseStart, startPlan, describeTask, missionParent, machinesView };
