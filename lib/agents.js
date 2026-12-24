'use strict';
// AI coding-agent providers — the SINGLE place that knows anything agent-specific.
//
// A session runs some CLI agent (Claude Code, Codex, …). Everything downstream — the
// backward paginator, /api/sessions/:id/transcript, the sidebar, the companion chat
// view — consumes one typed turn shape and one `agent` id. Adding a new CLI agent
// means adding a parser module and ONE entry in PROVIDERS below. It must never mean
// branching on the agent inside server.js, pty-worker.js or the app.
//
// A provider declares:
//   id                     stable identifier; the value put on the wire and persisted
//                          on the session. Never rename one — sessions.json holds it.
//   label                  human name for the UI
//   color                  accent hex the clients tint a session with
//   detect(command)        does this shell command launch the agent?
//   transcriptDir          path segments under the user's home holding transcripts.
//                          Doubles as the containment root a candidate transcript path
//                          must sit strictly inside before it is ever read.
//   resolveTranscript(s,io) locate this session's transcript. Returns a CANDIDATE path
//                          (never trusted directly — the caller re-validates it against
//                          transcriptDir) or '' when the agent left none.
//   parseLine(line)        one transcript line -> typed turn | null
//   extractResults(line)   one transcript line -> [{id, text}] tool OUTPUT
//   supportsSubagentTrace  whether transcripts carry a sibling subagent directory the
//                          /subagent drill endpoint can index
//   readMetrics(tailText)  OPTIONAL. Recover { ctx, fiveH, sevenD, fiveHResetAt, model,
//                          effort } from the tail of this agent's transcript. Present
//                          only for agents that RECORD their usage (Codex). Claude
//                          instead PUSHES its status line to POST /api/claude-status, so
//                          it has none here and server.js keeps reading that live map
//                          for Claude.
//                          fiveHResetAt (issue #69): ms-epoch int | null — when the
//                          account's 5h usage-limit window resets, if known. Codex
//                          reports it (rate_limits.<300min window>.resets_at, seconds ->
//                          ms — see lib/metrics-codex.js). Claude's status push carries
//                          no such field today; POST /api/claude-status stubs it to null
//                          until a real limit-message parse exists (server.js). This is
//                          the ONE field both sources populate — pty-worker.js's #69
//                          auto-resume timer reads it with no per-agent branch.
//   pushesStatus           OPTIONAL. This agent's CLI PUSHES its usage to the server
//                          rather than recording it. It names the owner of every pushed
//                          report — which is not always the carrying session's agent (see
//                          statusPushAgent below).
//   taskList               OPTIONAL (#73). How this agent's multi-step task list is
//                          recovered. `source` is the whole design decision:
//                            'transcript' the agent writes the WHOLE list on every call
//                                         (Codex `update_plan`), so the newest one in the
//                                         file IS the state — `readPlan(text)` recovers it
//                                         and nothing has to be remembered.
//                            'hooks'      the agent emits DELTAS whose task id exists only
//                                         in the result prose (Claude TaskCreate/TaskUpdate),
//                                         so the list is folded forward from the live hook
//                                         stream — a BACKWARD-paging transcript reader
//                                         cannot reconstruct it.
//                          An agent that declares none simply has no task list, which is
//                          the correct answer for a plain shell. The rules themselves are
//                          pure and live in lib/task-list.js; this field only says which.
//   backgroundListing      OPTIONAL (#366). How to list this agent's background/dispatched
//                          agents by running its CLI: `bin` (executable name), `argv`,
//                          `scrubEnv` ({names}: the session-marker env vars to drop),
//                          `timeoutMs`, `ttlMs` (how long an answer is served from memory).
//                          MACHINE-level, not per session. The parse + spawn rules live in
//                          lib/background-listing.js, lib/background-listing-runner.js and,
//                          for WHERE the child is started (a worker thread), lib/background-listing-exec.js.
//   submit                 how this agent's TUI reads a submitted prompt:
//                            gapMs           delay before the submit CR is written
//                            crBurstsAsPaste the TUI folds every byte of ONE read into a
//                                            paste, so a CR arriving alongside its text is
//                                            content (a newline in the composer), not Enter
//                                            — the CR must arrive in a write of its own.
//                            bracketAbove    a plain-text submit body longer than this is
//                                            wrapped in bracketed paste before it is
//                                            written, so the TUI is TOLD it is a paste
//                                            instead of inferring it. Undeclared (and 0)
//                                            = never, which is the behaviour every agent
//                                            had before the field existed. Measured in
//                                            BYTES, not characters. See lib/submit-frames.js
//                                            `bracketLongBody` for the measurement.
//
// The `io` handed to resolveTranscript is injected so providers stay free of `fs`:
//   { root, join, listRollouts(), readFirstLine(path), exists(path), findByBasename(name) }
// `findByBasename` returns the first file with that exact basename in the root or one of
// its project folders, or '' (lib/transcript-find.js; a miss is remembered briefly). It exists because a conversation id is globally unique while a cwd is not
// an identity — see the claude provider's resolveTranscript.
const claudeParser = require('./transcript');
const codexParser = require('./transcript-codex');
const { findRolloutForCwd, findRolloutById } = require('./codex-sessions');
const { parseMetricsFromTail } = require('./metrics-codex');
const taskListLib = require('./task-list');

const DEFAULT_AGENT = 'claude';

// Match an agent as a bare program name: at the start of the command or after a path
// separator, with an optional Windows extension. So `codex`, `C:\bin\codex.exe` and
// `npx codex` match, while `codex-notes`, `my-codex` and `echo codexy` do not.
function programMatcher(name) {
  const re = new RegExp(`(?:^|[\\\\/\\s])${name}(?:\\.exe|\\.cmd)?(?=\\s|$)`, 'i');
  return (cmd) => typeof cmd === 'string' && cmd !== '' && re.test(cmd);
}

// #190 measured this marker; #210 gave it a SECOND consumer, so it gets a name.
//
// U+276F followed by U+00A0 NO-BREAK SPACE: what Claude's composer writes, and what its
// folder-trust dialog does NOT -- that dialog positions every word with CHA and emits no
// spaces of any kind. The measurement table lives on `readiness` in the provider below,
// beside the alternatives it killed.
//
// TWO JOBS, ONE FACT. The worker scans the PTY BYTE STREAM with it to decide a submit may
// go out (#147); the companion tests the RENDERED SCREEN with it to decide whether the
// chat lens's tail strip has anything worth showing (#210). Both ask the same question --
// is the composer on screen -- so a second copy for the second asker is exactly the drift
// this file exists to prevent. That is why it is PUBLISHED on GET /api/agents rather than
// retyped in Dart, the same arrangement the label and the colour already use.
//
// The rendered path was MEASURED, not assumed (2026-09-02): writing caret+NBSP into the
// companion's vendored xterm and reading the row back through `BufferLine.getText()`
// returns code units [10095, 160], and `caret + U+0020` still fails to match. So the
// discrimination survives a round trip through a terminal buffer, which is the only
// reason a byte-stream marker is allowed to answer a screen question at all.
//
// KEEP THIS LINE ASCII-ONLY. A literal U+00A0 is invisible in a diff and is normalised to
// an ordinary space in transit. tests/composer-marker.spec.js pins the behaviour rather
// than the spelling, and its NEGATIVE case is the load-bearing one.
const CLAUDE_COMPOSER = new RegExp('\u276f\u00a0');

// #404 - Claude is not done starting when the composer is drawn. It then sends one more
// round of terminal queries (XTVERSION `ESC[>0q`, then `ESC[?u` and OSC 7501) and draws
// its status line, and a CR that arrives BEFORE that query is dropped: the words stay in
// the composer, no turn starts. Measured with scripts/rig/probe-startup-cr.js (claude
// 2.1.314, Home, prompt + CR as one frame, the worker splitting the CR off by gapMs):
//
//   delay after composer    0 ms   100 ms   200 ms   250+ ms
//   turn started            0/5     2/7      3/3     17/17
//   "CR after the query" matched the verdict in 22 of 23 trials (the miss was within
//   the probe's few-ms clock error). The composer -> query gap was 200-460 ms there;
//   on a loaded Office box a hand-off prompt sent ~3.3 s after the composer still beat
//   the query, and that successor never started (2026-10-30).
//
// A fresh start, `--continue` and `--resume <id>` (what a restore types) all send it after
// the composer (168-460 ms behind it on the rig). It is ALSO sent once
// before the banner, so only an occurrence AFTER the composer counts (lib/agent-ready.js
// scans from the composer match). ASCII-only, like the line above.
const CLAUDE_STARTUP_SETTLED = new RegExp('\u001b\\[>0q');

