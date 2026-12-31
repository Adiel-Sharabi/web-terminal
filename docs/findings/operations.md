# Operations, gates, architecture, security and tests — the full text

Until 2026-10-26 these sections were `CLAUDE.md` itself. When `CLAUDE.md` became a
one-line-per-rule digest they were moved here **verbatim**, so nothing in them was
summarised away. The digest in `CLAUDE.md` is the current law; read the section here
for the reasoning behind a line, or before changing the gate, deploy path or security
rule it describes.

## Project Overview

Browser-based terminal manager with multi-server cluster support, WebSocket sessions, and PWA. Runs on Node.js + Express + node-pty.

## Pre-Commit Gates (MANDATORY)

Before EVERY commit, you MUST complete these checks in order:

### 1. Security Review

- Review all changed files for OWASP Top 10 vulnerabilities
- Check for: command injection, XSS, auth bypass, path traversal, secret exposure
- Verify no secrets (passwords, tokens, API keys) are committed
- Verify auth middleware covers all new routes
- Verify Bearer token endpoints validate tokens properly
- Check that user input is sanitized before use in shell commands, HTML, or file paths

### 2. Run Tests

```bash
npx playwright test
```
- ALL tests must pass before committing
- If tests fail, fix the issue first
- If new functionality was added, verify relevant test coverage exists

### 3. Syntax Check

```bash
node -c server.js
```

### 4. Bump Version

Bump the version of **whichever artifact the change touches** — this repo ships two, and the PR gate checks per-area:

| The change touches | Bump |
|---|---|
| anything outside `ai-terminal/` | `SERVER_VERSION` in `server.js` |
| anything under `ai-terminal/` | `version:` in `ai-terminal/pubspec.yaml` |
| both | both |

- Patch bump (1.0.x) for bug fixes
- Minor bump (1.x.0) for new features
- Major bump (x.0.0) for breaking changes

Docs- and CI-only changes still bump `SERVER_VERSION` — the gate deliberately keeps no list of "paths belonging to neither artifact", because such a list rots until it lets a real server change through unbumped. **Never bump `SERVER_VERSION` to satisfy a companion-only PR:** it publishes a server version whose server bytes are identical to the one before it, which destroys the identity the version exists to carry.

### 5. Update README.md

If new user-facing features were added, update `README.md`:
- Add to the Features list
- Add configuration docs for new settings
- Update the Architecture table if new files were created
- Keep the Multi-Server Cluster and PWA sections current

## Architecture

Three supervised Node.js processes. See `docs/ARCHITECTURE.md` for the full walkthrough.