// #316 - the footer a Claude PANEL prints where the composer was. Only what was measured
// (scripts/rig/probe-menu-state.js): on 2.1.29x "Esc to cancel" (/status, /usage, /model),
// "Esc to clear" (/config) and "enter to return" (Agent View); on 2.1.355 (#835) "esc to close"
// (/status, /usage), "esc to cancel" (/model), "esc to go back" (/config), same Agent View.
// Words are separated by CHA, SGR or a space (#190), hence the separator class.
// The VERB list is what keeps the working spinner's "esc to interrupt" out: never add it.
// lib/menu-state.js applies it by ORDER against the composer marker; it changes what a
// row says, never a byte written to the PTY. ASCII-only, like the line above.
const PANEL_SEP = '(?:\\x1b\\[[0-9;?]*[A-Za-z]|[ \\u00a0])+';
const CLAUDE_PANEL_FOOTER = new RegExp(
  `[Ee]sc${PANEL_SEP}to${PANEL_SEP}(?:cancel|clear|close|go${PANEL_SEP}back)|enter${PANEL_SEP}to${PANEL_SEP}return`);

const PROVIDERS = Object.freeze({
  // Claude Code stores <claudeHome>/.claude/projects/<encoded-cwd>/<sessionId>.jsonl,
  // so the cwd encodes the directory and the transcript path is a pure derivation.
  claude: Object.freeze({
    id: 'claude',
    label: 'Claude Code',
    color: '#d97757',
    detect: programMatcher('claude'),
    transcriptDir: ['.claude', 'projects'],
    parseLine: claudeParser.parseTranscriptTurn,
    extractResults: claudeParser.extractToolResults,
    supportsSubagentTrace: true,
    // Claude records no usage in its transcript — its status line PUSHES to
    // POST /api/claude-status. So a pushed report is Claude's account quota no matter which
    // session carries it: a user who types `claude` at a plain shell gets a Claude
    // conversation id pinned onto a session that declares no agent, and the status line is
    // pushed under it all the same (#56).
    pushesStatus: true,
    // The resolved path is STABLE: it is a pure derivation from (cwd, agentSessionId),
    // so it cannot change without one of those changing, and the hook re-stashes it
    // every event anyway. Callers may cache it for the life of the session.
    transcriptPathStable: true,
    // `<projects>/<encoded-cwd>/<conversationId>.jsonl` — the id IS the basename.
    conversationIdFromPath(p) {
      const m = /([^\\/]+)\.jsonl$/i.exec(String(p || ''));
      return m ? m[1] : null;
    },
    // `cwd` is where the SHELL was spawned — which is NOT always where the agent RUNS.
    // A user who cd's before launching, or who resumes a conversation belonging to another
    // project from inside the TUI, leaves the conversation under a DIFFERENT project dir,
    // and the derivation then names a file that does not exist. Observed on XPS
    // 2026-08-12: session cwd C:\dev\AM8_Core, conversation under C--dev-am8-health —
    // a live terminal next to a chat lens returning 404.
    //
    // The conversation id is a UUID and globally unique across every project dir, so when
    // the derivation misses, locating `<id>.jsonl` in any project folder is an
    // EXACT lookup by identity — not the newest-in-cwd mtime guess #23 warns about. The
    // lookup only runs on the miss path, so the common case still costs one path join.
    resolveTranscript(session, io) {
      const cwd = session && session.cwd;
      const sid = session && session.agentSessionId;
      if (!sid) return '';
      if (cwd) {
        const derived = io.join(io.root, claudeParser.claudeProjectDirName(cwd), sid + '.jsonl');
        // An io without `exists` (a fake in a unit test) keeps the pure derivation.
        if (typeof io.exists !== 'function' || io.exists(derived)) return derived;
      }
      return (typeof io.findByBasename === 'function' && io.findByBasename(sid + '.jsonl')) || '';
    },
    // Claude's TUI DOES fold a whole read into a paste — it just takes a big enough
    // read to trip it. Measured against the real TUI, atomic `text\r` in one write:
    //   20 chars submitted | 40 submitted | 60 submitted | 80 NOT | 120 NOT
    // and with the CR split off, every length submitted. Same story for a multi-line
    // bracketed paste (`ESC[200~…ESC[201~\r`): 0/4 atomic, 4/4 split.
    //
    // So a short prompt submitted and a real one (longer) was typed but never sent —
    // the "sometimes Enter works, sometimes it doesn't" bug. Withholding the CR and
    // writing it alone after the gap is deterministic at ANY length, which is why this
    // is `true` rather than a length heuristic. #44 still holds: the WORKER owns the
    // delayed CR (it holds the PTY and queues frames arriving in the gap), so a client
    // that dies mid-gap cannot lose it.
    //
    // `bracketAbove` is the OTHER half of the same fact, and it exists because splitting
    // the CR rescues the SUBMIT while leaving the BODY to the TUI's own paste inference.
    // #213 — a ~1500-character DICTATED prompt (reported 2026-09-02) looked complete in the
    // compose box and reached the terminal as its tail alone. Dictation emits no line
    // breaks, and `buildComposeSubmission` brackets on exactly one predicate — does the
    // buffer contain a newline — so a dictated paragraph is the one long prompt that
    // still goes to the TUI raw. Measured (probe-paste-single-line.js, claude 2.1.251,
    // verdict from the transcript): unbracketed is whole at 288/488/988, NOT SUBMITTED
    // once at 588, starts no turn at 1088, and at 1588 loses its first 1024 characters
    // EXACTLY, twice, the survivor beginning mid-token. Bracketed is whole at every one
    // of 588/1588/2588, and probe-paste-claude.js measures that shape whole to 41,899.
    //
    // 512 rather than the 988 that measured clean: 588 was clean on one run and lost its
    // submit on another, so the band below the hard 1024 boundary is already unreliable,
    // and the threshold belongs under the flakiness rather than under the cliff. It is
    // still far above anything typed by hand — `y`, `1`, `continue` and an ordinary
    // one-line question all stay byte-identical to today.
    submit: Object.freeze({ gapMs: 150, crBurstsAsPaste: true, bracketAbove: 512 }),
    // #179 — how long to wait for PROOF that a submitted prompt was actually taken,
    // before telling the client it was not. Claude alone declares this, because Claude
    // alone has a channel that can prove it: its hooks. The worker starts the clock when
    // the submit CR goes out and stops it on the first hook of any kind — a session
    // doing anything keeps firing them, while one parked on `/usage` fires none.
    //
    // There is deliberately no "blocked" MARKER here. #179 proposed alt-screen and said
    // to measure it first; measured on claude 2.1.250, not one blocking state emitted
    // `ESC[?1049h` — not `/usage`, not the slash menu, not Agent View. Nothing else
    // separates them either, so the outcome is verified instead of the cause predicted.
    // See lib/submit-confirm.js and scripts/rig/probe-altscreen-block.js.
    //
    // 8s is generous by design: `UserPromptSubmit` reaches us over loopback in well
    // under a second, and the gates in lib/submit-confirm.js already refuse every case
    // where a slow answer would be legitimate (a queued prompt, a slash command).
    submitConfirm: Object.freeze({ timeoutMs: 8000 }),
    // #833 - a permission is reported twice: the PermissionRequest hook at once, naming the agent and the
    // tool, then a `permission_prompt` Notification ~6 s later naming neither (measured on 2.1.355). The
    // second announces it, so one answered in those seconds alerts nobody.
    permissionNotice: true,
    // Esc interrupts a turn — and Claude Code fires NO hook when it happens (there is no
    // interrupt event in its hook set: Stop does not run on a user interrupt). The worker's
    // status is otherwise hook-driven, so an interrupted session sat on "Claude is working"
    // until correctStaleStatus rescued it 5 minutes later (#55 §6). The worker writes the
    // Esc byte itself, so it is the one component that can know — see interruptsOnEscape.
    interrupt: Object.freeze({ onEscape: true }),
    // #147 — the marker that says the TUI's composer exists and a prompt sent now
    // reaches the agent instead of the shell it is still sitting in front of.
    // MEASURED on the rig (scripts/rig/probe-claude-ready.js, claude 2.1.237):
    // the caret appeared at 5.0s on one run and 6.1s on the next, and a prompt
    // sent before it started NO turn and drew "command not found" from bash.
    // The caret, deliberately — NOT the banner (Codex's moved between 0.144.0 and
    // 0.144.6, breaking a probe on a routine auto-update) and NOT "esc to
    // interrupt" (a cold TUI prints it while still booting MCP servers).
    // KNOWN GAP, scoped and measured rather than waved away: this glyph is also
    // the default PS1 of starship, pure and several oh-my-posh themes. Arming
    // the scan only after the launch command is written stops the SHELL'S FIRST
    // prompt from counting, but not a prompt printed straight AFTER a launch
    // that failed (`claude: command not found`) — on such a box the latch would
    // flip within milliseconds and the gate would silently open, without ever
    // reaching the 45s fallback. Measured on this fleet 2026-08-20: Git Bash's
    // PS1 ends in `$` and a failed launch prints `bash: ...: command not found`,
    // so it is NOT live here.
    //
    // #190 — THE BARE CARET WAS NOT SPECIFIC ENOUGH, and the cost was not
    // theoretical: Claude's FOLDER-TRUST dialog draws U+276F as its own
    // selection cursor. So the latch flipped on a session sitting at a selector,
    // the session was published ready, and the client was cleared to submit into
    // it. That selector's default row is `No, exit` and its footer is `Enter to
    // confirm`, so the submit's trailing CR does not merely get eaten — it
    // CONFIRMS EXIT and drops the agent back to bash. Measured, verdicts from
    // hasTrustDialogAccepted on disk plus "did a turn start", never the screen.
    //
    // The comment here used to defer this, asking for "a fresh rig measurement
    // of what that frame prints". That measurement is done
    // (scripts/rig/probe-trust-prompt.js, claude 2.1.251). The composer writes
    // the caret followed by U+00A0 NO-BREAK SPACE; the trust dialog writes the
    // caret followed immediately by CHA (`ESC[4G`), because that dialog emits no
    // spaces of any kind — it positions every single word with CHA. Five bytes,
    // so it sits well inside lib/agent-ready.js's CARRY_BYTES and needs no
    // change there.
    //
    //   case                      caret  caret+NBSP  chevrons  rule  Try  agents
    //   composer 120 cols          yes      YES        yes      yes  yes   yes
    //   composer 52 cols           yes      YES        yes      yes  yes    no
    //   composer --permission-mode
    //     default / plan           yes      YES         NO      yes  yes   yes
    //   trust dialog 120 / 52      yes       no         no      yes   no    no
    //   bare shell                  no       no         no       no   no    no
    //
    // Every other candidate died in that table, which is why none of them is
    // here: `⏵⏵` is MODE-dependent (absent in default mode, and plan mode prints
    // a different glyph); the `───` rule is drawn by the trust dialog too; `Try`
    // is the empty-composer placeholder and rotates its wording; `agents` is
    // TRUNCATED AWAY at 52 columns, i.e. a phone-only regression of exactly the
    // #146 shape; and `effort` matched only via this fleet's own statusLine
    // script, not anything Claude owns.
    //
    // A RESTORED session still latches — measured, because getting this backwards
    // would be worse than the bug it fixes: `claude --resume <id>` printed the
    // marker ~1.1s after the launch write at both 120 and 52 columns, confirmed
    // through a real cold restart of the rig and not merely the command string.
    // A resume against a MISSING conversation prints `No conversation found with
    // session ID: …` and returns to the shell with no caret of any kind, so the
    // 45s fallback still covers it — unchanged in width by this fix, since the
    // bare caret did not match there either.
    //
    // WRITTEN AS ESCAPES, AND THE SOURCE OF THIS LINE MUST STAY ASCII-ONLY. A
    // literal U+00A0 is invisible in a diff and gets normalised to an ordinary
    // space in transit: four separate attempts to write the escape form into the
    // probe silently came back as a literal. Nothing non-ASCII means nothing to
    // normalise. tests/composer-marker.spec.js pins the behaviour rather than the
    // spelling, and its NEGATIVE case is the load-bearing one — if normalisation
    // hits the rule and the test together, the positive case passes because both
    // sides became ordinary spaces.
    //
    // What no unit test can catch: a future claude release changing the glyph or
    // the spacing. That needs a rig re-probe, not an assertion.
    //
    // #404 - `settled`: the composer is drawn before startup ends, and a CR sent in that
    // window is lost. Ready = the composer, THEN this marker. Table at its definition.
    readiness: Object.freeze({ composer: CLAUDE_COMPOSER, settled: CLAUDE_STARTUP_SETTLED, panelFooter: CLAUDE_PANEL_FOOTER }),
    // #138 - may a 5h auto-resume actually ARM for this agent?
    //
    // Claude yes: we have a captured cap event (the selector below), so we know what
    // being capped looks like AND how to answer it — a session that cannot even go
    // idle until the selector is answered, which is what needs rescuing.
    //
    // #142 — Codex declares false PERMANENTLY, not "for now": its own cap event has
    // since been captured too (see the Codex provider's `autoResume` comment below),
    // and it does not block on anything answerable — the turn ends and the composer
    // returns on its own. There is nothing stuck for an auto-resume to rescue, so
    // arming it would only spend quota on work the user may already consider done.
    autoResume: Object.freeze({ arm: true }),
    // #340 - may a long session be handed off to a fresh one (lib/handoff.js)? Claude
    // yes: its status line pushes the context occupancy the rule needs, its hooks say
    // when a turn starts (how the successor is proven up), and its dashboard report says
    // when the work is at a boundary. Codex and plain shells declare nothing: none of
    // that has been measured for them, and undeclared means never.
    // `resumeFlags`: what puts a launch back on an EXISTING conversation, stripped so the
    // successor starts fresh (lib/handoff.js freshLaunchCommand). Claude's grammar, here
    // and nowhere else: Codex's `-c` is a CONFIG override, not "continue".
    // `noteEvent` (#630): the hook whose answer can carry `additionalContext` to the model MID-TURN - how a
    // big child is told to hand itself off. Measured: scripts/rig/verify-self-handoff.js. Server-only.
    handoff: Object.freeze({
      supported: true,
      noteEvent: 'PostToolUse',
      resumeFlags: Object.freeze({
        withValue: Object.freeze(['--resume', '-r']),
        bare: Object.freeze(['--continue', '-c', '--fork-session']),
      }),
    }),
    // #443 - may web-terminal check in on an idle session whose reported self-wait nothing
    // can keep (lib/check-in.js)? Claude yes: it reports its wait to the dashboard, which is
    // both the trigger and the answer, and its hooks say when the check-in was delivered and
    // when that turn ended. Codex and plain shells declare nothing: undeclared means never.
    // Read by server.js only (the worker never asks), so changing it needs no cold restart.
    checkIn: Object.freeze({ supported: true }),
    // #540 - the cheap model tier for a one-shot, tools-off call about a session of this agent
    // (the check-in's pre-check, lib/check-in-precheck.js). The CLI's own ALIAS for the tier,
    // never a model id: the CLI resolves it to the newest model of that tier, so a release
    // changes nothing here. Config `checkInPrecheck.model` overrides it. Codex and plain shells
    // declare none: undeclared means no pre-check, and the check-in then types as it always did.
    oneShot: Object.freeze({ cheapModel: 'haiku' }),
    // #470 - how the supervisor tells this agent DIED from it being exited on purpose
    // (lib/replacement.js agentGoneField). `process`: its image under a session's shell, seen
    // running and then gone = it stopped; the native installer's image, so an install running
    // under another image (node) is never seen, never judged dead. `hookEvent`: the hook a
    // deliberate exit fires (measured, claude 2.1.325: `/exit` and Ctrl-C twice; a kill fires
    // nothing), honoured only while it is installed in `settingsFile` (under the agent home):
    // without it every exit would read as a death. Read by server.js only (the worker never
    // asks), so changing it needs no cold restart. Not `processName`: that steers transcripts.
    agentExit: Object.freeze({ process: 'claude.exe', hookEvent: 'SessionEnd', settingsFile: Object.freeze(['.claude', 'settings.json']) }),
    // #393 - where this agent's context actually runs out (lib/context-budget.js). Claude
    // compacts at a point its `autoCompactWindow` setting sets, read from this file under
    // the agent's home; `autoCompactEnabled: false` means no compaction at all, so the
    // model's window is the limit again. Codex and plain shells declare nothing: their
    // compaction has not been measured, and undeclared means the client's old rule.
    contextBudget: Object.freeze({
      settingsFile: Object.freeze(['.claude', 'settings.json']),
      windowSetting: 'autoCompactWindow',
      enabledSetting: 'autoCompactEnabled',
      // #627 - the window Claude works to when the setting is absent, on a model with a bigger one. MEASURED,
      // claude 2.1.334-2.1.358 on a machine with no setting (docs/findings/agents-codex.md): compaction at
      // 364k-384k (n=65) and a live used_percentage that is a share of 400k. It was the model's window in October.
      defaultWindow: 400000,
      // #610 - Claude's OTHER compaction: it compacts a conversation of `minTokens` or more
      // once `afterMin` have passed since its last API response, with nobody typing (the
      // next prompt came minutes later), i.e. before its 1 h prompt cache expires. MEASURED,
      // claude 2.1.325-2.1.337, Nov 26-Dec 7, Home + Office + ShoshanaNew: 98 of 159 auto
      // compactions, every one 54-55 min after the last assistant turn, preTokens 201k-348k
      // (never under 200k); the other 61 were at the 367k limit mid-turn. `afterMin` is the
      // EARLIEST seen, so the window before it ends before any compaction. Not every big idle
      // session compacts (2 of 20 on Home did not): docs/findings/agents-codex.md.
      idleCompact: Object.freeze({ afterMin: 54, minTokens: 200000 }),
    }),
    // #393 - the transcript line one compaction writes, auto and /compact alike (lib/
    // commands.js). Matched on the PARSED top-level type and subtype: 46 of 222 lines
    // naming it on Home were tool output quoting one, not a compaction.
    compaction: Object.freeze({ type: 'system', subtype: 'compact_boundary' }),
    // #360 - the ARITY of Claude's flags, so lib/launch-prompt.js can tell a launch
    // prompt (a positional word) from a flag's value. Read off `claude --help` on
    // 2.1.301: `bareFlags` take nothing, `variadicFlags` are the `<x...>` ones. Every
    // other flag is assumed to take one value, which is right for the `<x>` and `[x]`
    // ones and is the SAFE guess for a flag a later release adds - it keeps a word
    // rather than strip one. A release that adds a BARE flag therefore only means a
    // prompt after it is kept, i.e. today's behaviour; it can never break a launch.
    launch: Object.freeze({
      bareFlags: Object.freeze([
        '--allow-dangerously-skip-permissions', '--ax-screen-reader', '--bg', '--background',
        '--bare', '--brief', '--chrome', '-c', '--continue', '--dangerously-skip-permissions',
        '--desktop', '--disable-slash-commands', '--exclude-dynamic-system-prompt-sections',
        '--fork-session', '--forward-subagent-text', '-h', '--help', '--ide',
        '--include-hook-events', '--include-partial-messages', '--no-chrome',
        '--no-session-persistence', '-p', '--print', '--replay-user-messages', '--restricted',
        '--safe-mode', '--strict-mcp-config', '--tmux', '--verbose', '-v', '--version',
      ]),
      variadicFlags: Object.freeze([
        '--add-dir', '--allowedTools', '--allowed-tools', '--betas', '--disallowedTools',
        '--disallowed-tools', '--file', '--mcp-config', '--tools',
      ]),
    }),
    // #138 — the 5-hour cap does NOT leave Claude sitting idle. It BLOCKS ON A
    // SELECTOR, captured from a real limit event on claude-code 2.1.234:
    //
    //     What do you want to do?
    //     > 1. Stop and wait for limit to reset
    //       2. Upgrade your plan
    //       3. Upgrade to Team plan
    //     Enter to confirm . Esc to cancel
    //
    // That matters twice over. It is the DEFINITIVE cap signal — far stronger than
    // inferring a block from a percentage — and it is a session that cannot even go
    // idle until somebody answers it, so an unattended session hangs on a question
    // no one is there to see.
    //
    // `pattern` deliberately matches the OPTION text, not "What do you want to do?":
    // that header is generic enough to appear in ordinary agent output, while this
    // sentence is not. `answer` names the option by its DIGIT rather than pressing
    // Enter on whatever happens to be highlighted — the cursor sits on option 1 in
    // the captured render, but "confirm the highlighted row" would pick a plan
    // upgrade if that ever changed, and a digit cannot. Per #19's measurements a
    // digit SUBMITS in a compact (preview-less) single-select, so no trailing CR is
    // sent: if that is ever wrong the prompt simply stays up, which is the status quo
    // ante and the right direction to fail in.
    //
    // NOT YET VERIFIED against a live cap (a 5h limit cannot be manufactured on
    // demand). The shape is captured; the keystroke is reasoned from #19. Kept as a
    // registry field precisely so correcting it needs no worker change.
    usageLimitPrompt: Object.freeze({
      // The SENTENCE only. What makes a line an answerable menu option — that it
      // starts the line, that it carries its own number, and that another option sits
      // beside it — is agent-independent and lives once in lib/usage-limit.js
      // (`matchUsageLimitPrompt`), which also reads the digit off the render so a
      // reordered menu still picks "stop and wait" rather than a plan upgrade.
      //
      // The structure is not decoration: this comment block is itself a verbatim copy
      // of the render, so a Claude session that merely READ this file used to match
      // and type a digit into its own composer. `answer` is the fallback for a render
      // that somehow carries no number at all.
      pattern: /Stop and wait for limit to reset/i,
      answer: '1',
    }),
    // #190 - the STARTUP SELECTOR FAMILY that parks a session before its composer
    // exists. The rule is pure and lives in lib/blocking-prompt.js, whose header
    // carries the capture, the CHA problem and the two-tier argument; only the
    // agent-specific strings are here.
    //
    // MEASURED off a real PTY, claude 2.1.268, 2026-09-11 (probe-trust-prompt.js
    // capture, with WT_TRUST_PROBE_PARENT pointed at a directory with no trusted
    // ancestor). Unchanged from the 2.1.251 capture, and NOT suppressed by
    // `--dangerously-skip-permissions`.
    //
    // `footer` is the FAMILY's commit affordance, not one dialog's wording, and it
    // is the only wording this registry declares for recognising a block. Three
    // members are known to render this way - folder trust, the external-CLAUDE.md
    // imports selector, and the usage-limit selector next door - and the shape gate
    // in lib/blocking-prompt.js covers whichever of them is on screen, plus
    // whatever Claude adds next. That is deliberate: a member nobody has measured
    // still gets REPORTED, because reporting costs a refused submit while missing
    // it costs the prompt.
    //
    // `known` is the much narrower list of members whose answer we are willing to
    // TYPE, and it names THE LABEL OF THE ROW THAT WILL BE PRESSED rather than a
    // title near it - matching exactly what is acted on. The arrows are then
    // counted off the render (lib/blocking-prompt.js), never assumed, for the same
    // reason `matchUsageLimitPrompt` reads its digit off the menu: the default row
    // here is `No, exit`, so a fixed key sequence against a reordered render would
    // not merely pick wrong, it would kill the agent.
    //
    // TYPING ANY OF THIS IS OFF BY DEFAULT - `autoAnswerBlockingPrompt` in
    // config.json, default false (see docs/CONFIGURATION.md). Trusting a folder is
    // precisely what gates Claude executing what is in it, so the decision to
    // automate it belongs to the person whose folder it is.
    blockingPrompts: Object.freeze({
      // #835 - either case: 2.1.355 draws `enter to confirm` (measured on the rig), older ones `Enter`.
      // The shape gates, not this phrase, are what keep prose from matching.
      footer: /enter to confirm/i,
      known: Object.freeze([
        Object.freeze({ id: 'folder-trust', accept: /^Yes, I trust this folder$/ }),
        // #430 - MEASURED on the rig, claude 2.1.318, 2026-11-06: a project CLAUDE.md
        // importing a file outside the project, opened in a folder just trusted, parks
        // on `Allow external CLAUDE.md file imports?` - the same shape (unnumbered,
        // caret + CHA, `Enter to confirm`) with rows `No, disable external imports`
        // (the default) and this one. Answered yes on the owner's decision (2026-11-05:
        // every startup security prompt in a web-terminal session is answered yes).
        Object.freeze({ id: 'external-imports', accept: /^Yes, allow external imports$/ }),
      ]),
      // The QUIET period (#430): the worker presses each key only once the screen has
      // been silent this long, counted from the last output, and one key per period -
      // a gap between keys is not optional, since every agent TUI folds one read into
      // a paste and swallows a trailing CR (#55). A key inside Claude's startup window
      // is undone by a redraw (+100 ms: 0/3 answered; +250 ms: 3/3, claude 2.1.318),
      // and 600 ms clears that window with room. A reset redraw that lands inside the
      // period is seen and answered with another arrow; one that landed later than
      // this, after the CR was already written, would not be - not observed.
      answerGapMs: 600,
    }),
    // Claude can launch a shell command with `run_in_background`, which OUTLIVES the
    // turn that started it: the tool returns as soon as the command is launched, so
    // Stop fires and the session goes idle while a build is still running. Its
    // transcript records both ends (the launch's id, and a `<task-notification>`
    // carrying that id when it finishes), so the running set is derivable — see
    // lib/background-tasks.js. Status is deliberately left alone; this is the
    // separate fact the dot cannot carry.
    backgroundTasksInTranscript: true,
    // #411 - how this agent launches a stdio MCP server whose command is a .cmd shim (npx,
    // npm, pnpm). Strictly the shape means "a cross-spawn .cmd launch with arguments", not
    // "an MCP server": something Claude itself ran that way directly under claude.exe would
    // match too. User work never does (the Bash tool is bash.exe, the PowerShell tool is the
    // `""...chcp` form below). Its MCP transport goes through cross-spawn, which on Windows runs
    // `<comspec> /d /s /c "<cmd> ^"arg^" ..."` (verbatim args, each one wrapped in ^"...^",
    // every cmd metacharacter ^-escaped; a node_modules/.bin shim is escaped twice). Such a
    // server is a cmd.exe directly under the agent for the agent's whole life, and without
    // this the process tree reads it as a running command forever (the restart hold never
    // goes SAFE, the badge never clears). Measured on Claude Code 2.1.318, Windows: the
    // firebase plugin's `npx -y firebase-tools@latest mcp` as exactly this line, 2.8 s after
    // its agent. Claude's own PowerShell TOOL is also `cmd.exe /d /s /c` but continues
    // `""...chcp.com" 65001 ...` - no command token, so it never matches and stays work.
    // A server launched with NO arguments has no ^" and is still counted (fails toward busy).
    // Every character cross-spawn ^-escapes (space ( ) [ ] % ! ^ " ` < > & | ; , * ? - see
    // its lib/util/escape.js) must appear escaped here: an unescaped `&` is a live command
    // separator, so `... ^"a^" & msbuild x.sln` is a command and never matches. That also
    // makes the only plain whitespace the gaps BETWEEN arguments, which fixes how the line
    // splits - linear, no ambiguous repeat for a crafted line to backtrack through.
    mcpServerShell: /^(?:"[^"]*"|\S+)\s+\/d\s+\/s\s+\/c\s+"(?:\^.|[^\s"^()[\]%!`<>&|;,*?])+(?:\s+(?:\^\^)*\^"(?:\^.|[^\s"^()[\]%!`<>&|;,*?])*\^")+"\s*$/i,
    // #411 - the package runners whose OWN node starts the server's bin through one more
    // shell (npm 7+ `npx` = npm exec: `cmd /d /s /c firebase mcp ...`, measured). Matched
    // against the launch line's command token (unescaped, basename). Only under one of these
    // is that second shell a launcher: under any other .cmd (a globally installed server's
    // shim) the node below IS the server, and a shell it starts is a tool's command - work.
    mcpPackageRunner: /^(?:npx|npm|pnpm|pnpx|yarn|bunx)(?:\.cmd)?$/i,
    // #366 - Claude keeps BACKGROUND and dispatched agents (Agent View) that write nothing
    // to the transcript (#146), but `claude agents --json` lists them. Measured on 2.1.302,
    // Windows: a JSON array in ~220 ms, exit 0, and it does NOT start the background
    // daemon - which the same command WITHOUT --json does, so the flag is part of the
    // contract and must never be dropped. `--all` (history) is deliberately not asked for.
    // The listing is MACHINE-level: rows carry no parent or origin, so it cannot be
    // attributed to one web-terminal session. `bin` is the executable's name, resolved by
    // lib/background-listing.js; `ttlMs` is how long one answer (success or failure) is
    // served from memory, so N polling clients cost one spawn per window.
    // Undeclared (Codex, plain shells, unknown ids) means no listing at all.
    //
    // `scrubEnv`: the child must not inherit the MARKERS of whatever session started this
    // server (a nested claude believes it is a child session). An explicit list, not a
    // `CLAUDE*` prefix: the operator's own settings (CLAUDE_CONFIG_DIR, CLAUDE_CODE_USE_BEDROCK,
    // CLAUDE_CODE_GIT_BASH_PATH ...) must reach the child. The names are the ones a live session's
    // environment carries and scripts/rig/probe-*.js already strip; a marker a later release
    // adds is not stripped until it is added here.
    backgroundListing: Object.freeze({
      bin: 'claude',
      argv: Object.freeze(['agents', '--json']),
      scrubEnv: Object.freeze({
        names: Object.freeze([
          'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_CHILD_SESSION',
          'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_BRIDGE_SESSION_ID',
          'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN',
          'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_PID',
        ]),
      }),
      timeoutMs: 10000,
      ttlMs: 30000,
    }),
    // #73 — Claude's task list is DELTAS (TaskCreate/TaskUpdate) whose id is only in the
    // result prose, so it is folded from the live hook stream rather than read back.
    taskList: Object.freeze({
      source: 'hooks',
      parseDelta: taskListLib.parseClaudeTaskDelta,
    }),
  }),

  // Codex keys rollouts by date+uuid, never by cwd — the cwd lives only in each file's
  // first `session_meta` line — so resolution is a bounded newest-first search.
  codex: Object.freeze({
    id: 'codex',
    label: 'Codex',
    color: '#10a37f',
    detect: programMatcher('codex'),
    transcriptDir: ['.codex', 'sessions'],
    parseLine: codexParser.parseTranscriptTurn,
    extractResults: codexParser.extractToolResults,
    supportsSubagentTrace: false, // Codex reports a subagent's transcript on its SubagentStop hook
    // The resolved path is NOT stable, and caching it for the life of the session is a
    // real bug (observed on Office 2026-07-21: the chat lens served a 2026-07-14 rollout
    // while seven newer ones for the same cwd sat on disk). Codex writes a NEW rollout
    // every time it starts, and resolution is "newest rollout matching this cwd" — so
    // the answer legitimately changes under a session that never itself changed. Claude
    // survives the same cache because its path is a derivation AND its hooks re-stash it;
    // Codex has neither, so nothing was ever invalidating the stale answer.
    transcriptPathStable: false,
    // `rollout-<iso>-<uuid>.jsonl`. The ISO stamp contains dashes too, so the id is
    // matched as a trailing UUID rather than by splitting on '-'. This is the same
    // value Codex shows as `Session:` in /status, and the rollout's `session_id`.
    conversationIdFromPath(p) {
      const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i
        .exec(String(p || ''));
      return m ? m[1] : null;
    },
    // The process image that IS this agent inside a session's PTY. Used to find the
    // session's own codex among the descendants of its shell, which is what allows two
    // Codex sessions to share one working directory.
    processName: 'codex.exe',
    resolveTranscript(session, io) {
      // BEST: an id reported by the session's own Codex through scripts/codex-notify.js.
      // Exact, and the only thing that survives several Codex sessions in one folder.
      const known = findRolloutById(session && session.conversationId, io);
      if (known) return known;
      const cwd = session && session.cwd;
      if (!cwd) return '';
      // Fallbacks, in order: the rollout created when this session's own codex process
      // started (lib/codex-match.js), else the historical newest-in-cwd. Both are needed
      // — notify only reports once a turn COMPLETES, so a session mid-first-turn has no
      // id yet, and neither does one whose codex predates the notifier being installed.
      return findRolloutForCwd(cwd, io, {
        processStartMs: session.processStartMs,
        // Conversations OTHER sessions have claimed. Without this, a session that has not
        // reported yet (Codex writes no rollout until its first turn STARTS, so a freshly
        // opened one has nothing of its own) is handed the neighbour's by mtime — exactly
        // what a second session in one folder saw.
        claimedIds: session.claimedIds,
      });
    },
    // Codex writes its token usage + rate limits into the rollout on every turn, so
    // the same metrics Claude pushes are recoverable straight from the tail.
    readMetrics: parseMetricsFromTail,
    // Codex's TUI (paste_burst.rs) treats a whole read as pasted content, so `text\r`
    // in one write leaves the prompt sitting unsent in its composer. Measured against
    // codex 0.144.0: a CR split off by <=30ms still never submits, >=60ms does; 120ms
    // is the margin. Bracketed paste does not exempt it — only the gap does.
    // #147 — NO readiness marker is declared here ON PURPOSE, and the omission is
    // a decision rather than an oversight. Codex has an obvious candidate (its
    // composer's model/effort line, `gpt-5.5 high`, which CLAUDE.md already names
    // as the only reliable one) but it has NOT been measured against a real Codex
    // boot the way Claude's caret was, and an unmeasured marker is exactly what
    // #143 shipped: a sequence that looked right, was never device-verified, and
    // failed silently. Undeclared means "ready immediately" — today's behaviour
    // exactly, so Codex is no worse off than before while the gate protects
    // Claude. Run scripts/rig/probe-claude-ready.js against a codex autoCommand to
    // settle it, then declare it here and nowhere else.
    // NO `bracketAbove` here, and for the same reason as the readiness marker above:
    // nobody has run probe-paste-single-line.js against a Codex rollout. Its paste-burst
    // handling is its own (paste_burst.rs), so Claude's 1024-character cliff is not
    // evidence about it in either direction. Undeclared means the body is written exactly
    // as it always has been — today's behaviour, unchanged. Adapt the probe's verdict to
    // read a rollout instead of a .jsonl, sweep it, then declare the number here.
    submit: Object.freeze({ gapMs: 120, crBurstsAsPaste: true }),
    // Codex's TUI interrupts on Esc too ("Esc to interrupt").
    interrupt: Object.freeze({ onEscape: true }),
    // Codex reports its own status IN BAND, as OSC 9 in the PTY stream — the channel
    // that replaces hooks here (see lib/osc9-notify.js for why hooks are unusable and
    // what was measured). Requires tui.notifications + notification_method="osc9" +
    // notification_condition="always" in config.toml; scripts/install-codex-notify.js
    // writes them, the way install-statusline.js owns Claude's status line.
    //
    // `approvalPattern` is the ONE agent-specific fact needed to read the stream: an
    // approval body is a fixed form ("Codex wants to edit 0 files", captured live),
    // while a turn-complete body is the agent's arbitrary last message. It is a
    // HEURISTIC and is documented as one — an assistant message opening with the same
    // words would be misread as an approval. Anchored to keep that as narrow as
    // possible, and it errs toward 'waiting', which is the recoverable direction: a
    // spurious waiting is cleared by the next real event or by Esc, whereas a missed
    // one is an unanswered question nobody sees.
    // #142 — DECIDED, not deferred: Codex's cap has now been captured, and it is a
    // shape auto-resume has nothing to rescue.
    //
    // A real cap event (Office, 2026-08-02T20:26:58.735Z — see lib/metrics-codex.js
    // findUsageCapAt) shows Codex does not block on anything answerable the way
    // Claude does. Claude's cap presents a SELECTOR ("Stop and wait for limit to
    // reset") that leaves the session sitting there, unable to go idle until someone
    // answers it — that stuck state is exactly what auto-resume exists to rescue.
    // Codex's turn simply ENDS: the rollout records `event_msg -> task_complete` with
    // `error.codex_error_info: "usage_limit_exceeded"`, and the composer returns.
    // There is nothing stuck. Typing `continue` into a session that already handed
    // control back to the user would spend quota on work they may already consider
    // finished — the precise harm #138 exists to prevent, now confirmed rather than
    // merely feared.
    //
    // The detectable signal is that rollout error, not a PTY-scanned prompt — Codex
    // has no prompt to scan for. readMetrics (above) already recovers fiveH /
    // fiveHResetAt AND, since #142, capObservedAt (findUsageCapAt), so the badge and
    // wait period render and the row correctly shows "held" — lib/usage-limit.js
    // `usageLimitState` treats a rollout-observed cap as the same direct-observation
    // class as Claude's observed prompt. `arm` stays false because there is nothing
    // to arm FOR: no answerable state to resolve by writing a keystroke. This is not
    // "unmeasured, revisit later" — it is measured, and the measurement is why arming
    // stays off.
    autoResume: Object.freeze({ arm: false }),
    statusFromOutput: Object.freeze({
      osc9: true,
      approvalPattern: /^\s*Codex wants to\b/i,
    }),
    // #73 — `update_plan` carries the WHOLE plan every time, so the newest one in the
    // rollout is the current state and no fold (and no hook) is needed.
    taskList: Object.freeze({
      source: 'transcript',
      readPlan: taskListLib.parseCodexPlan,
    }),
  }),
});

// Every agent submits; only the details differ. The default also splits the CR: a
// session with no recorded agent is very often an interactive TUI anyway (the user
// typed `claude` at a bare shell), and both TUIs we know fold a long read into a paste.
// It is safe for a real plain shell too — splitTrailingCr only ever touches a frame
// that is text ENDING in CR (a bulk submit/paste); ordinary char-by-char typing sends a
// LONE CR, which is never split. The cost is `gapMs` before the command runs.
//
// `bracketAbove` is deliberately NOT defaulted, and that asymmetry is the point: splitting
// a CR is invisible to anything that does not need it, while wrapping a body in
// `ESC[200~…ESC[201~` is only correct for a reader that understands the sequence. A real
// plain shell whose readline has bracketed paste off would take the markers as literal
// text — `[200~` pasted in front of the command — so the one agent that measured the
// need declares it, and everything else keeps the bytes it has always been given.
const DEFAULT_SUBMIT = Object.freeze({ gapMs: 150, crBurstsAsPaste: true });

// #179 — NOT declared by default, and not by Codex. A submit can only be verified where
// something can vouch for it, and Codex's OSC 9 channel cannot: it fires on exactly two
// occasions, an approval and a FINISHED turn, so "a turn began" is unreachable through it
// by construction (see statusFromOutput below). Undeclared means the worker never watches,
// which is today's behaviour exactly — the same convention `readiness` follows.
const DEFAULT_SUBMIT_CONFIRM = null;

// A plain shell has no turn to interrupt — Esc there belongs to whatever is running (vim,
// less, a menu) and must never be read as "the agent stopped". Only a declared agent opts in.
const DEFAULT_INTERRUPT = Object.freeze({ onEscape: false });

const AGENT_IDS = Object.freeze(Object.keys(PROVIDERS));

function isKnownAgent(id) {
  return Object.prototype.hasOwnProperty.call(PROVIDERS, id);
}

// The submit policy for a session's agent. `null` (plain shell) and unknown ids fall back to
// DEFAULT_SUBMIT — which also splits, since ordinary char-by-char typing sends a LONE CR and
// is never touched; only a bulk frame ENDING in CR (a submit or a paste) is.
function submitPolicy(agentId) {
  const p = isKnownAgent(agentId) ? PROVIDERS[agentId] : null;
  return (p && p.submit) || DEFAULT_SUBMIT;
}

// Does an Esc keypress interrupt this agent's turn? `null` (plain shell) and unknown ids say
// no, so Esc in vim or a pager can never be mistaken for "the agent stopped".
/**
 * #179 — the submit-confirmation policy for a session's agent, or null when the agent
 * declares none (Codex, plain shells, anything unknown). A null answer means "never
 * watch", so an agent added without thinking about this is silent rather than noisy.
 */
/// #833 - does this agent announce a permission itself, after the hook that names who asks?
function announcesPermission(agentId) {
  return isKnownAgent(agentId) && PROVIDERS[agentId].permissionNotice === true;
}
function submitConfirmPolicy(agentId) {
  return (isKnownAgent(agentId) && PROVIDERS[agentId].submitConfirm) || DEFAULT_SUBMIT_CONFIRM;
}

function interruptsOnEscape(agentId) {
  const p = isKnownAgent(agentId) ? PROVIDERS[agentId] : null;
  return !!((p && p.interrupt) || DEFAULT_INTERRUPT).onEscape;
}

// The process image name that identifies this agent running inside a PTY, or null when
// the agent has no such notion. Lets the caller find a session's OWN agent process
// without knowing anything agent-specific itself.
function processNameFor(agentId) {
  const p = isKnownAgent(agentId) ? PROVIDERS[agentId] : null;
  return (p && p.processName) || null;
}

/** #470 - how [agentId]'s death is told from a deliberate exit (`agentExit`), or null when it
 *  declares nothing: undeclared means never judged dead. */
function agentExitPolicy(agentId) {
  const p = isKnownAgent(agentId) ? PROVIDERS[agentId] : null;
  return (p && p.agentExit) || null;
}

// The id of the CONVERSATION a transcript path holds, or null when this agent has no
// such notion (a plain shell) or the path doesn't look like one of its transcripts.
//
// Why this exists: a conversation needs an identity ON THE WIRE, and only Claude had
// one (`claudeSessionId`). A Codex session's conversation was anonymous, so nothing
// downstream could tell that the session had moved to a DIFFERENT conversation — the
// server cached a resolved path with nothing to invalidate it (fixed in 1.45.1 with a
// TTL), and the companion cached the turns themselves with nothing to invalidate them
// either, which is the same bug one layer up: a live terminal beside a chat lens
// showing yesterday. Both need the same missing fact, so it is derived once, here.
function conversationIdFromPath(agentId, p) {
  const provider = isKnownAgent(agentId) ? PROVIDERS[agentId] : null;
  if (!provider || typeof provider.conversationIdFromPath !== 'function' || !p) return null;
  return provider.conversationIdFromPath(p);
}

// May a caller cache this agent's resolved transcript path for the life of the session?
//
// True only when the path is a pure DERIVATION (Claude: cwd + conversation id). An agent
// whose transcript is DISCOVERED — "the newest rollout matching this cwd" — can have a
// different, equally correct answer minutes later, so a cache must be re-checked or the
// chat lens serves whichever transcript happened to be newest the first time it was
// asked. Unknown ids default to STABLE so nothing about existing behaviour changes.
function transcriptPathIsStable(agentId) {
  const p = isKnownAgent(agentId) ? PROVIDERS[agentId] : null;
  return !p || p.transcriptPathStable !== false;
}

// Does this agent report its status IN BAND, as OSC 9 in its own PTY output?
//
// A plain shell (null) and every unknown id say NO, and that default is load-bearing:
// OSC 9 is a general terminal notification, so vim, a build script or `printf` can emit
// one. Only an agent that DECLARES the channel has its output read as status — nothing
// else can move a session's dot by printing an escape sequence.
function readsStatusFromOutput(agentId) {
  const p = isKnownAgent(agentId) ? PROVIDERS[agentId] : null;
  return !!(p && p.statusFromOutput && p.statusFromOutput.osc9);
}

// #147 — the composer marker proving this agent can receive a prompt, or null.
//
// null means "usable the moment the PTY exists", which is the RIGHT default and not
// merely a safe one: a plain shell (null agent) IS ready at its first prompt, and an
// unknown/future agent we cannot recognise must never be gated behind a marker that
// will never arrive — that would be a session permanently unable to submit. So the
// only sessions that wait are the ones whose provider states, from measurement, what
// waiting looks like.
function readinessMarker(agentId) {
  const p = isKnownAgent(agentId) ? PROVIDERS[agentId] : null;
  const m = p && p.readiness && p.readiness.composer;
  return m instanceof RegExp ? m : null;
}

// #404 - the marker that must FOLLOW the composer before the agent can take a CR, or
// null: undeclared means the composer alone is ready, which is today's rule exactly.
function readinessSettledMarker(agentId) {
  const p = isKnownAgent(agentId) ? PROVIDERS[agentId] : null;
  const m = p && p.readiness && p.readiness.settled;
  return m instanceof RegExp ? m : null;
}

// #316 - the footer a panel or menu prints in place of the composer, or null. Undeclared
// means the agent is never reported as "in a menu": Codex has not been measured.
function panelFooterMarker(agentId) {
  const p = isKnownAgent(agentId) ? PROVIDERS[agentId] : null;
  const m = p && p.readiness && p.readiness.panelFooter;
  return m instanceof RegExp ? m : null;
}

// May a 5h auto-resume arm for this agent (#138)?
//
// A plain shell (null) and every unknown agent say NO, and that is the correct
// default rather than a cautious one: a shell has no usage cap to be blocked by, so
// there is nothing for a resume to mean.
function armsAutoResume(agentId) {
  const p = isKnownAgent(agentId) ? PROVIDERS[agentId] : null;
  return !!(p && p.autoResume && p.autoResume.arm);
}

// #630 - could ANY agent take a mid-turn note on this hook? The cheap check before the session is read.
function isHandoffNoteEvent(event) {
  return Object.values(PROVIDERS).some((p) => Boolean(p.handoff && p.handoff.noteEvent === event));
}

// May a session of this agent be handed off to a fresh one (#340)? A plain shell and
// every unknown agent say NO: the rule reads a context occupancy, a turn start and a
// dashboard report, and an agent that publishes none of them can never qualify.
function handsOff(agentId) {
  return !!handoffPolicy(agentId);
}

// #443 - may web-terminal check in on an idle session of this agent (lib/check-in.js)? A
// plain shell and every unknown agent say NO.
function checksIn(agentId) {
  const p = isKnownAgent(agentId) ? PROVIDERS[agentId] : null;
  return !!(p && p.checkIn && p.checkIn.supported);
}

// #540 - the cheap model tier the check-in's pre-check asks, or null when the agent declares none.
function cheapModel(agentId) {
  const p = isKnownAgent(agentId) ? PROVIDERS[agentId] : null;
  return (p && p.oneShot && typeof p.oneShot.cheapModel === 'string' && p.oneShot.cheapModel) || null;
}

// #393 - the agent's context-budget and compaction-record declarations, or null when it
// declares none (lib/context-budget.js). A plain shell and every unknown agent say none.
function contextBudgetPolicy(agentId) {
  const p = isKnownAgent(agentId) ? PROVIDERS[agentId] : null;
  return (p && p.contextBudget) || null;
}
function compactionRecord(agentId) {
  const p = isKnownAgent(agentId) ? PROVIDERS[agentId] : null;
  return (p && p.compaction) || null;
}

// The agent's whole hand-off declaration (#340), or null when it declares none.
function handoffPolicy(agentId) {
  const p = isKnownAgent(agentId) ? PROVIDERS[agentId] : null;
  return p && p.handoff && p.handoff.supported ? p.handoff : null;
}

// The arity of the agent's launch flags (#360), or null when it declares none - and
// then no launch prompt is ever stripped from its commands (lib/launch-prompt.js).
function launchGrammar(agentId) {
  const p = isKnownAgent(agentId) ? PROVIDERS[agentId] : null;
  return (p && p.launch) || null;
}

// The 5h usage-limit prompt this agent blocks on, or null when it has none (#138).
//
// A plain shell (null) and every unknown agent say NO, which is what keeps a logfile
// that happens to contain the phrase from making us type into someone's shell — the
// same default that governs statusFromOutput above.
function usageLimitPromptFor(agentId) {
  const p = isKnownAgent(agentId) ? PROVIDERS[agentId] : null;
  return (p && p.usageLimitPrompt) || null;
}

// #190 - the startup selector family this agent parks on, or null when it declares
// none.
//
// A plain shell (null) and every unknown agent say NO, and Codex says no too. That
// is the standing convention rather than caution: Claude's behaviour is not evidence
// about Codex in either direction, its startup dialogs have not been captured, and
// an unmeasured marker is exactly what #143 shipped. Undeclared means never - today's
// bytes exactly, for everything but Claude.
function blockingPromptsFor(agentId) {
  const p = isKnownAgent(agentId) ? PROVIDERS[agentId] : null;
  return (p && p.blockingPrompts) || null;
}

// Does this agent's transcript record background commands that outlive a turn?
//
// A plain shell (null) and every unknown id say NO, and that default is what keeps the
// cost at zero for them: a shell has no transcript to resolve, so nothing is read from
// disk on their behalf. Only an agent that DECLARES the channel is scanned.
function hasBackgroundTasksInTranscript(agentId) {
  const p = isKnownAgent(agentId) ? PROVIDERS[agentId] : null;
  return !!(p && p.backgroundTasksInTranscript);
}

// #411 - how this agent launches an MCP SERVER through a shell, as the options
// lib/process-tree.js runningShellsUnder/liveWorkUnder take: `{ mcpServerShell,
// mcpPackageRunner }` (RegExps), or `{}` when it declares none. A plain shell (null), Codex
// and every unknown id get `{}`, which keeps the old rule for them: every shell under the
// agent is work.
function mcpLaunchFor(agentId) {
  const p = isKnownAgent(agentId) ? PROVIDERS[agentId] : null;
  if (!p || !(p.mcpServerShell instanceof RegExp)) return {};
  return {
    mcpServerShell: p.mcpServerShell,
    mcpPackageRunner: p.mcpPackageRunner instanceof RegExp ? p.mcpPackageRunner : null,
  };
}

// #366 - how to ask this agent's CLI for its background/dispatched agents:
// `{ bin, argv, timeoutMs, ttlMs }`, or null when it has no such listing. A plain shell
// (null), Codex and every unknown id say NO, so nothing is ever spawned on their behalf.
function backgroundListingFor(agentId) {
  const p = isKnownAgent(agentId) ? PROVIDERS[agentId] : null;
  return (p && p.backgroundListing) || null;
}

// #366 - the id of the agent that DECLARES a background listing, or null. The listing is
// machine-level (no per-session attribution), so the route that serves it has no session
// to read an agent from; asking here keeps server.js free of an agent id, like
// `statusPushAgent` does for the pushed status.
function backgroundListingAgent() {
  return AGENT_IDS.find((id) => !!PROVIDERS[id].backgroundListing) || null;
}

// Classify one OSC 9 body for this agent: 'approval' (the user is being asked
// something — the session is WAITING) or 'turnComplete' (the turn ended). Returns null
// when the agent does not read status from its output at all.
function classifyStatusNotification(agentId, body) {
  const p = isKnownAgent(agentId) ? PROVIDERS[agentId] : null;
  const cfg = p && p.statusFromOutput;
  if (!cfg || !cfg.osc9) return null;
  const re = cfg.approvalPattern;
  return re && re.test(String(body || '')) ? 'approval' : 'turnComplete';
}

// #73 — where this agent's task list comes from: 'hooks' (folded live from deltas),
// 'transcript' (the newest whole-list snapshot), or null when the agent has no task-list
// concept at all. A plain shell (null) and every unknown id answer null, so nothing is
// parsed or remembered on their behalf.
function taskListSource(agentId) {
  const p = isKnownAgent(agentId) ? PROVIDERS[agentId] : null;
  return (p && p.taskList && p.taskList.source) || null;
}

// One tool call from this agent's hook stream -> a normalised task-list delta, or null
// when the tool is unrelated (which is almost every call). Only agents whose task list
// is hook-sourced parse anything.
//
// `agentId` may be null, and that is the normal case at the hook layer: a hook arrives as
// a bare HTTP post carrying a session id, and asking the worker which agent that session
// runs would cost an RPC on EVERY tool call to answer a question the payload already
// settles — the tool names are themselves agent-specific. So a null id means "try every
// hook-sourced provider", the same discovery `resolveTranscriptFor` does. A KNOWN id is
// still authoritative and consults only that provider.
function parseTaskDelta(agentId, toolName, toolInput, toolResponse) {
  const ids = isKnownAgent(agentId) ? [agentId] : AGENT_IDS;
  for (const id of ids) {
    const cfg = PROVIDERS[id].taskList;
    if (!cfg || cfg.source !== 'hooks' || typeof cfg.parseDelta !== 'function') continue;
    const delta = cfg.parseDelta(toolName, toolInput, toolResponse);
    if (delta) return delta;
  }
  return null;
}

// Recover this agent's CURRENT task list from a slice of its transcript. Returns null
// for "unknown" — which callers must not confuse with "the list is empty", or a long
// turn that pushes the last snapshot out of the read window would blank a live panel.
function readTaskListFromText(agentId, text) {
  const p = isKnownAgent(agentId) ? PROVIDERS[agentId] : null;
  const cfg = p && p.taskList;
  if (!cfg || cfg.source !== 'transcript' || typeof cfg.readPlan !== 'function') return null;
  return cfg.readPlan(text);
}

// Which agent's account quota does a PUSHED status report describe? Exactly one provider
// pushes (Claude); a report that arrives on POST /api/claude-status is that agent's, even
// when the session carrying it declares no agent. Asking the registry keeps the attribution
// declarative — server.js never hardcodes an agent id (#56).
function statusPushAgent() {
  return AGENT_IDS.find((id) => PROVIDERS[id].pushesStatus === true) || null;
}

// Unknown ids fall back to the default rather than throwing: a session persisted
// before this field existed, or written by a newer server, must still render.
function getAdapter(id) {
  return PROVIDERS[id] || PROVIDERS[DEFAULT_AGENT];
}

// The agent catalogue the clients render (picker entries, per-agent colours).
function listProviders() {
  return AGENT_IDS.map((id) => {
    const p = PROVIDERS[id];
    return {
      id: p.id,
      label: p.label,
      color: p.color,
      // #210 - the composer marker, so a client can tell "the terminal is merely sitting
      // at the prompt" from "something else is on screen". Published as the regex SOURCE
      // for the same reason the label and the colour are published: this registry is the
      // one owner, and a provider that gains a marker has to reach both clients with no
      // release.
      //
      // A provider that declares none publishes null, and a client holding null must FAIL
      // OPEN -- show the terminal. Showing it is never worse than the behaviour before
      // #210; hiding it on a guess is how a session parked on a dialog goes invisible.
      // `.source` carries the PATTERN, not the flags - and that is fine only for as long
      // as no provider declares a flagged marker. Both consumers rebuild it flagless (the
      // spec with `new RegExp(...)`, the companion with Dart's `RegExp(...)`), so a
      // future /i or /m would be silently dropped at the client while still applying in
      // the worker. Publish flags too, or keep markers flagless.
      composerMarker:
        p.readiness && p.readiness.composer ? p.readiness.composer.source : null,
    };
  });
}

// Which agent does this shell command launch, or null when it launches none (a plain
// shell). Null is a real answer, not a failure: a `pwsh` session must not be labelled
// — or coloured, or scanned for a Claude conversation id — as though it were Claude.
function detectAgentFromCommand(cmd) {
  for (const id of AGENT_IDS) {
    if (PROVIDERS[id].detect(cmd)) return id;
  }
  return null;
}

// Does this command launch that specific agent? Callers that need "is this a Claude
// session" ask here rather than re-implementing the program-name regex.
function commandLaunches(agentId, cmd) {
  return isKnownAgent(agentId) ? PROVIDERS[agentId].detect(cmd) : false;
}

// The agent a session RUNS: the explicit pick made at create time wins, else it is
// inferred from the launch command, else null for a plain shell. Two-line composition,
// but it belongs here because it is the answer every endpoint owes about one session —
// and #119 is what happens when it lives in only one of them: `GET /api/sessions`
// resolved it (via the worker's sessionSummary) while `POST /api/sessions` echoed back
// only the explicit pick, so a session created with the picker on Auto came back
// `agent: null`. The companion's Chat gate reads that field, so the new session opened
// with no chat controls until a re-select re-read it from the list.
function resolveAgent(explicit, cmd) {
  if (isKnownAgent(explicit)) return explicit;
  return detectAgentFromCommand(cmd || '');
}

// Locate a session's transcript.
//
// `opts.discover` (default true) decides whether providers OTHER than `preferred` may
// be consulted when the preferred one finds nothing. Callers pass false when the agent
// was chosen EXPLICITLY: showing a Codex conversation for a session the user declared
// to be Claude is worse than showing none. It stays true for sessions whose agent was
// never recorded (the user typed `codex` at a plain shell prompt), so their transcript
// is still found.
//
// `makeIo(provider)` supplies that provider's rooted io, or a list of them when its transcripts
// live under more than one root (#821), tried in order; `validate(path)` re-applies
// the containment gate and returns '' for anything outside the provider's root.
// Returns { path, agent } — path '' when no provider found one.
function resolveTranscriptFor(session, preferred, makeIo, validate, opts = {}) {
  const discover = opts.discover !== false;
  const rest = discover ? AGENT_IDS.filter((id) => id !== preferred) : [];
  const order = [preferred, ...rest].filter(isKnownAgent);
  for (const id of order) {
    const provider = PROVIDERS[id];
    let ios = [];
    try { ios = [].concat(makeIo(provider)); } catch { continue; }
    for (const io of ios) {
      let candidate = '';
      try { candidate = provider.resolveTranscript(session, io) || ''; } catch { candidate = ''; }
      if (!candidate) continue;
      const safe = validate(candidate);
      if (safe) return { path: safe, agent: id };
    }
  }
  return { path: '', agent: isKnownAgent(preferred) ? preferred : DEFAULT_AGENT };
}

module.exports = {
  usageLimitPromptFor, armsAutoResume, blockingPromptsFor, isHandoffNoteEvent, handsOff, checksIn, cheapModel, handoffPolicy, launchGrammar,
  contextBudgetPolicy, compactionRecord,
  getAdapter,
  isKnownAgent,
  detectAgentFromCommand,
  commandLaunches,
  resolveAgent,
  resolveTranscriptFor,
  listProviders,
  statusPushAgent,
  submitPolicy,
  submitConfirmPolicy,
  announcesPermission,
  interruptsOnEscape,
  readsStatusFromOutput,
  readinessMarker,
  readinessSettledMarker,
  panelFooterMarker,
  hasBackgroundTasksInTranscript, mcpLaunchFor,
  backgroundListingFor,
  backgroundListingAgent,
  classifyStatusNotification,
  transcriptPathIsStable,
  conversationIdFromPath,
  processNameFor,
  agentExitPolicy,
  taskListSource,
  parseTaskDelta,
  readTaskListFromText,
  DEFAULT_AGENT,
  DEFAULT_SUBMIT,
  DEFAULT_INTERRUPT,
  AGENT_IDS,
};