- `monitor.js` — supervisor. Mints the IPC handshake token (`WT_IPC_TOKEN`), spawns worker + web, restarts on crash with exponential backoff (#793: reset after a run of at least `WT_MONITOR_HEALTHY_RUN_MS`, default 60 s - it never reset before, so every hot reload of a long-lived server.js waited the 30 s maximum and answered 502 meanwhile; `lib/restart-backoff.js`), rotates logs
- `pty-worker.js` — owns all `node-pty` sessions (binary mode), scrollback buffers, session persistence, Claude hook state. Survives `server.js` restarts
- `server.js` — Express + WebSocket, auth, cluster proxy, REST API. Stateless with respect to PTYs — all session state goes through IPC
- `lib/ipc.js` — framing + named-pipe / unix-socket transport for worker <-> web IPC (JSON control + binary PTY frames), handshake auth, backpressure (`WT_IPC_MAX_INFLIGHT`)
- `lib/worker-client.js` — high-level RPC/event client used by `server.js` to talk to the worker
- `lib/cluster-token.js` — pure HMAC-SHA256 mint/verify for direct terminal mode tokens (60s TTL, signed with the shared cluster bearer token)
- `lib/agents.js` — **AI-agent provider registry. The single source of truth for anything agent-specific.** See "Multi-Agent Support" below
- `lib/transcript.js` / `lib/transcript-codex.js` — per-agent transcript parsers emitting one shared typed turn shape
- `lib/codex-sessions.js` — resolves a Codex rollout by cwd; `lib/metrics-codex.js` — parses Codex usage from its rollout; `lib/submit-frames.js` — the pure submit-CR split rule
- `lib/submit-confirm.js` — the pure rules for VERIFYING that a submit reached the agent (#179): the gates deciding whether a submit is watched at all, and the line tracker that tells a prompt from a slash command. Its header carries the measurement that ruled alt-screen OUT as a blocked-state marker
- `lib/terminal-size.js` — the pure shared-PTY size rule (#146/#59): one PTY, many viewers, and the SMALLEST ACTIVE viewer wins. Applied in `server.js`, which owns the sockets (the worker only ever sees a count), so it hot-reloads
- `lib/scrollback-window.js` — the pure content-anchored scrollback walk (#178). **Served to `app.html` at `/lib/scrollback-window.js`** so the browser runs the same bytes `tests/scrollback-window.spec.js` pins, rather than a pasted copy. A port of the companion's `ai-terminal/lib/util/scrollback_window.dart` (#167), which stays the canonical write-up of the rule
- `lib/task-list.js` — the pure task-list rules (#73): status normalisation, the Claude delta fold, the Codex plan snapshot. See "The agent task list" below
- `lib/user-turn.js` — **the one owner of what a `role:user` turn IS**: `classifyUserTurn` (which turns a human actually TYPED) and `typedTextOf` (the characters they typed, which the chat lens's Queued echo matches on, #149). Its only import is the leaf `lib/ansi.js`, so `lib/transcript.js` can still use it without a require cycle
- `lib/ansi.js` — **the one owner of the escape-stripping rule** (`ANSI_RE`, `stripAnsi`), imported by `lib/transcript.js` (which re-exports it for `lib/speech.js` and `lib/transcript-codex.js`) and by `lib/user-turn.js`. A leaf: it requires nothing, so it cannot reintroduce a cycle. It exists because #192 briefly added a THIRD copy that had already drifted — `[0-9;?]` params instead of ECMA-48's `[0-?]`, letting a colon-form `ESC[38:5:196m` through a strip that claimed to remove it
- `lib/recap.js` — the pure session-recap rules: `condense`, `toolTally`, `summariseTasks`, plus a re-export of `lib/user-turn.js`'s `classifyUserTurn` for its existing importers — **change the rule in `lib/user-turn.js`, never here**. Serves `GET /api/sessions/:id/recap`. See "The session recap" below
- `lib/notification-shape.js` — the pure rules for a Claude `Notification` hook (#194 Gap 1): `classifyNotification` (permission / idle / **benign** / **unknown** — the last two were one silent `drop`), plus the redaction and rate rule for logging an unknown one. **Instrumentation only — it deliberately changes no behaviour**: `correctStaleStatus` never times out a `waiting` session at all since #230, against 5m for a `working` one, so promoting an unrecognised notification to a permission ask on a guess would park a session on a false "waiting" INDEFINITELY - the cost of that mistake went UP when the backstop went away, which is the one place #230 makes another rule stricter rather than looser
- `app.html` — unified single-page app (terminal + sidebar + settings). Polyfills `crypto.randomUUID` for plain-HTTP contexts. `?rtt=1` enables the per-keystroke RTT overlay
- `terminal.html` — legacy terminal-only page. **No longer served** (#218): `/s/:id` redirects to `/app/:id`, because this page neither gated input at `WS_INPUT_MAX` nor could render an `inputDropped` notice
- `lobby.html` — legacy lobby page (served at `/lobby`)
- `sw.js` — service worker for PWA caching
- `tests/security.spec.js` — auth, session CRUD, XSS, config security
- `tests/cluster.spec.js` / `tests/cluster-direct-mode.spec.js` / `tests/cluster-token.spec.js` — token auth, cluster API, proxy security, direct mode
- `tests/ipc*.spec.js` + `tests/worker-*.spec.js` + `tests/hot-reload.spec.js` — IPC, worker internals, hot-reload

## Features (high-level)

- Multiple terminal sessions, in-place switching, optional instant-switch (`keepSessionsOpen`)
- Session persistence across server + worker restarts (scrollback replay, binary-safe)
- Multi-server cluster (proxy by default; `directConnect: true` enables direct-terminal mode with signed short-lived tokens)
- Hot reload: killing only `server.js` leaves PTYs running; the new `server.js` reattaches over IPC
- PWA with mobile toolbar, IME-aware input, long-press menu
- Claude Code hook integration (status dots, notifications, session browser, image paste)
- Multi-agent sessions — Claude Code or Codex behind one provider registry (see "Multi-Agent Support")
- Optional latency instrumentation: `WT_LATENCY_DEBUG=1` env (server + worker) and `?rtt=1` query (browser overlay)
- Dev tooling under `scripts/` — typing probe, WS latency harnesses (do not edit without coordinating; sanitisation workstream owns these)

## Auth System

- Cookie-based session auth (primary, for browser users)
- Bearer token auth (for cluster inter-server communication)
- Tokens stored in `api-tokens.json` (gitignored)
- Cluster remote tokens stored in `cluster-tokens.json` (gitignored)
- Each server in cluster has independent credentials

## Key Security Rules

- Never expose passwords in API responses (always mask as `***`)
- API tokens have 90-day expiry
- Rate limiting on login attempts
- All new API routes MUST be behind auth middleware
- WebSocket auth supports both cookie and query-string token
- Cluster proxy MUST validate stored token exists before forwarding
- **A request to a peer is judged AFTER it is parsed (#767).** `lib/cluster-fetch.js` `peerUrlProblem` refuses, before any connection and with a fixed 400 that never echoes the path, a URL that is not a plain `/api/...` path: no dot segment (raw, `%2e`, double-encoded), no backslash (raw or `%5c`), no empty segment but a last one, no control character or `#`, no userinfo. `new URL` folds all of those, so the path sent was not the path built from the decoded route wildcard. One rule, no allowance for a dot segment that stays under `/api/`. Gates: `tests/cluster-fetch.spec.js` (every spelling, plus an enumeration that whatever is accepted parses to the same origin and segments) and `tests/cluster-proxy-query.spec.js` (through the real proxy, the peer stub sees nothing).
- Never pass unsanitized user input to `term.write()`, `execFile()`, or HTML
- **A route that WRITES config must first prove it could READ it** (#257, #264). A
  `config.json` that exists but will not parse throws inside the *first* branch of the
  startup load, so the `config.default.json` fallback is never reached, `config` stays `{}`
  and `PASS` lands on the `'admin'` literal — which makes `needsPasswordChange()` true on an
  **established** server and opens `POST /api/setup`. Read-mutate-write over that `{}` then
  *replaces* the file: `/api/setup` leaves `{user, password}` and the cluster is gone,
  `/api/cluster/register` leaves `{cluster:[…]}` and the **credentials** are gone, so the
  next restart boots on the default password. `readConfigResult()` separates ABSENT from
  UNREADABLE; absent still writes (a real first run, and every CI checkout), unreadable is
  refused with the file byte-identical on disk. The refusal names no server path — the log
  does, the response does not. Gated against the SOURCE, not just per route, because #264 IS
  #257 found again four weeks later on two routes no behavioural test could have covered:
  `tests/issue264-config-write-paths.spec.js` fails on any `writeConfig()` inside a route
  handler that has no `readConfigResult()` guard above it.
  - **Still open, and it is the more serious half:** whether a corrupt `config.json` should
    be allowed to drop a running server to the default password *at all*. That is a startup
    question, not a write-path one. Note `/api/setup` is **not** literally unauthenticated —
    the middleware exempts it only after a session cookie verifies, or a valid API token
    passes the `Bearer` / `?token=` branches beside it — but the corruption is what hands
    out the credentials to get in: `PASS` **and** `_USER` both fall back to `admin`, and the
    startup banner prints `Auth: admin:***`.

## Test Config

- Tests run on port 17681 with credentials: testuser / testpass:colon
- Uses Playwright for both API and browser tests
- Test config in `playwright.config.js`
- Tests backup/restore config.json but overwrite the password hash — re-apply the correct password after running tests
- **`WT_CONFIG_FILE` redirects the config path outright**, for all three supervised
  processes — `server.js`, `pty-worker.js` and `monitor.js` derive that path independently,
  so an override honoured by only some of them would not isolate a test, it would split one
  live setting across the tree. Same shape and same reason as `WT_CLUSTER_TOKENS_FILE` and
  `WT_CLAUDE_METRICS_FILE`: a test that has to
  drive a *destructive* config path needs a file of its own, and redirecting is stronger
  than backing the real one up, because an interrupted run never reaches its restore.
  `tests/issue264-config-write-paths.spec.js` needs it — `POST /api/setup` opens only on a
  server whose PASS is the default, which the suite's own server is not and must not become,
  so that half spawns an isolated `server.js` with its own config, port, pipe and data dir.
- **`config.test.json` is DELETED at the start of every run** (`playwright.config.js`, #240).
  It is gitignored, so it is per-machine state no checkout restores and `global-teardown.js`
  does not cover it — whatever the last run left was what the next one started from, forever,
  on that machine alone. Deleting puts each run in the state a fresh CI checkout is already
  proven green from. It cannot live in `global-setup.js`: Playwright runs plugin setup, where
  `webServer` lives, BEFORE globalSetup, so `server.js` would already have read the poisoned
  file — and `_refreshLiveConfig` skips a file that is missing, which would pin the stale
  values in cache for the whole run instead of clearing them.

## Deployment & Operations


- Server auto-starts on boot via scheduled task or Startup shortcut — both use `wscript.exe` + `start-server.vbs` to run hidden (no console window flashing)
- **node-pty is pinned EXACTLY to `1.1.0` (#418), gated by `tests/node-pty-pin.spec.js`.** 1.1.0 has a native crash under create/kill churn (an unlocked handle vector in conpty.node), fixed only in 1.2.0-beta.13+. But every 1.2 build bundles ConPTY 1.25, which queries the cursor position on every resize and withholds input until answered: two viewers double-answer into the shell, none holds input. Do not loosen the pin or upgrade until the worker has a plan for that query; the measurements are in `input-submit.md` (#418). Changing node-pty needs `npm ci` and a COLD restart, and the running worker keeps its `conpty.node` mapped (npm cannot replace it in place).
- **A cold restart is gated on the runtime deps loading — and that gate exists because it once turned a wedge into an outage.** `scripts/cold-restart.ps1` runs `scripts/check-deps.js` (it *loads* `node-pty` / `express` / `express-ws`, since `require.resolve` succeeds on a package whose native binding is broken) **before the first kill**, and aborts without touching anything if they fail. Rationale: a running Node process serves already-loaded modules from **memory**, so a box whose `node_modules` was destroyed hours ago still answers HTTP 200 and still streams PTYs — while a fresh worker cannot even start (`Cannot find module 'node-pty'`, exit 1), the monitor burns its 5-crash budget and exits, and `server.js` goes with it. **A wedged worker still owns live PTYs; a monitor that gave up owns nothing.** Use `scripts/cold-restart.ps1 -CheckOnly` to audit a peer's tree over `/api/exec` without disturbing it.
  - **NEVER junction or symlink `node_modules` into a git worktree.** `rmdir /s`, `Remove-Item -Recurse` and `git worktree remove --force` all **follow a directory junction and delete the target**. On 2026-07-30 a session did exactly that — `mklink /J <worktree>\node_modules C:\dev\web-terminal\node_modules`, then tore the worktree down — which gutted production (`express` gone, `node-pty` left without `package.json`/`lib`), stalling on the files the live worker held open. Give a worktree its own copy, or invoke the real path (`node ../../node_modules/@playwright/test/cli.js`). To remove an existing junction, delete the **link** with bare `cmd /c rmdir <link>` (no `/s`).
  - **Symptom to recognise:** `/login` returns 200 while everything stateful times out, `error.log` floods with `RPC listSessions timed out after 30000ms` whose *first* entry is `Failed to create session`, `worker.log` stops dead at that instant, and the worker sits at **0% CPU** with a child `OpenConsole.exe` that has no `bash.exe` sibling. That is a blocked worker event loop, not a network or auth fault. Recovery: stop the worker (that releases the lock), `npm install`, relaunch — killing the stillborn `OpenConsole.exe` does **not** help.
- **Cold-restart practice — when running a cluster, drive a server's restart from a *different* server via its `/api/exec` endpoint** (authenticated with that peer's bearer token). This isolates the kill logic from the process being killed, so a bug in the kill script can't silently leave the target offline. Do it in two phases: (1) `git fetch --all && git pull --ff-only` and verify the new `SERVER_VERSION` on disk (non-disruptive, safe to retry); (2) a detached PowerShell script that kills monitor + worker + server and relaunches `start-server.vbs`.
  - The kill filter must match `server.js` / `pty-worker.js` by their full path with `-like` (NOT `-match` — the `\p` in `pty-worker.js` is read as a malformed `\p{...}` regex Unicode class). `monitor.js` has no path in its CommandLine, so identify it by the ParentProcessId of the matched server/worker rather than by name.
  - Because the `/api/exec` request runs *inside* the server being killed, the request dies mid-response. Write the kill script to a temp file and launch it detached (`start /b powershell -WindowStyle Hidden -File ...`) so it survives the parent's death.
- **To restart manually without a driver (last resort only):**
  1. Identify the monitor and server PIDs:
     `powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Select-Object ProcessId,CommandLine | Format-Table -AutoSize -Wrap"`
  2. Kill ONLY the monitor.js and server.js PIDs (do NOT use blanket `taskkill /F /IM node.exe` — it kills MCP servers, PM2, and other unrelated node processes, and may fail to kill the monitor before the new one starts):
     `powershell -NoProfile -Command "Stop-Process -Id <monitor_pid>,<server_pid> -Force"`
  3. Wait 2-3 seconds for ports to release, then start fresh:
     `wscript start-server.vbs`
- **NEVER use `taskkill /F /IM node.exe` to restart** — this is a blanket kill that races with the VBS launcher and can leave an old monitor alive while starting a new one, causing a dual-monitor crash loop (both monitors fight over port 7681, each restart spawns pty sessions that flash console windows)
- **Bash shell flag escaping:** In Git Bash, Windows flags like `/F` are interpreted as Unix paths. Use double slashes: `taskkill //F //IM node.exe`. Or use PowerShell commands instead.
- **NEVER run `node server.js` or `node monitor.js` directly** — console-subsystem executables flash windows on Windows. Always use the VBS launcher
- Session 0 (scheduled task with S4U) may have a stale PATH — if CLI tools aren't found in spawned terminals, kill node.exe and run `wscript start-server.vbs` from a user session instead
- Server listens on port 7681, config in `config.json` (gitignored password hashes)
- **Restart hold (#359 / #406 / #407)** — `lib/maintenance.js` owns every rule, `server.js` (`_maint`, the 3 s tick, `/api/maintenance/*`) the I/O, `scripts/wt-maintenance.js` the CLI.
  - **It ASKS, never orders (owner, 2026-10-30):** a cold restart without a reboot is fine only when every running session agrees; "no" and "later" are accepted. Evidence: holds set on XPS and Office for the 1.91.2 deploy made every prompted session stop its work, and both were cancelled by hand.
  - **The answer is STATE, never prose:** the session runs `node <abs>/scripts/wt-maintenance.js answer yes|no|later [--minutes N] [--reason ".."]` (its own `$WT_SESSION_ID`), which POSTs `/api/maintenance/answer` behind auth. Body checked strictly (enum; `minutes` clamped 5..240, default 30; `reason` clipped to 200 and stripped of C0/DEL/C1 controls; the session must be tracked AND already asked, else 404/409; no hold -> 409). The reason is shown, never typed into a terminal.
  - **Verdicts:** `ready` = said yes + turn ended after the question + nothing running (a plain shell keeps "nothing running"). `no` -> `declined` until the hold is cancelled or a new prepare. `later` -> `deferred`, re-asked when due and idle, at most `MAX_ASKS` (4) asks. Asked, turn over, no answer -> stays `answering` ("told; has not answered"). An agent the hold does not track is `not-told`, never ready; the tick registers it (`trackSession`) so it is asked like the rest.
  - **Cancel tells the sessions:** `DELETE /api/maintenance` types a "called off" notice into every session the hold had asked, once idle at its composer (`_maint.off`, 15 min bound like `back`). A second cancel with no hold keeps the notices still owed.
  - **Prompts stay under 512 BYTES** (Claude's `submit.bracketAbove`, #213; over it the text is a bracketed paste and delivery hangs on the hook prompt still starting with the tag). The typed reason is clipped to 30 chars; the hold keeps the full one. The script path is absolute with forward slashes.
  - **#844 - a restored session has had no hook, so its status is `active`, not `idle`.** Measured 2026-12-22 (Claude Code 2.1.355, server 1.198/1.199): after a cold restart of ShoshanaNew 1 of 4 told sessions got the "back" notice (the one that became idle), on Home 0 of 3 in 4 min; the rest sat at their composer, and the gated prompt route refused them `not-idle` too. `promptBlock` now takes `active` as at the composer, only with the worker's `composerUp`: the composer marker really SEEN (`markerSeen`, lib/agent-ready.js), never the 45 s fallback's guess, which may be a bare shell (a prompt there runs as a command), and nothing entered into it since (`_composerUsed`: a CR, LF, Ctrl-C or Ctrl-D with no hook after it could mean mid-turn, a dialog, or an exited agent). Absent from an older worker = refused as before, so it needs the COLD restart. An agent known to have exited (`agentGone`) is judged as the shell it left, and never typed into. The check-in, the hand-off and the close still ask for `idle`.
  - **#406:** the hold records the worker (`ping` -> `pid`, `startedAt`; `lib/worker-client.js` `workerIdentity()`); a different worker is a restart even with no sessions to vote, a hot reload keeps the worker. A hold made against an older worker (no field) clears when the worker now running started after it. `pty-worker.js` 0.9.0: COLD restart.
  - **#411 - an npx MCP server is not "running work".** "MCP servers are never a shell" was false: a server whose command is a `.cmd` shim is launched by Claude's MCP transport (cross-spawn) as `<comspec> /d /s /c "npx ^"-y^" ^"firebase-tools@latest^" ^"mcp^" ..."` directly under `claude.exe`, and npx starts a SECOND `cmd.exe` below it. Seen 2026-11-01 on Home and XPS: two sessions that said yes read `busy: still running: cmd.exe` forever, so the hold never went SAFE. Measured again on XPS 2026-11-05 (Claude Code 2.1.318, firebase plugin, 2.8 s after the agent). Fix: the agent declares the shape (`lib/agents.js` `mcpServerShell`, served as `mcpLaunchFor(agent)`); `runningShellsUnder`/`liveWorkUnder` drop a shell whose PARENT is the agent and whose command line matches, plus, only when the launch's command token is a declared package runner (`mcpPackageRunner`) and its child is node, that runner's one shell hop (npm 7+ npx always starts the bin through `cmd /d /s /c <bin>` from its node). Under any other `.cmd` (a global server shim) the node below IS the server, so its shells stay work (final-gate finding). Strictly the shape means "a cross-spawn .cmd launch with arguments", which only the MCP transport produces directly under claude.exe today. Anything deeper - a build an on-demand command server runs - is still work, as it already is under a server launched as plain `node`. Claude's own PowerShell tool is also `cmd.exe /d /s /c` but continues `""...chcp.com"`, so it never matches. Fails toward busy: no declaration (Codex), an unreadable command line, a no-argument server, or the shape anywhere but directly under the agent all still count as work.
  - **#410 - a yes that stays busy is asked about it, ONCE.** A session that said yes and ended its turn while a job still ran read `busy` forever and nobody was told. Now the tick reads the work wherever it decides the verdict (`workDecides`: the session would be READY if nothing ran - a yes with its turn over, or a plain shell) and folds it into `busySince` (`noteWork`: stamped when the session first reads BUSY, cleared when it reads anything else, unchanged on `null` = could not tell; BUSY is `verdict()`'s state, never a second copy of its rules). After `NUDGE_AFTER_MS` (5 min) BUSY, idle at its composer (`canPrompt`), it gets ONE tagged follow-up (`busyPrompt`, under 512 bytes - only the work list is shortened): what runs (a shell as `<name> pid <pid>`, a transcript task by its description), since when, and "stop it, or answer later --minutes N / no". Stopping it needs no answer; the hold sees the work end. Delivery is its tagged UserPromptSubmit (`nudgeDeliveredAt`, without touching the yes or its turn end); a `submitUnconfirmed` retypes it, at most `MAX_TRIES` in all. A new job after a delivered follow-up earns no second one; a "later" re-ask starts afresh. Status says `said yes, but still running: X since HH:MM; asked about it at HH:MM` (since = the work's own oldest start, else `busySince`) and serves `busySince`/`nudgedAt`. Known limit (measured 2026-11-05, Git Bash): an MSYS program backgrounded from bash (`sleep 120 &`) is orphaned out of the Windows tree - its forked parent exits on exec - so the snapshot cannot see it; a native program (`ping &`) keeps a `bash.exe` stub above it and is seen.
  - **#440 - a recycled pid is not this session's work; the prompt's own git is (briefly).** The #410/#407 specs flaked on CI (3 of 5 master runs, 2026-11-06..09). Reproduced locally 2 of 15 with the subtree dumped on every work read (2026-11-09, Home, Git for Windows bash, node-pty 1.1.0); two causes, both seen. (1) **A recycled pid** - Windows keeps a dead parent's pid in `ParentProcessId` and reuses pids, so a powershell.exe started 07:30 by another job hung under the ping's bash stub started 07:38, and the busy list read `powershell.exe pid N, PING.EXE pid M`. The product counted someone else's process as this session's work: the hold stays BUSY on it and the follow-up asks the agent to stop it. Fix: every walk in `liveWorkUnder` (the no-agent chain, the agent check, and `runningShellsUnder` through `opts.startSane`) drops a child that started before its parent (descendantsOf's #152 guard); a row with no start time keeps its link. The badge's own `runningShellsUnder` call is unchanged. (2) **The prompt's helpers** - Git Bash draws each prompt through `$(__git_ps1)`: a chain of forked `bash.exe` (each one child, same image) ending in `git.exe`, so the no-agent chain rule follows it to `git.exe`. A snapshot taken during the FIRST prompt, before the launch had started ping, showed only that chain, and a snapshot is served for its 15 s TTL, so the spec's "any busy" wait accepted it and the follow-up named `git.exe`. With ping running, a prompt redraw lists `[bash stub, bash stub]` instead. That is a transient TRUE reading and the safe error (busy for one TTL; a 5-minute follow-up needs every read busy), so the product keeps it: a minimum age would fail OPEN on a build that just started. The specs wait for the ping by name, before and after the follow-up (`untilVerdict`, which also prints the last verdict on a timeout). The #407 "yes to make the agent ready" CI timeout left no verdict to read; cause (1) explains a permanent busy, so it is the likely one - unproven. Known residuals: the badge's and #443's path (`sessionRunningShells` -> `runningShellsUnder` without `startSane`, feeding the rows' `backgroundTasks` field) still takes a recycled pid by design - there it errs toward showing a chip and keeping a self-wait fresh, never toward killing work; and in the fall-back DST hour `[DateTimeOffset]CreationDate` reads the ambiguous local time as standard, so a child can read older than its parent and real work can be dropped once a year - the same exposure #152's rollup already has.
  - **Deploy note:** a hold already open under the OLD wording reads `answering` forever after the hot reload (its sessions were ordered, not asked) — cancel it and prepare a new one.


### Only the monitor starts a web (#579, 2026-11-26)

Outage: a session rolled out a change with `POST /api/restart` on all six machines. The route predated `monitor.js`: it ran `pm2 restart web-terminal` (failing, but leaving a PM2 daemon) and then spawned a detached `server.js` before exiting 0. The monitor restarts a clean exit too, so two webs raced for the worker's pipe, which takes ONE client (`lib/ipc.js` `_onSocket` destroys a second). The orphan won; each monitor-started web crashed on an unhandled `EPIPE` writing its handshake, and after 5 in 300 s the monitor stopped the web for good. Every box still answered, served by an unsupervised orphan with `stdio: 'ignore'` (no logs). 85 minutes later `hot-reload.ps1` on the five peers killed the orphans; nothing respawned them: 502 everywhere, and `/api/exec` gone with them, so recovery needed hands on each machine.

Rules since: `/api/restart` exits through `gracefulShutdown` and lets the monitor restart it (`tests/issue579-restart-no-orphan.spec.js`). `hot-reload.ps1` refuses a server.js whose parent is not a running `monitor.js` (exit 3, nothing killed; `tests/hot-reload-guard.spec.js`) and runs the same `check-deps.js` gate as `cold-restart.ps1`. A spent web crash budget is a pause of `WT_MONITOR_WEB_COOLDOWN` (default 5 min) with a fresh budget after it, not a permanent stop (`tests/hot-reload.spec.js` #579). Still a stop: the worker's own crash budget, and a web exiting 2 (port in use), which is the dual-monitor guard.

**JSON answers are gzipped when asked (#793, `lib/json-gzip.js`).** A JSON body of 1 KB or more goes out with `Content-Encoding: gzip` only to a client whose `Accept-Encoding` takes gzip (the companion, browsers, Node fetch); node:http scripts, curl without `--compressed` and the cluster proxy's own peer reads (`lib/cluster-fetch.js` sends no Accept-Encoding) get plain JSON. Measured 2026-12-21 on Office: a Mission Control refresh (now, home, efforts, supervisor state, sessions) 852 KB -> 145 KB for ~15 ms of CPU. Pages, files and streams are never touched.
### Windows Console Flashing Prevention

Three layers prevent console window flashing on Windows:
1. **VBS launcher** (`start-server.vbs`) — `wscript.exe` is a GUI-subsystem exe, launches node hidden (window style 0)
2. **`useConptyDll: true`** in `pty.spawn` — uses the bundled `OpenConsole.exe` instead of the system ConPTY API (which on Windows 11 delegates to Windows Terminal, causing visible flashes)
3. **`windowsHide: true`** on all `execFile`/`execSync` calls — prevents git, powershell, and other child processes from creating console windows

## Development Rules

- **Every code change must be backed by tests** — write failing tests first, then fix, then verify all tests pass
- **Never stop or restart the production server** without explicit user permission
- **All tests must pass before committing** — no exceptions
- **No secrets in commits** — passwords, tokens, API keys must never appear in tracked files
- **No personal info in tracked git** — personal data, machine-specific paths, and user-identifying info must stay out of version control

## Testing Notes

- `diagnostic.spec.js` and `mobile-debug.spec.js` require special env vars/setup and are excluded from default `npx playwright test` runs
- `diagnostic.spec.js` needs `DIAG_PASS` env var and its own config: `DIAG_PASS=yourpass npx playwright test tests/diagnostic.spec.js --config playwright.diag.config.js`
- CI (#802): `.github/workflows/ci.yml` `changes` job reads the PR's file list from the API; only `ai-terminal/**` => `test` is skipped (not failed), a list it cannot read runs the suite, master/dispatch always run. `test` is a 6-runner matrix (fail-fast off, `playwright-report-<i>` artifact on failure). #810: `--shard` balances by test COUNT while the time sits in a few heavy specs (measured per shard on the 4-way split: about 24-27 / 23-27 / 10 / 14 min, plus 3-4 min setup), so `scripts/test-shard.js <i>/<n>` takes the file list from Playwright's own `--list` and places each spec file in exactly one shard, longest first by `tests/spec-durations.json`; a spec with no time weighs the median and still runs. Refresh the table from a green run: `gh run download <run id> --pattern 'spec-durations-*' --dir <new empty dir>`, then `node scripts/test-shard.js --update <dir>` (`--plan <n>` prints the predicted minutes; over 15% unmeasured specs prints a CI warning). The total is `strategy.job-total`: adding a runner is one number in `ci.yml`. Companion files a server spec reads (`ai-terminal/scripts|third_party`, `lib/util/{notify_levels,launch_command,scrollback_window,attach_overlap}.dart`) count as server changes; known residual: `control-bytes.spec.js` scans all of `ai-terminal/lib|test`, so a control-byte literal there is caught only by the master run. Renames count both names. Companion-only PRs merge on fast checks + companion build + local full `flutter test`.
- Tests run serially (`workers: 1`): every spec shares one test server (before #421 a hard 10-session limit also failed parallel runs; it is now soft)
- **The suite is NOT flaky — it was a real bug, now fixed.** The server binds `127.0.0.1` while the suite addressed `localhost`, which resolves to `::1` first; the first connection of a run surfaced `ECONNREFUSED ::1:17681` on whichever spec sorted first, so a *different* spec failed each run. Everything in `tests/` and `playwright.config.js` now uses `127.0.0.1` and an explicit `url:` readiness probe. If a spec fails intermittently, look for a real cause — do not write it off as flake
- **Suite clients keep no idle connection (#616, `tests/no-pooled-sockets.js`).** Node's server announces `Keep-Alive: timeout=5` and closes an idle connection at **6 s** (measured: 6003-6015 ms on 20.20.2 and 22.17.1); a Playwright request context pools sockets and ignores the announcement, so the request sent right after a 6 s pause failed in CI with `read ECONNRESET`. Reproduced on an isolated server: a server stall spanning the 6 s close, with the request sent into it, gave that exact error 3/3, and with no connection reuse 0/3. The product server keeps Node's default (no server fault)
- A one-off subset run (`npx playwright test a.spec.js b.spec.js`) can still hit a `webServer` startup race that the full suite does not. Confirm any single failure by re-running that spec alone before investigating it
- The `conpty_console_list_agent.js: AttachConsole failed` errors in test output are harmless node-pty warnings when killing sessions in Session 0 / test environment
- GitHub repo: `Adiel-Sharabi/web-terminal`

## Issue Workflow

When working through GitHub issues, use this process:
1. `gh issue list --state open` to check for new issues
2. Read each issue, assess clarity — comment if unclear
3. Reproduce the bug before fixing (do not fix what you can't reproduce)
4. Write tests first, then fix, then verify all tests pass
5. Use sub-agents for individual issue fixes to keep the orchestrator context clean
6. Commit and push when all tests pass

## Cluster

- `config.json` has a `cluster` array of `{name, url}` servers and a `publicUrl` for the local server
- `/api/cluster/sessions` merges local + remote sessions — must skip fetching from servers whose URL matches `publicUrl` to avoid session duplication
- Cluster auth tokens stored in `cluster-tokens.json`
- `passAllEnv` config option (default false) controls whether spawned shells get full or limited environment variables

### A down peer never holds up the cluster view (#715)

Measured 2026-12-16 on office-tests and Office with Home and ShoshanaNew offline (server 1.171.0, node 24.11): `GET /api/cluster/sessions` ~5.0 s on every read, Mission Control's `/api/mc/now` 5.2 s and `/api/mc/efforts` and `/api/mc/home` 10.2 s when read together (the companion's cold start reads all three), past the companion's 10 s client timeout - so the home never arrived while a peer was down, and the Now screen painted at 10 s. A single server's `/api/sessions`: 11-65 ms.

- **A peer fetch's timeout bounds the wait for the answer, connect included** (`lib/cluster-fetch.js`). `request.setTimeout` is an IDLE timer Node arms only once the socket has connected: with the peer's SYN unanswered it never fired (an asked 3 s cost 5 s; a bare TCP connect to an offline tailnet peer gives up at 21 s on Windows). The idle timer still covers the body after the answer starts, so a long relay is never cut. `tests/cluster-fetch.spec.js` reproduces the hung connect with a `lookup` that never answers.
- **The short view caches count from ARRIVAL** (`lib/settled-cache.js`, the cluster view and Mission Control's view). Counted from the start, a fan-out slower than its 1.5 s TTL was stale on arrival, and Mission Control's slots (`mcSlots`) ran a second fan-out right behind the view's: the 10.2 s.
- **A peer that was unreachable on its last read is answered from that record at once** while ONE background read re-checks it (`lib/peer-reads.js`, keyed per user since a live answer carries per-user direct-connect tokens). A live or never-read peer is waited for as before; a `needsAuth` record is never served from memory. Cost: a peer that comes back shows one read later.
- Rig check (one blackholed peer + one live local peer): 5.05 s on every read before; after, 3.05 s on the first read, then 0.04 s.

### Scoped tokens (#769, #763 item C)

A full API token is a key to everything, so a credential for ONE job (the Duet bridge: read the cluster, ask for a session to start or a message to be typed) is a separate kind. Measured design points, each with its gate in `tests/wt-scoped-token.spec.js` / `tests/wt-scoped-token-requests.spec.js`: (1) the store (`scoped-tokens.json`, hashes only, entries `{label, grants, created, expires}`) is read by the auth gate alone and re-read by mtime+size, so the CLI's mint and revoke need no restart; a missing, corrupt or wrong-shaped file is an EMPTY store (fail closed: every scoped call 401, full bearers and the cookie unaffected). (2) A token is revoked by its id (first 12 hex of its hash) because labels repeat: two tokens of one label are the normal state during a renewal, and a revoke by label would cut both. (3) The door is `lib/wt-grants.js`: method + path (decoded AND raw, no dot, empty or backslash segment, so `%2e`, `%2F`, `//` and `\\` cannot walk out of a rule) + a query rule; the spec holds an example for every rule and mutates it at each `/`. (4) A rule that files something is `peer:false`: through `/cluster/<peer>/api/...` the card would name THAT server's own credential, not the caller's. (5) `req._wtAuth.identity` is `scoped:<label>`, so `mcStartReq.askerKey` is the same for every token of a label and never equals a `bearer:` or `cookie:` identity: a bridge token labelled like the owner's bearer still shows `scoped:<label>` on its card, and the owner still approves it. (6) `/api/cluster/sessions` strips each row's direct-terminal token for a scoped caller (a copy; the cache is untouched), and the cluster proxy drops `token`/`dt` from the forwarded query in any spelling the query parser reads as them (`peerTokens.proxiedQuery`). (7) Test isolation: `WT_SCOPED_TOKENS_FILE` is `scoped-tokens.test.json` (git-ignored, reset per run, refused as a production name by `scripts/reset-test-run-files.js`; `tests/api-tokens-isolation.spec.js` gates each link).

**A bridge token renews by itself (#763).** Every token ended after its fixed life, and the #415 outage (all peer links dead on one day) is what that looks like when nobody remembers. The token itself stays the same and only its end moves, so nothing secret travels and the holder saves nothing: a rotating token would have to be written back into the secret store of a server outside the cluster. The auth gate renews AFTER it let the request in (`scopedTokenStore.renew`), under 30 days left (a third of a shorter life), for the minted life again; there is no route for it, so a holder cannot ask for more, and an ended or revoked token is refused before that line. Renewals are a file of their own (`scoped-tokens.renewed.json`, written by the server only): the store stays the CLI's, or a renewal could write back a token being revoked at that moment. It is an addition to the token's own end, never a replacement: it counts only over the end it was given for and within the token's own life from now (a hand-shortened end, a wrong value or a clock that ran ahead leaves the token its own end), an unreadable file is never written over (#264), a failed save is tried again after an hour, and a revoked token's renewal is dropped. The notice has its own push kind, `access-key`: the phone gets no words, and an `owner-wait` that names no session reads there as a request to approve. The cost, accepted: a stolen bridge token no longer dies by itself, only by `revoke --id`. A failed renewal is told by the server that holds the token (push at 14 days, 3 days, ended), because the holder may be the thing that is off. Gates: `tests/wt-scoped-token.spec.js` (rules, CLI), `tests/wt-scoped-token-renew.spec.js` (a real server), `tests/wt-gateway.spec.js` (each entry used at start).

**Enrolment by hash (#846).** `duet-bridge.js install` makes the token on the NEW host and sends an entry server only its SHA-256 (`wt-scoped-token.js enroll`, over `/api/exec`, or run locally when the entry is this server). The store keeps nothing but that hash anyway, so no secret ever travels: not in exec output, argv, a log or a temp file there. It is also why the id must be known BEFORE the call (it is the first 12 hex of the hash): with a server-side `create`, a lost exec answer leaves a live token nobody can name, under a label every bridge token shares. The script stays the store's only writer and there is still no HTTP route that registers one. Design points, gated by `tests/duet-bridge-cli.spec.js` (#846) and `tests/duet-bridge-kit.spec.js`: the server is picked by the ORIGIN of its url, never its name; a redirect is not followed; "registered" is read from the script's one JSON line, never from the exit code (a timeout and a refusal both give 1); the server's own `/self` is asked before the token file is published (on loopback when the entry is this server, which is picked by name, so the token never goes to the configured url), which is what catches a checkout whose store the server does not read (401: that one id is revoked); NOT a proof in every case: when `enroll` said ok and `/self` is down or redirects, the file is published anyway with a warning, and when `enroll`'s answer was lost it is published only if `/self` confirms; a re-run whose call never reached the store (transport, HTTP, no script) keeps the reused pending token, because the first run may have registered it; the pending token (`tokens/<Name>.token.pending`, owner-only) lets a re-run finish with the same hash, which `enroll` accepts without extending it. Known gap: the script's read-then-save has no lock, so two registrations within milliseconds on one server can lose one; `/self` catches the loss of our own.

### The Duet bridge's conversations are a transcript root (#821)

The bridge's Claude runs with its own `CLAUDE_CONFIG_DIR`, so its transcripts are under `~/.wt-bridge/claude-home/projects`, not the host's `~/.claude/projects`. The server refused that path from the hook and could not derive it from the conversation id, so `/transcript` was a 404; with the id known the companion reads a 404 as final and hides the Chat toggle. `getTranscriptRoots()` in `server.js` (the ONE list of readable roots) now adds the bridge's `projects` folder on a machine that hosts a bridge, and `resolveTranscriptFor` looks a session up in every root of its agent. Only `projects` is a root: `history.jsonl` and the login beside it stay unreadable. The worker still scans only the host's folder and does not need to: it keeps the id the hook reports. Reading the transcript also reads its background work, and a `wt_wait` the bridge's last process left behind never gets an end there, so `combineWork` drops a SERVICE session's `mcp` work: else it held every restart. Gate: `tests/bridge-transcript.spec.js`.

### One request gate over `REQUEST_CLASSES` (#771)

Start (#739) and message (#756) requests each held their own copy of "the credential that asked never approves" and "a request expires": one lived in `mcStartApprove`, one in the message branch of `supCardDecide`, and a third class would have been a third copy. `lib/mc-start-request.js requestRefusal` is now the ONE check, called once in `supCardDecide` before any class branch for an `approve` or `send` on a request card; `REQUEST_CLASSES` holds each class's allowance, answer `key` and decisions. **`close` is not a request class**: the supervisor's own R5 card (#469) has no asker and never expires, so putting its class in the table would make every R5 close card an un-approvable request that expires in an hour; the asked close is its own class `close-request`. Design points, each with its gate: a close request approves through the SAME gated close (`closeRefusal`), reading the target's clean close-out `at` from the latest scan, never the one at filing (an hour passes); a duplicate is answered before the allowance (a retry after a lost answer must read "already waiting", not 429); an id that handed off never closes its successor; a scoped credential may file with no asking session, so a card can hang on no session (a start request) and `cardRetirements` leaves it alone. Specs: `tests/mc-close-request.spec.js` (each Approve outcome, the family, the duplicate, a stub peer), `tests/mc-request-gate.spec.js` (walks every class through the route: the asker's Approve 403, past the hour 409; fails on a class with no fixture or a second copy in `server.js`), `tests/supervisor-cards.spec.js` (the card view and retirement), `tests/wt-scoped-token.spec.js` (the grant). Mutation-checked one gate at a time (PR notes).

### An Azure DevOps change is a card: one request, revision-tested, write-ahead (#777)

`POST /api/mc/ado-request` files the `ado-change` request class (the #771 gate, table row `key: 'applied'`); Approve (`mcAdoApprove`) holds the ONE `adoIo.write` call in `server.js` (`tests/mc-ado-request.spec.js` scans for it). Design points, each with its gate in `tests/mc-ado-request.spec.js` (pure rules), `tests/mc-ado-request-e2e.spec.js` (the routes against `tests/mc-ado-fake.js`, a fake that records every request) or `tests/mc-request-gate.spec.js`: (1) the card is written from what the server READ, never from the asker's words, with the asker's text prefixed on its own lines and escaped to HTML before it is sent (an agent that reads untrusted text must not be able to put markup, a hidden character or another line into what the owner approves); (2) the item is read again at Approve and a moved revision is shown to the owner again as a fresh card, never written over, and the update's own `test /rev` operation makes Azure DevOps refuse a race between our read and the write; (3) a card is ONE request: Azure DevOps applies a work-item update as a single revision, all operations or none, so a comment rides as the history field of the same request; **this atomicity and the `test /rev` operation are from Azure DevOps' documentation and are NOT measured: the fake implements them, it cannot prove them** (the write path is verified on the fake only, unless the owner approves one real card); (4) `applying` is journalled before the call, so a server that dies mid-request reads the card as `uncertain` (never applied twice, never "nothing changed"), and a timeout or cut connection is `uncertain` for a comment or a create and read back for an update; (5) the token never leaves `lib/mc-ado-io.js`: not in an answer, a card, a journal line or the cleaned words of an Azure DevOps error (`tests/mc-ado-request-e2e.spec.js` sweeps every answer and journal for it and checks that a redirect target saw no request). Trap, measured with the fake: after a request the client gave up on, a later `down()` reads ECONNRESET (12 of 12) instead of ECONNREFUSED; the spec stops the fake before any held request. **Final-review additions:** the write-ahead line must reach the disk before the request (`casesEvent` reports it; no line, no request, 409 `journal`), gated by e2e case 29 and, for ORDER (the line is already journalled while the request is in flight), case 20; the restart settle (`settleApplying` in `casesLoad`) by e2e case 17 over a real restart (`X.restart`). A timed-out update read back unchanged is pending but "may still land late" (the fake can commit after the hold, `applyAfterMs`): a second Approve reads the moved revision and retires "already holds", so one write at most; a card Dismissed in that window leaves the agent told "nothing was changed" while the late write lands: bounded by the `test /rev` op, not removed. Not measured: whether Azure DevOps normalises the HTML of a field (`&#39;`, `&quot;`), which only makes a timed-out update read `uncertain` or re-card (both safe). A re-card (`moved`) after the item's type changed is checked against the allow-list by state NAME only, not its category; the Completed/Removed category rule is enforced at filing.

### Peer token renewal (#415)

On 2026-11-03 every Office/XPS/office-tests link answered 401 on one day: all peer tokens had been minted in one sitting on 2026-08-04 with a fixed 90-day life and nothing renewed them; Home's links worked only because Home had been re-logged by hand that morning. Recovery needed no password: from Home, `POST <peer>/api/cluster/client-token` minted a fresh token on each peer and it was stored in the broken machine's `cluster-tokens.json` (now `scripts/cluster-relink.js`). The fix: the holder renews under 30 days left (`POST /api/cluster/token/renew`, old token valid for a 7-day grace). Review of the first cut found three ways it could still kill a link: a renewal whose answer was lost left the caller trusting a stored expiry while the peer had already cut its token to the grace (fix: the expiry is re-asked from the peer on every run), the WS proxy reconnected with the token captured at connect (fix: re-read on every reconnect), and the generic `/cluster/<url>/api/*` proxy forwarded the renew route, renewing the server's own token for whoever asked (fix: 403). `/api/cluster/sessions` flags a peer under 14 days. Pinned with a fake clock in `tests/peer-tokens.spec.js` (a year of 6-hourly runs never lets the held token expire) and end to end in `tests/cluster-token-renewal.spec.js` (the suite server as its own peer).

### Cluster resource leases (#412)

- **ONE authority, fail closed.** `leases.authority` names it (the same `config.json` block on every box resolves to `self` on that server). Every other server forwards `POST/GET/DELETE /api/leases*` with the cluster token it holds for the authority's url, stamping its own `{name, url}` as `holderServer`. Unreachable or unconfigured authority: `503`, nothing granted. Nothing on a holder's machine is stopped because the authority is quiet, and a returning authority runs `resume()` (every heartbeat clock restarts) so its own downtime expires nobody. TTL still counts: it is the holder's own declared lifetime.
- **A holder is checked only on a machine the authority knows.** `holderNodeOf` accepts a `holderServer.url` only when it is in the authority's OWN `cluster` list - a forged url is never fetched (no SSRF), and such a holder must heartbeat (`heartbeatSec 0` is refused).
- **Holder death, two paths.** The holder's server forwards `POST /api/leases/holder-ended` from `sessionExited` (every close, reap and crash goes through it) - immediate, best effort. The authority's 60 s liveness sweep reads `GET /api/leases/local-sessions` on each holder machine and releases a holder that machine no longer lists; a machine that does not answer releases nobody, and a lease asked for after the read began is never judged by it (its session may be younger than the list).
- **Cleanup lives on the machine that recorded it, never on the authority.** A pid means nothing elsewhere. Each machine's ledger (`lease-records.json`) is reconciled against the authority. Only a JSON `404` carrying the SAME `tableId` the entry was recorded with means "ended, clean up" (the table names itself on every `GET /api/leases/:id`); anything else keeps - an HTML 404 from a checkout without these routes, a deleted or replaced table (new id), another authority after a config move, a relay. Gate review 2026-11-03 found the first cut read ANY 404 as ended. The authority's `released-notice` is only a hint to reconcile now - it is never trusted alone, so it cannot make a machine clean up a live lease.
- **What cleanup may touch** (`lib/lease-cleanup.js`): a pid only while its creation time equals the one read when it was recorded (PID reuse), killed alone (no `/T`: Windows keeps a dead parent's pid in its children); a folder only strictly inside `leases.cleanupRoots`, re-checked at release, walked with `lstat` so a junction is unlinked and never entered, never one holding a `.git` DIRECTORY (a worktree's `.git` is a file), never one INSIDE a repository or worktree (any parent with a `.git`), never a `.git` folder, never this checkout, its parents or anything in it, never home or a drive root. There is no default root: with `cleanupRoots` unset no folder is removed (a default of the checkout's parent put every repo in `C:\dev` one record away). Only the holder's own machine may record (a pid is meaningless elsewhere), and a pid record is refused while the worker's pid is unknown. Tests drive real processes and real junctions (`tests/lease-cleanup.spec.js`).
- **No forwarding loop.** Every server-to-server call carries `x-wt-lease-hop`; a server that would forward such a call again answers `508` (two configs naming different authorities mid-move). `resolveAuthority` checks the server's own name before any url, so an unset or differently spelled `publicUrl` cannot make the authority forward to itself.
- **A grant is answered only once saved** (`commit`): a failed write leaves the table as it was and answers `503`.
- **Hand-off keeps the lease.** A session closed by its own hand-off (#340/#345, `handoff.state` closing/kept with a `successorId`) moves its leases to the successor (`transferHolder`) instead of ending them - the successor carries on the same work.
- **Only the holder ends or extends its lease** (`L.notHolder`): `DELETE /api/leases/:id` and `/:id/heartbeat` need the holder's machine (the forwarding server's `holderServer` stamp; none = the authority itself) AND its session (`holderSessionId`; a lease taken with no session is its machine's, released by a caller there naming none) - else `403`, the lease untouched. The authority's own endings (TTL, missed heartbeats, holder-ended, liveness) never ask. It stops one session ending another's VM by mistake (lease ids are public in `GET /api/leases`); it is not a credential - every caller's token can already run anything via `/api/exec`.
- **A queued `wt-lease.js acquire` without `--wait` leaves the queue**, so an agent that moved on is never granted a VM later.
- **A waiter survives a failure that may pass (#622).** On 2026-12-07 `acquire --wait` exited 2 on the first failed heartbeat (`the lease authority is unreachable`, `sent no JSON`, `fetch failed`) while the authority restarted, leaving a queue entry that could be granted to nobody. Now no answer, a 5xx, or a 200 with no lease in it is asked again while the wait has time left; a 4xx ends it; a grant is reported only from a lease actually read. The FIRST request is repeated only for a session holder (the table hands the same lease back; a `--no-session` repeat could make a second one). Time up and still failing: exit 2, after trying to leave the queue, naming the lease id when that failed too. Pinned in `tests/lease-cli-wait.spec.js`.
- **A failed call between servers leaves a line (#429).** On 2026-11-05 one heartbeat through Home came back `503` after about 5 s and neither Home's nor Office's log said why: `forward()` dropped the `callPeer` error. Now the calling server logs every failed forward, holder-ended notice and liveness read: the call, the lease (id8), resource or session, the peer, `unreachable (<error>)` (timeout, refused, reset, DNS), a `5xx` (with its `error` text), or an answer that is not JSON (a proxy's page, a branch without the routes), and the elapsed ms. A `4xx` with a JSON error (`404` ended lease, `403` not the holder, `409`, `400`) is the authority ANSWERING - normal traffic its caller sees - and is never logged; the liveness read is the exception (any answer without a session list means nobody could be judged). No token, no body; caller and peer text pass through the spawner-label sanitiser. At most one line per (peer, call, outcome) per minute; the next line counts the ones held back. The authority also logs a 5xx it answers to a FORWARDED call (`x-wt-lease-hop`). Status codes and bodies to the caller are unchanged. Pinned in `tests/lease-broker.spec.js` (#429 block).
- **An unreadable lease table refuses every call** (like #264's config rule): an empty table would grant every held resource again and make every peer clean up its holders on the next reconcile. Same for an invalid `leases.resources` registry - a typo must not turn `neverLease` off.
- Verified end to end by `tests/lease-routes.spec.js`: two isolated servers (authority + peer), one grant + one queued across them, holder session killed -> waiter granted, ghost holder released by one sweep, recorded pid killed and an unrelated one alive, authority stopped -> `503` and the holder's process untouched, authority restarted -> lease still held.

## Usage freeze (2026-12-07)

**Incident.** On ShoshanaNew, 2026-12-07, a detached pre-PR review script started about 189 `claude -p` Opus
calls between 14:46 and 15:26. The usage monitor then ran every 30 min and alerted at 15:35, after the burst
had ended. The burner was not a web-terminal session, so a restart hold alone would not have stopped it. The
owner's rule: pause first, then tell.

**Design.** The freeze is one file, `~/.claude/usage-freeze.json`; its contract is in claude-memory
`docs/global-reference.md`. The monitor writes it even when web-terminal is down. The am8 review script and
the bug-hunter check it. This server and the worker read it fresh at every decision. The server keeps only
the list of sessions it told, keyed on the file's `since` (`usage-freeze-state.json`), so a hot reload does
not tell them again. The freeze stayed a sibling of the restart hold, not a kind of hold: the hold's rules
(yes/no/later answers, `restarted()` clearing, the "back" notice) are the opposite of a freeze, which waits for
no answer and is never cleared by a restart. Shared pieces are reused: `maintDeliver` (the "lifted" notice)
and `typePrompt` with its draft backstop. The tell rule is the hold's `promptBlock` with one difference (a working
agent may be told) plus capped, API-error cut and agent-gone rows.

**Gate review (2026-12-07), what it changed:** the monitor counts only what is spent after a resume (before, the
burst that froze the machine was still in the window and froze it again a minute after every resume); a hand-off
already running holds its successor while frozen; the check-in scan re-reads the freeze before its model
pre-check and before typing; an idle session is told to start nothing ("finish your step" read as "continue"),
and only sessions told mid-turn get "carry on" at the resume; an unconfirmed report re-types the notice only when
it can be about it (not after its delivery hook, not older than it); the freeze file is written whole and linked
into place; a failed wt-freeze call reaches ntfy only as fixed words. Not pinned by a test: the check-in and
automatic hand-off scans' one-line freeze returns, and the running hand-off's hold (no rig drives a hand-off to
its spawning step under a freeze).

**Two gaps closed after the release (2026-12-08).** (1) The server's own `claude -p` runs were not held: only the
check-in scan stood in front of its pre-check, so the weekly retrospective, the inbox summary and the Analyst could
still spend. The hold now sits in `lib/model-cli.js`, the one spawn all four share. The scheduled retrospective
build waits for the resume, and a build the freeze held uses up none of its three tries. (2) The worker kept every `UserPromptSubmit` text as the "last prompt" for the
API-error `/compact` replay, so a freeze notice, its "lifted" twin or a check-in could be typed a second time. It
now keeps only what a person typed (`typedTextOf`, lib/user-turn.js); a turn that web-terminal or the harness began
drops the older prompt, so the replay is `continue` and not a finished order. "A turn runs" is NOT `status ===
'working'`: that outlives the turn for the 750 ms idle debounce after a Stop and while a Stop is held for a subagent
(the gate review found it; both are tested). (2) is worker code: live after a cold restart. Not measured: when Claude
fires `UserPromptSubmit` for a prompt queued mid-turn. At once, it changes nothing; right after that turn's Stop,
inside the debounce, it drops the older prompt. Left as is: a background subagent that outlived the next prompt can
set an idle session back to `working`, so a prompt web-terminal types then keeps the older one.

**Thresholds, measured on ShoshanaNew** (7 days, 1,106 ten-minute windows, 5-min steps): p50 0.9M, p90 3.6M,
p99 9.8M weighted units. The highest normal interactive window was 8.5M. Only two episodes went over 10M:
today's burst (peak 23.7M) and 2026-12-01 19:51-21:16 (peak 20.2M), both `headless`. Replaying today
against the defaults: the fast window (10 min, over 10M) fires at 15:15, the 30-min window (over 25M) at
15:20. The owner set the monitor to run every minute (#620); replayed minute by minute, the first freeze comes at 15:15 (fast window 10.7M), 20 minutes before the old alert at 15:35. A lower
`maxFastM` would freeze earlier (7.6M at 15:00), but it would also freeze ordinary headless review runs
(8-9.6M on Dec 2-4). A run every minute cannot re-read the day: the scan is incremental, with per-file offsets and today's deduped rows in `~/.claude/usage-monitor-cache.json`. Measured on ShoshanaNew (5,247 transcripts): a cold run takes 1.1-1.4 s and reads 335 MB; a warm run takes about 0.2 s wall-clock and reads about 10 KB. Walking and stat-ing the tree costs about 150 ms of that. The day total matches the old full scan (127.1M).

## Claude login renewal (#764, 2026-12-20)

**The Duet bridge is a second target (#817).** A login is keyed by (machine, target `host`|`bridge`, email): the bridge usually holds the host's email. No target in a request or relay key means the host. A bridge renewal installs only into the bridge's `claude-home`. Bridge logins travel as `bridgeLogins`/`bridgeRelogins`, which an older orchestrator ignores; an older PEER ignores `target` in a request and would act on its host login, so its view is re-read before any bridge start or cancel. A bridge file that is present but unreadable at install time keeps the approved login (retryable).

**Problem.** Every Claude login has a FIXED deadline about 30 days after it was made (`refreshTokenExpiresAt`);
using it never extends it. Renewing by hand meant a `/login` in a terminal on each machine and account. The goal
is one page, one click per machine and account, and nothing installed that was not asked for.

**What cannot be automated, and why one click stays.** claude.ai blocks a scripted click on Authorize, so the
owner approves each login in a browser. Everything around that click is ours (`lib/claude-relogin.js`, the owner on
each machine; `lib/claude-relogin-relay.js`, a listener on the PC of the browser; `lib/claude-relogin-cluster.js`,
the plan, the orchestration and the daily notice; the routes and page in `server.js` and `claude-logins.html`).

**Capture.** `claude auth login --claudeai --email <e>` prints a URL to stdout, but that is the manual-code flow
and useless here. The URL that returns to `http://localhost:<port>/callback` is the one the login hands to its
BROWSER, so the login runs with `BROWSER` = Git bash and `BASH_ENV` = a short `cap.sh` that appends the bash
command line (the URL) to a file and exits. The callback port is read out of that URL's `redirect_uri`, never
from a request; a URL that does not return to a localhost callback ends the renewal as refused.
**`cap.sh` uses Git bash BUILTINS only (first live proof, 2026-12-21).** The server runs in a service session
(boot task, session 0) whose PATH holds no Git `usr/bin`, and Git's `usr/bin/bash.exe` does not add it: the
original `tr` was "command not found", its stderr went nowhere and `auto.txt` stayed empty, so the start failed
at 90 s. It had passed every run from a shell (those inherit a PATH that holds `tr`) and from a bash tool.
Measured in an S4U task started like the boot task: the module's own `start()` captured 0 bytes there; the same
claude with a builtins-only script captured 550. It appends (`>>`), so a second bash call (claude's own shell
sources the inherited `BASH_ENV` too) cannot erase the address, and its stderr goes to `cap.err`, which a failed
start reports in its error text (`captureNote`). `tests/claude-relogin.spec.js` runs a whole renewal on a PATH
without `tr` and checks its own premise first; a test that inherits the runner's PATH cannot see this fault. The
premise does not hold everywhere: CI's Git 2.56.1 finds `tr` even on a PATH with no `tr` directory (Home's 2.34.1
does not), so that test skips there, and a second test traces the script under `bash -x` and asserts every command it
runs is a builtin, which holds on any PATH and any Git version.

**Delivery.** The browser's redirect lands on the loopback relay of the PC the owner sits at (it binds the same
port the login recorded), which forwards `code` and `state` to the machine that owns the login through the
cluster. That machine requests `/callback?code&state` REBUILT from the validated values (a closed alphabet, length
bounds), only on 127.0.0.1 or ::1, only on the port it recorded. A request that names a port, host, path or URL
changes nothing (`tests/claude-relogin-routes.spec.js` drives it with two listeners).

**The login runs alone.** Each renewal has its own folder inside the account store (a name from the email plus a
hash; a folder that is a link out of the store is never followed) with its own `CLAUDE_CONFIG_DIR`; every
`CLAUDE_*`, `ANTHROPIC_*` and `WT_*` variable is dropped from its environment, so a leaked
`CLAUDE_CODE_OAUTH_TOKEN` cannot override the login under test.

**Install.** The new login is tried with one real `claude -p` request first (transient failures are retried three
times, a minute apart; a login that was held keeps its files for a retry without a new click). Then it goes in
through `claudeAccount.installRenewed`, the same code as the account switch, and the live-versus-saved decision
is made AT INSTALL TIME against the login then on disk (a login switched or refreshed meanwhile is never
overwritten blind). A renewal never installs a login whose email or organization differs from the wanted one:
that ends as `wrong-account` and the file is untouched. Afterwards the account-move approvals are re-run (#741).

**Why not `claude setup-token`.** Its token is inference-only: no claude.ai connectors, no Remote Control. The
sessions here use both.

**Not measured against the real `claude auth login` yet** (the specs use a fake claude and the real Git bash
capture): that it stays alive for minutes after the URL is shown, that `.claude.json` lands in the isolated
`.claude/` beside `.credentials.json`, that its command line holds `auth login` and the email (the process is
only ever stopped when those match the record). The first live renewal settles them; fix at the owner
(`_advance`, `readFresh`) with a regression spec if one differs.

**Notice.** One ntfy notice a day while a login is within `alertDays` (5) of its deadline or past it, on ONE
machine (`relogin.alert`), through the one ntfy path (`postNtfy`); the day of the last notice survives a restart
(`relogin-alert.json`, gitignored). A cancel that names a machine outside the cluster is a 404.

**Starting by itself (#797, PR #813).** Rules in `lib/claude-relogin-cluster.js` (`pickActor`, `autoPlan`,
`noticeDecision`, `autoTick`); gates `tests/claude-relogin-auto.spec.js` and `-link-routes.spec.js`. Traps the
final review found, each now gated:
- **The tick never binds a relay.** The actor is a machine nobody sits at; a port IT cannot bind would
  restart (and so destroy) an attempt being approved on another PC. The page's `overview` binds, where the
  browser is.
- **Every automatic or link start sends `restart: false`.** `restart: true` wipes a `failed` + `retryable`
  login, which is already approved.
- **A login is (machine, target, email)** on every automatic path too: the bridge usually holds the host's
  email, and an email-only match renews the host for a bridge row. Automatic renewal covers the bridge.
- **Nothing starts before 08:00** whatever the quiet-hours config says (with them off, an expired attempt
  would be started again just after midnight every night).
- **Silence is the failure to avoid:** due logins with nothing waiting and nothing under way send a
  "could not start" notice, on a mark of its own so it never uses up the notice that carries the link.
- **FCM is content-free and names no session**, so a companion that predates #814 drops it while the server
  records it as sent: the companion ships before the server.


## Claude login on macOS (#885, 2026-12-24)

Measured on macOS 27.2 with Claude Code 2.1.358, on throwaway keychain items and a fake `security` on PATH:

- The login is a generic password, service `Claude Code-credentials`, account = the macOS user name; the same JSON as
  the file elsewhere (`claudeAiOauth` + `mcpOAuth`). With `CLAUDE_CONFIG_DIR` set, the service has a suffix per directory.
- Claude Code reads the item FIRST; the file is read only when there is no item.
- The web process has no `USER` under launchd (and `LOGNAME=root`): the name comes from `os.userInfo()`.
- Stdin routes for a write: `security -i` cuts a line at 4096 bytes and **stores the cut value** (exit 1);
  `add-generic-password ... -w` prompted keeps **128 bytes**; `SecItemUpdate` from another Apple binary (osascript) writes
  any size but moves the item's partition list from `apple-tool:` to `apple:`, so `security` then asks for permission, and
  a later attribute change by `security` does not move it back.
- Claude Code itself passes a larger item as an argument. We do not by default: the write is refused over one line (about 2 KB
  of JSON). **#960:** `"claudeLoginOnCommandLine": true` in that machine's `config.json` allows it there: another user of the
  Mac can then read the tokens with `ps` while `security` runs. A login that fits still goes through stdin. Measured on a
  throwaway item (27.2, 2026-12-25): arguments of 12.6 KB and 40 KB are stored whole, and a later `security -i` update works.
  The measured Mac's item was 6.3 KB, 5.6 KB of it MCP sign-in state.
- `security` exit 44 = no such item. Every other failure is "could not tell" (bounded by 5 s, remembered 60 s for the polled status).
- A RUNNING session following a switch: not verified on macOS (needs a second login there).

## Moved from CLAUDE.md (usage retro 2026-12-21, #811)
Detail that CLAUDE.md no longer carries; the operative rule stays there.

- (under #769 scoped tokens) registered only by `scripts/wt-scoped-token.js`; `duet-bridge.js install` sends an entry server a token's HASH (`enroll`, #846), never the token; revoked by 12-hex id; never merged into `api-tokens.json`, grep-gated; a rule that FILES something (`POST`) is `peer:false`, so a request never reaches the authority through a peer; identity is `scoped:<label>`, never a bare label a full bearer could share; a `wts_` that does not verify is 401 at once, never falls through to another credential check; `tests/wt-scoped-token.spec.js` walks every `server.js` route under every grant
- (under #764 login renewal) a login has a FIXED ~30-day deadline that use never extends, and claude.ai blocks a scripted Authorize click, so `/claude-logins` (opened on the PC the owner sits at) leaves ONE click per machine and account; Never `setup-token` (inference-only: no connectors, no Remote Control); Gates: `tests/claude-relogin.spec.js` (wrong-account and wrong-org mutations)
- (under usage freeze) The freeze notice is the one server-typed prompt that also goes into a WORKING session (queued by Claude)
- (under leases / restart hold / peer reads) Leases: "never on any other 404; forwarded calls are never forwarded again
- (under leases / restart hold / peer reads) Restart hold: "a different worker counts as restarted (#406)
- (under leases / restart hold / peer reads) Peer tokens: "expiry re-asked from the peer every run, old token valid 7 days; the proxy never forwards the token routes
- (under leases / restart hold / peer reads) Fan-out #715: "Node's `request.setTimeout` does not cover the connect; the short view caches count from arrival
- (under tests) (every worker and listing re-requires `playwright.config.js`: a reset at module scope revoked a live run's tokens)
- (under tests) the 10-session limit is soft since #421

## Cloud sessions (#975, 2026-12-27)
`lib/cloud-sessions.js` (rules), `lib/cloud-store.js` (disk), `lib/cloud-cli.js`, `lib/cloud-clone.js`, `lib/cloud-transcript.js`; routes `/api/cloud*`;
store `cloud-sessions.json` (`WT_CLOUD_FILE`) with one file of messages per session in `cloud-sessions/`; gate
`tests/cloud-sessions.spec.js`.

**Measured on claude CLI 2.1.358** (re-probe after a CLI release):
- **Start needs a TTY** (without one: exit 1, `--cloud requires an interactive terminal`). `--cloud=<prompt> --model <m> --settings
  <file with {"remote":{"defaultEnvironmentId":...}}>`, cwd a clone whose remote is GitHub. In 7-9 s it prints `Created cloud
  session: <title>`, `View: https://claude.ai/code/session_...`, `Resume with: claude --teleport session_...`, and exits 0.
- A folder never seen shows **Trust this folder?** first: words placed with CHA or with spaces (#993, `input-submit.md`), rows `No, exit` (highlighted) and `Yes, I trust
  this folder`, no digits. Down, wait for the redraw, Enter. Answered only when the screen names our own clone.
- With no GitHub access it asks **Upload this repository to Anthropic?**, with a consent that lasts (default row: don't start).
  Never accepted: the pty is killed.
- **Send needs no TTY:** text on stdin to `claude -p --cloud <id> --output-format json` → `{ok,session_id,url|error}`, about 2 s,
  no wait for the reply.
- **What a read costs in time (#985, 2026-12-28, a machine with 4-6 GB free of 32):** the conversation itself is fetched in
  0.5-0.8 s (`GET .../teleport-events`); in a clone the CLI then spent 41 s fetching and checking out the session's branch, 60 s
  in all. In a repo with only an origin address it still fetched the whole branch (over 60 s). With `protocol.allow never` in that repo the
  fetch is refused at once, the CLI prints `Branch '...' wasn't checked out` and goes on: 23 s, exit 0, cost 0, the same transcript.
- **A read returns only what the session still holds:** after a compaction, the last message or two before it, the
  summary and what came later (`teleport-events` starts there too). 104 saved messages became 4, none with a word of Claude's in it.
- The CLI's built-in read-only tool `list_events` (server `claude-code-remote`) pages back to the first prompt, also past a
  compaction, but only a model can call it (about $0.006 a page with Haiku), it cuts long rows and gives times to the minute, and it sees only the
  sessions of the account signed in on that machine. Good for a one-off recovery, not for the server's reads.
- Probing a read from Git Bash: `/cost` becomes a Windows path and the read turns into a paid model call. Spawn it from node.
- **Read:** `claude -p "/cost" --teleport <id> --strict-mcp-config --setting-sources "" --output-format json`: 5-10 s,
  `total_cost_usd` 0, `num_turns` 0. The conversation is `<projects root>/*/<the NEW local session_id>.jsonl` (deleted after
  parsing). It may check out the session's branch in the clone, or warn that it could not. Just after a start it is empty.
- The transcript **ends with injected lines**: from the isMeta user line `This session is being continued from another machine`
  to the end, and before it, on an unfinished turn, a FAKE assistant line (`model: "<synthetic>"`, `No response requested.`).
  Without stripping, a running session reads as finished.

**Decisions.** A send loads project settings, so it runs in an empty folder, not in a clone. A read whose cost is not zero stops
background reads until a restart, and the app's timer reads (`refresh=auto`) are then answered from the store; only
the person's own `refresh=1` still reads. A failed session carries its `prompt`, so it can be sent again. A turn has
ended on `end_turn`, `max_tokens`, `refusal`, `stop_sequence`, an API error line or the interrupt marker. Before a
start the clone's stale `*.lock` files are removed; a read that is cut deletes the transcripts new in its own
project folder. **#985:** reads run one at a time (so a start or a send always has a slot), have 3 min, and a request waits 20 s for one,
then gets the saved messages with `reading: true`. `mergeConversation` (`lib/cloud-transcript.js`) keeps every saved turn; two
reads with nothing in common get a line between them that says messages may be missing. The CLI's own git gets `core.hooksPath` pointed at an empty folder (`GIT_CONFIG_*`). The
clones live outside this checkout (`~/.web-terminal/cloud-clones`), so this repo's `CLAUDE.md` is not above them; should the CLI
still ask about external CLAUDE.md imports, Enter is pressed only on the refusing row.

**A second server (#988, 2026-12-28)** - `lib/cloud-peers.js`; config `cloud.peers` (cluster names) and `cloud.claudeHome`.
- **A login of its own, measured on CLI 2.1.358:** with `CLAUDE_CONFIG_DIR` set to a folder signed in to the owning account, a read
  returned the conversation (exit 0, cost 0, 4 s) while the machine's own login stayed on another account. The transcript lands in that
  folder's `projects`. Auto-switch (#483) only ever switches the machine's own login. The folder in use on the second server is the Duet
  bridge's `claude-home` (its bridge had moved away), so the bridge row on the logins page renews it.
- **`PATHEXT=.CPL`** (what `/api/exec` starts has it, #984; a server restarted that way can inherit it): the CLI finds no `git.exe`, logs `Git remote URL: null` and refuses with `Run
  claude --teleport ... from a checkout of <repo>` in that very checkout. `childEnv` completes it.
- Pull only, `GET /api/cloud?sync=1` every minute; a copy keeps the local id. Messages go through `mergeCopies`: an older or equal
  copy that adds nothing returns OURS, or two servers that order turns differently rewrite each other for ever. One revision is fetched once per peer.
- Only a removal mark (`removed` in `cloud-sessions.json`, newest 300) takes a session away on the other side; a missing one never does, and
  an eviction (#1003: of a failed start only) leaves a mark too.
- One background reader: whoever started it (`from` marks a copy). The copy reads when that peer is silent 10 min, no longer lists it, or
  reports a failed read (another account).
- `sends` and the start's `requestId` travel, so a repeat through the other server is answered. The app repeats an unanswered message to its own server only.

**Live run of this code** (2026-12-27, CLI 2.1.358): created in 15 s including the first clone; a prompt with quotes, `%`, `&`, `<`,
a trailing backslash, a line break and Hebrew arrived unchanged; the first two reads (at 9 and 19 s) still found no conversation, the
third found the finished turn; a follow-up over stdin was answered; no transcript was left. The imports question did not appear.

**A session that waits for the user (#991, 2026-12-28, CLI 2.1.358)**
- While an `AskUserQuestion` is open the teleported copy holds the call, then a STAND-IN result (a `tool_result` starting
  `[Tool call result not in this copy`), then the fake assistant line. The stand-in is never a result: `dropStandIns` runs on a read,
  on saved message files (older ones hold it) and on a peer's messages.
- A message sent while the question is open does **not** answer it: it stays a `queued_command` attachment. Attaching from the CLI is
  refused (`not enabled for your account`), so the answer is given at claude.ai.
- A tool waiting for permission looks exactly like a running one: a call with no real result (seen on 3 stopped sessions).
- `--cloud` sessions have no claude.ai connectors (anthropics/claude-code#116505, open).
- **Rules.** Open calls are every `tool_use` of the last assistant message; a real result, a later message id, a prompt or an interrupt
  closes one, a queued message or a system line does not. A question is an open `AskUserQuestion`, read from the raw line. A possible
  approval is an open `mcp__` call at least 3 minutes old, never a built-in (a shell command or an agent runs that long); it is only ever
  worded "may be waiting". `waiting` wins over a pending message and over finished/running; a failed read keeps it, until
  reads have failed and the last good one is 24 h old: then it shows `unknown` and the alert is taken back (a later good read
  brings the wait back, with no second alert for that call).
- **One alert per call**, through `ownerAlert` with the key `cloud|<session id>|<call id>`, so two servers holding the session tell it
  once (without a cluster authority each tells its own). It is taken back under the same key when the wait ends or the session is removed,
  in fixed words (two servers may differ in `includeContent`); the take-back is saved until the call says ok, also across a restart
  (a removed session: tried once). The topic is the alerts block's (`claudeAccountAutoSwitch.ntfy`, else `ntfy` when that is on
  ntfy.sh or our own gate; neither logs `no-topic` once); `includeContent: false` sends no title and no tool name. No app (FCM) push.
- **Reads come sooner:** 1 and then 2 minutes after a start or a message, then 5/30. A waiting session is read for 7 days after
  its last change (running: 24 h), and its alert is one for as long. An early read that finds nothing is not counted toward
  the slowing, nor is one that sees a connector call too young to judge. Peers carry `waiting` and take it only with a newer read; a peer
  that does not send the field changes nothing, except that a newer read it calls ended clears the wait.

**Star and rename (#992, 2026-12-28)** - `lib/cloud-marks.js`; `PATCH /api/cloud/sessions/:id`.
- Kept on the cloud record (`star: { rank, at }`, `name: { text, at }`), never in `favorites.json`; `title` stays what the CLI
  called it. An unstar is `rank: null` and is KEPT, or a peer would bring the old star back. Neither edit touches
  `lastChangeAt`, so a quiet session is not read again.
- Each field has its own time; the higher wins, an exact tie is settled by the values (a star over none, the lower rank, the
  greater name). A change is stamped `max(now, own + 1, after + 1)`, where `after` is the time the app was showing, so clocks
  that differ cannot undo what the owner just saw. A time ahead of this clock is not clamped. A change never seen by the app,
  between skewed clocks, may lose: the servers still agree.
- `?sync=1` sends the raw title plus `star` and `name`; a missing or bad field says nothing (an older server). They are merged
  before anything about messages, so a transcript that cannot be fetched does not hold them back.
- A removal wins over a star. Since #1003 the 100 cap removes no created session at all, starred or not; a peer on an older
  version still does, and its removal mark then removes the record here too.

**Archived at claude.ai (#1003, 2026-12-28)**
- **Control requests, measured on CLI 2.1.358** (re-probe after a CLI release): `claude -p --input-format stream-json
  --output-format stream-json --verbose --strict-mcp-config --setting-sources ""`, one JSON line each on stdin,
  `{type:"control_request", request_id, request}`, after `{subtype:"initialize"}` is answered. No prompt, no model call; answers
  are `control_response` lines, matched by `request_id`, and many go on one stdin (two in 0.6 s).
  `{subtype:"get_cloud_session", session_id}` → `{status:"ok", title, branch, environment_kind, session:{status,
  lifecycle_status, worker_status, last_event_at}}`; an unknown id, or one of another account → `{status:"unavailable"}`.
  `{subtype:"update_cloud_session", session_id, action:"archive"|"unarchive"}` → `{status:"ok"}` (0.7 s); the session then
  reads `status` and `lifecycle_status` `archived` (before: `idle` / `active`).
- An archived session still teleports (same messages); a send to it is refused (`... is archived and cannot accept new
  messages`, which names the session id, so the server answers in its own words).
- **The rule: only a positive answer changes state.** `lifecycle_status` exactly `archived` hides, exactly `active` shows, and
  only for the request that asked about that session. Unavailable, no answer, an error, another word or a session missing from
  a list change nothing: these are internal requests, and a later CLI may answer differently. Never read `list_cloud_sessions`'
  silence as archived.
- Hidden is not removed: no removal mark, record and messages kept, no alert, no background read beyond one for what was said
  after the last. The flag travels between peers with the time it was confirmed (a sweep is stamped with its start); the later
  word wins, so a server that can no longer ask does not keep a session hidden.
- The sweep shares the reads' single lane. It is started by the timer and by a person's `refresh=1` only, never by an app's
  poll or a peer's sync. A run whose cost is not zero stops the automatic ones; a login that reaches no session is asked less
  and less often (up to 6 h).

## The bug-hunt dispatcher, step 2 of the herd plan (#1021)

`lib/bug-dispatch.js` holds the rules, `lib/bug-dispatch-run.js` one tick, `docs/BUG-DISPATCHER.md` how to use it. Off by default.

- **Three modes, and each one's promise is a shape of the code.** `off` returns before any read. `dry` never touches `deps.act`: the spec
  hands it an `act` that throws on any use. `on` is the only one that reaches it.
- **What a dry run noted is not read once it is on** (the state file carries its mode): a dry "start" started nothing.
- **It never decides on half its facts.** A config that does not read whole is off; a run, a list or a tracker that does not answer
  starts nothing; an outcome or a remark it does not know goes to the manager. Widen what it understands by adding a rule with a test,
  never by adding a default.
- **It writes down an act before it does it.** A start is not repeatable: one that was sent and not confirmed is the manager's to look at.
- **Measured before it was built (28-31 December 2026, claude 2.1.358, Opus manager):** the manager cost 1.13M units per worker run that ended
  (24 runs, nine sessions in a chain), and a finished worker waited a median 6.6 minutes for its close, the longest 54.
- **Why every fix's note is read by a model:** of 310 real `fixed-pushed` notes, a rule for "says nothing more than fixed and pushed"
  matched none. A case is about 4,100 tokens (Sonnet, no tools); 13 real ones were checked by hand before the merge and none was wrong.
- **What the final review broke, each now a test:** one decision key for two results of a worker closed a fix nobody landed; a refused start
  leaves its item in the run's own queue, and reading that as "somebody queued it" used the whole list up in three looks; a peer's `/api/exec`
  answers a timeout as `exit 1`, so only a printed `REFUSED` or `SPAWN FAILED` proves that nothing started; run.json keeps the session id a
  worker BEGAN with, and most workers hand over, so the successor has to be closed as well.
- **`createCliRunner` needs its `limits`.** Without them the first job waits for a slot for ever, and nothing says so: the pure tests with a
  stubbed model all passed. The spec now runs the real runner over a stub command.

## One alert when a machine goes down (#1021)

There was none: the supervisor only logged that a server stopped answering. Measured on the authority's log, 2026-12-20 to 30:
outages of 10 minutes or more were XPS 2, Home 2, ShoshanaNew 3, Office-Tests 0, Help 0; the Mac, which sleeps, 105.

- `lib/machine-down.js` is the rule, fed by the scan the authority makes anyway (no extra request while all is well). Told state is a
  file, so a hot reload neither repeats an alert nor starts the ten minutes over; a gap of 5 minutes in the watcher's OWN scans does.
- A refused login is an answer, a missing token says nothing: neither is "down" (`cluster-relink.js` is for that).
- **A failing machine is asked twice:** its sessions (they need the worker), then `/api/version` with no token (a 401 from the web alone).
  Without the second, a stuck worker read as "off", and on a sleeping laptop as "asleep"; the deputy must ask the sessions too.
- **All silent = the watcher's own network** (two machines or more that do not sleep, and nothing that answers): one alert, not one each.
- **A held word that is dropped was never told:** `told` is cleared with it, else a short return in quiet hours hides the real outage after it.
- It runs beside the scan, never inside it (a probe may take 5 s and a send 30 s); a failed send waits 1, 5, then 15 minutes.
- The deputy never alerts in quiet hours: the summary after them is the authority's, and that is the machine that is down. It tells
  when they end, if the authority is still away.
- **`clusterFetch` answers `400 refused` for any path outside `/api/`** and sends nothing: a first version asked `/login`, so the
  deputy saw nothing wrong with a dead machine. The end-to-end test found it, the unit tests could not.
