<p align="center">
  <img src="icon.svg" width="80" alt="Web Terminal">
</p>

<h1 align="center">Web Terminal</h1>

<p align="center">
  <b>Your AI coding agents, running on your Windows machine — reachable from any browser or your phone.</b>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/license-MIT-blue" alt="License: MIT">
  <img src="https://img.shields.io/badge/platform-Windows-0078D4" alt="Platform: Windows">
  <img src="https://img.shields.io/badge/node-%E2%89%A518-339933" alt="Node 18+">
</p>

---

Start a Claude Code session on your desktop, walk away, and approve its next step from your
phone. Web Terminal keeps the shells alive on the host and gives you a real terminal —
plus a readable chat view of what the agent is actually doing — from anywhere on your
private network.

```bash
git clone https://github.com/Adiel-Sharabi/web-terminal.git
cd web-terminal && npm install && npm start
```

Open **http://localhost:7681** — default login `admin` / `admin`, which it makes you change.
Full instructions: **[docs/INSTALL.md](docs/INSTALL.md)**.

## Why

- **It doesn't stop when you close the tab.** A dedicated worker process owns every PTY, so
  sessions survive server restarts, browser reloads and network drops — with scrollback intact.
- **You find out when it needs you.** Permission prompts raise an urgent alert and can push
  to your phone even with the app closed. No more discovering a blocked agent an hour later.
- **It reads like a conversation, not a screen scrape.** The companion app renders the
  agent's transcript as chat, with proper cards for shell commands, file edits and subagents.
  When the agent asks you a question, the card offers what the terminal's selector does:
  the options, free text (on a multi-select question too, alongside the ticks), and *Chat
  about this* to talk the question over instead of answering it. The server types the
  answer (`POST /api/sessions/:id/answer`, the keys and the gaps between them), so a phone
  that pauses or reconnects halfway through an answer no longer loses its last keys.
  On Android 12 or later, the notification of a single-choice question with up to four options
  carries them as buttons, so it can be answered without opening the app (the phone must be
  unlocked). A press whose question has meanwhile been answered or replaced types nothing and
  says so.
- **It waits out the 5-hour cap for you.** When an agent hits its usage limit it blocks on a
  question ("stop and wait, or upgrade?"). The worker answers *wait*, the row shows when the
  window reopens, and the session picks itself back up a minute after it does — so a limit
  hit overnight costs you the window, not the morning. Only sessions actually observed to be
  capped are resumed, and any row's badge turns it off for that session.
- **One sidebar, every machine.** Run it on several boxes and drive them all from one list.
- **Private by construction.** It binds to localhost; you reach it over your own VPN. Push
  notifications are content-free wake-ups — the text is fetched from your server, not a relay.

## Agent support — read this before choosing

| | Claude Code | Codex |
|---|:---:|:---:|
| Sessions, terminal, chat view, task list, usage badges | ✅ | ✅ |
| Status: waiting / idle | ✅ | ✅ |
| Status: **working** | ✅ | ❌ |
| Subagent drill-in · background-work badge · compaction indicator | ✅ | ❌ |

**Claude Code is fully supported. Codex support is partial and honest about it** — sessions
run and are genuinely usable, but Codex's hooks do not execute (measured, not assumed), so
status rides a narrower channel that has no turn-start signal. A Codex session can never
show *working*. Details and the reasoning: **[docs/AI-AGENTS.md](docs/AI-AGENTS.md)**.

Any other CLI runs fine as a plain shell — it just gets no agent-specific features.

## Highlights

**Sessions** — multiple terminals, instant switching, persistence across restarts, lazy
scrollback, drag-to-reorder, server-side favourites shared by every client (starred from
the session list or from the open session itself; a session you start from the companion — New
session, Fork, Resume — is pinned by default, switch **Pin sessions I start** off in Settings),
and a one-click recap answering *"where was I in this one?"*
A long-lived session a keeper recreates and nobody attends (the Duet bridge) can be a **service session** (`service: "<name>"` on create, `PATCH /api/sessions/:id/service` after): the restart hold counts it ready without asking it, and the check-in, hand-off, close-out, reaper and usage freeze leave it alone (#770).

**Agent integration** — live status dots, task-list panel, rich tool cards, subagent
drill-in, context-window and rate-limit badges, background-work indicator, and read-aloud
that filters out the parts nobody wants spoken.

**Cloud sessions (#975)** — the server can start a Claude cloud session (claude.ai/code) on a repo you configure, send it
a message and read its conversation, for the companion's server list. Off by default. It needs the `claude` CLI signed in on
the server, `git`, and GitHub connected at claude.ai/code (the server never accepts the offer to upload a repository instead).
In `config.json`:

```json
"cloud": {
  "enabled": true,
  "model": "sonnet",
  "environments": { "Default": "env_<id>" },
  "projects": [{ "name": "app", "repo": "owner/repo", "environment": "Default" }]
}
```

**On a second server (#988).** Two servers can hold the same cloud sessions, so they open while one of them cannot be
reached. On each, name the other in `"peers"` (its name in `cluster`); every minute it copies the other's list and
messages. The server that started a session reads it in the background, and the other takes over after 10 minutes without an answer.
Removing a session removes it on both. Both must be signed in to the account that owns the sessions:
`"claudeHome"` names a Claude folder with a login of its own, used for the cloud calls only, so the machine's own login can stay
on another account and automatic account switching never touches it. Sign in there once with `CLAUDE_CONFIG_DIR=<folder> claude`; never copy a
login between folders (each renewal ends the other copy).

**Star and rename (#992).** A cloud session can be starred, so it shows in Favorites, and given a name of your own. The name
is kept on your servers only, not on claude.ai. Both travel to the other server of the pair, and of two changes the later
one wins.

**Finished and archived in the app (#1003).** Sessions finished more than a day ago are folded into a *Finished* group, closed by default; the search still finds them. An *Archived (n)* line opens the hidden ones, each with Open and Remove. The Remove question offers *also archive it at claude.ai*, off each time.

**Archived at claude.ai (#1003).** A session you archive at claude.ai leaves the list within a few minutes. It is only hidden:
the saved copy of its conversation stays, can still be read (`GET /api/cloud?archived=1` lists the hidden ones), and it comes
back if you unarchive it there. It takes no new messages while archived. Removing a session can also archive it at claude.ai.
The server asks claude.ai by itself every few minutes, on the same login as the reads and with no model call; an answer that
does not plainly say "archived" or "active" changes nothing. Hidden sessions do not count toward the list's 100, and no
created session is ever removed to make room: a full list refuses the next start (only a start that failed makes way).

A session that stops on a question (or on a connector's tool for 3 minutes, which **may** be an approval) is listed as `waiting`, and you
are alerted once through your ntfy alerts topic (#991). You answer at claude.ai: a message does not answer a question.

`model`, `environment` and `cloneRoot` (where the server keeps its own throwaway clones; default: `.web-terminal/cloud-clones/`
in the home folder) are optional. An invalid field switches the feature off and the log names it. A usage freeze refuses start and send. A session that failed to
start keeps its `prompt`, so it can be sent again.
Routes, all behind your login (a scoped token is refused): `GET /api/cloud`, `POST /api/cloud/sessions`,
`POST /api/cloud/sessions/:id/message` (409 with `reason: "archived"` for an archived one), `POST /api/cloud/sessions/:id/archive` (archives at claude.ai and removes nothing; 502 says it was not confirmed, with `maybeArchived` when it may have gone through), `GET /api/cloud?refresh=1` (also asks claude.ai which are archived, without waiting), `GET /api/cloud/sessions/:id/transcript?refresh=1` (`refresh=auto` for a timer: it never reads once a read costs tokens; the saved messages come within 20 s, `session.reading` says a read still runs, and `have=<revision>` leaves out messages you already hold), `PATCH /api/cloud/sessions/:id` (`{title?, favorite?, rank?, after?}`: `rank` only with `favorite: true`, for a drag; `after` is the `titleAt`/`favoriteAt` the client was showing), `DELETE /api/cloud/sessions/:id`
(forgets it here and on the paired server; it never touches the cloud session). Environment ids are never sent to a client. Details:
[docs/findings/operations.md](docs/findings/operations.md).

**MCP server for agents** — `scripts/wt-mcp.js` gives any Claude Code session nine tools to
list, read and wait on the sessions of every cluster machine, and to *ask* the owner to start a
session, post one message to a session, close one or change an Azure DevOps work item (nothing runs until the owner approves on the phone),
built to cost almost no tokens: deferred static tools, results capped at 6000 characters, and a
wait that blocks in the MCP process instead of re-checking in context. One `wt_sessions overview` says what waits for you
with the question itself, what is stuck, what finished and what was handed off to another session; `wt_read turn` reads one long
reply whole. A box outside the cluster
uses it in **remote mode**: `WT_MCP_CONFIG` names a file with one or two servers, each with its own
bridge-grant token ([docs/MCP.md](docs/MCP.md)). `scripts/wt-gateway.js` offers the four read-only tools
(and, with `WT_GATEWAY_REQUESTS=1`, the five that file a request for your Approve) over HTTP, to the owner's own
Microsoft sign-in only, for a small always-on server outside the cluster.

**Close requests (#771)** — `POST /api/mc/close-request {session, from}` (a scoped credential may leave `from` out) lets an agent that may not close a session
itself ask the owner to: a Mission Control card on that session, and only the owner's Approve closes it, through the
same gated close every close uses (done, closed out clean, idle, no draft, no live work), checked again at Approve.
A session that handed its work to a new one and stayed open can be asked for too, once the new one runs and nothing is under the old one.
One request gate (`requestRefusal`) now covers start, message and close requests: the credential that asked never
approves, and a request expires after an hour ([docs/mission-control.md](docs/mission-control.md)).

**Token use in the bridge** — `wt_session` shows what a session used so far (output, cache write, cache read, list-price cost), read from the
usage ledger; `wt_usage` lets a chat in the cloud, which has no transcript here, record its own totals (a repeat replaces); `wt_read final` returns
a session's last answer whole in one call; `wt_start` can name and pin the new session, and leave out the work-item step (`docs/MCP.md`).

**Restart requests, and what needs no Approve (#763)** — `POST /api/mc/restart-request {server, from}` (the MCP tool `wt_restart`) asks the owner for a
hot restart of one server; its sessions keep running. Config `mc.withoutApprove: ["message", "hot-restart", "start", "close"]` (default: none; each name its own switch) lets the Duet bridge
message a session, hot-restart a server, start a session and close a finished one with no Approve each time. Azure DevOps changes
always need one and a cold restart cannot be asked for. A message never stands for the owner's word: into a session that waits for their answer it says that it is not that
answer, and the question stays open. A favorite, or a session whose close you dismissed, still asks you first. Your own answers (`wt_send` with `answer: true`) also
wait for your Approve, until you switch on **Settings > Answers from Duet** in the app (companion 1.161.0; off by default, and only a signed-in device can turn it):
you then trust Duet to pass them on correctly. Everything that went this way stays on
record, and one that cannot be done ends with its reason instead of asking you ([docs/mission-control.md](docs/mission-control.md)).

**Azure DevOps requests (#777)** — `POST /api/mc/ado-request {op: create|update|comment, id, fields, state, comment, from}` (the MCP tool `wt_ado`) lets an agent
that may not write to the tracker ask the owner to: the server reads the work item and files a Mission Control card with the
exact change (`now:` / `after:`), and only the owner's Approve writes it, once, as the server's own Azure DevOps account and
only if the item has not changed since (otherwise a fresh card shows the new state). Config `mc.ado`: `projects` (default
`["Amadeus8Core"]`, `[]` = off), `states` (default In Progress, Committed, Ready for test; Done and Removed are never set) and
`createTypes` (default Task, Bug).

**Duet bridge (#773)** — the owner's Duet app reaches web-terminal through ONE Claude Code session, "the bridge"
(Remote Control on), that can run on any machine of the cluster and be moved between them. `scripts/duet-bridge.js`
installs and drives it; the kit it starts from is `bridge/` (a system prompt, a guide, `bridge.example.json` and its schema):

```
node scripts/duet-bridge.js install --server Name=https://host.example   # once per machine: folder, ACLs, bridge.json, a token from each entry server
node scripts/duet-bridge.js install --from Name                           # or: take the settings of a machine that has a bridge
node scripts/duet-bridge.js login                                         # the owner signs the bridge in (its own login, never copied)
node scripts/duet-bridge.js start | stop | restart | status [--host Name]
node scripts/duet-bridge.js move --to Name                                # stop here, start there
```

**Moving it** is one command once the new machine is prepared. What to prepare, what the owner sees in Duet, what to do
when it does not come back and how to switch `ado.mode` (Azure DevOps: `read`, `card`, the default, or `full`):
**[docs/DUET-BRIDGE-MOVE.md](docs/DUET-BRIDGE-MOVE.md)**.

Per machine everything lives in `~/.wt-bridge/` (owner-only; `WT_BRIDGE_HOME` redirects it): `bridge.json`, the bridge's own
`claude-home/` login, one scoped `bridge` token per entry server and the stop marker. **`install` sets each missing token up
itself (#846)**: it makes the token on this machine and sends only its SHA-256 to the entry server, which registers it
(`wt-scoped-token.js enroll`, over that server's `/api/exec`, found by the address in `bridge.json`; on this machine when the
entry is this one), then asks that server whether it accepts it (for this machine's own entry on loopback, never at the
address in `bridge.json`). A server that says no, or answers for another token, gets no token file; one that registered it but
cannot be asked just then (down, or a redirect) gets the file with a warning to check `status`. So that needs a cluster link to the entry server, remote exec on
there and an up-to-date checkout; where one is missing, `install` prints the command to run by hand, as before. A set-up that
stopped half way is finished by running `install` again, and an existing token file is never overwritten (to replace one,
delete it first). `--remote-repo <path>` names the entry server's checkout when it is elsewhere there. No token is ever printed,
logged or copied between machines: `install --from` copies settings only; an `ado` command line goes along only when every part of it is recognised (so a credential written into it stays behind). Without `ado.command` the bridge cannot READ Azure DevOps, and `install`, `check`, `start` and `status` say so. `start` checks
everything first (usage freeze, ACLs, login, server versions, and that no other bridge runs anywhere: a server that does
not answer blocks unless `--ignore-down <Name>` overrides it), takes a per-host lock, creates the session as a service
session and then removes itself if another host won the race. `stop` writes the stop marker before it deletes, so
a restore cannot bring the bridge back; `status` proves each token against its server. The bridge's claude has no built-in tool but `ToolSearch` (`--tools`) and runs with `--system-prompt-snapshot off`, so an edited guide reaches a resumed conversation. `--host` runs a verb through that machine's own copy of the script (`--remote-repo <path>` when its checkout is elsewhere there); `move` first asks the target's `check` (its whole start gate, the cluster and a restart hold included) and stops nothing unless it passes, then installs the keeper on the target when none runs there. `start` and `restart` refuse under a restart hold too. A `restart` resumes the bridge's conversation on the same machine; a `move` is always a NEW Duet
thread (the conversation and the login never leave the old machine), and it says so.
A Linux runner is a design note only: the verbs go through one runner object, so a second runner can be added without
touching the rules (`lib/duet-bridge.js`: pure; `scripts/duet-bridge.js`: I/O).
Gates: `tests/duet-bridge-kit.spec.js` (the rules and the kit files) and `tests/duet-bridge-cli.spec.js` (every verb against stub servers).

**Duet bridge keeper (#774)** — `node scripts/duet-bridge.js keeper-install` (Windows; run it as the account that owns `~/.wt-bridge`)
registers the boot task `WebTerminal-DuetBridgeKeeper` (S4U: no window, no stored password, no time limit, one instance; boot + logon),
starts it, and says "started" only when the keeper shows a fresh heartbeat. `keeper-uninstall` removes the task and the keeper's
heartbeat and lock, nothing else. The keeper (`duet-bridge.js keep`; rules in `lib/duet-bridge-keeper.js`, I/O in
`scripts/duet-bridge-keeper.js`) polls once a minute. It restarts the bridge, through the kit's own `restart`, only when its claude
**process** is gone (a registry file whose pid is alive with the same start time is alive; a recycled pid is another process) for three
polls in a row, never while the stop marker exists or the usage freeze holds, never while another host runs the bridge, at most 5 times
per local day with a 1, 2, 5 minute backoff; three failed starts in a row and it stops trying until midnight or until a live bridge is
seen. It **never types** into the bridge (its composer may hold a draft). **Quitting claude inside the bridge (Ctrl-C twice, `/exit`)
brings it back in about 3 minutes: `duet-bridge.js stop` is the way to stop it.** A Remote Control link that dropped while claude is
alive is not restarted (claude reconnects itself, and an idle lost link leaves no file signal; no screen text is read to guess). Alerts
go to the target named by `bridge.json` `ntfy` (a dotted key of `config.json`; default `claudeAccountAutoSwitch.ntfy`), in generic
words: one push per outage the keeper cannot fix (including a start that stays held back for 30 minutes), one "running again", and a
warning before the bridge login (7 and 2 days) or a bridge token (14 and 3 days) runs out; the keeper never follows a redirect of the
relay (give it the final address), and with no target the heartbeat says `alerts: "not configured"`. `status` prints a `keeper:` line from `keeper.json` ("not running" once it is older than three polls);
`keeper.lock` keeps one keeper per host and `logs/keeper.log` (1 MB, three files) holds its one-line events. A Linux keeper is a design
note (a systemd user unit with `Restart=always`). Gates: `tests/duet-bridge-keeper.spec.js` (the rules), `tests/duet-bridge-keeper-cli.spec.js`
(the loop against stub servers and a stub relay) and `tests/duet-bridge-keeper-install.spec.js` (the boot task, including the real scheduler).

**Inbox digest and dismissals (older companion builds)** — the companion's questions inbox is
retired (Mission Control's Now is where waits are answered), but the server still serves the two
routes older builds use: `GET /api/sessions/:id/digest` (a short model-written briefing of one
wait, advertised as `inbox-digest`; a run happens only when a client asks, is cached per wait,
and calls your own `claude -p` with every tool and setting switched off) and
`PATCH /api/sessions/:id/brief` with `inboxDismiss` (advertised as `inbox-dismiss`). The digest
is configured with an `inboxDigest` block in `config.json` — `enabled` (default true), `model`
(default `sonnet`) and `command` (the CLI, as a path or `[path, ...args]`; default:
`claude.exe` on `PATH`, then `~/.local/bin`). It is read live and is **not** settable over
HTTP, because `command` is something the server runs.

**Mobile & PWA** — installable, with a compose bar built for soft keyboards, a touch
toolbar, long-press menus, and reconnect the instant you return to the app. When a phone
and a desktop watch the same session, the shared terminal is sized to fit the **smaller**
of them, so a full-width agent screen never arrives on the phone already wrapped — and
backgrounding the phone hands the columns straight back.

**Slash commands from a button** — `/compact`, `/context`, `/usage`, `/dds-can-i-close` and
`/clear` are one tap in either client, instead of a command typed in full into an agent's
TUI on a phone. `/dds-can-i-close` runs the owner's session wrap-up skill, so it needs that
skill installed; without it Claude answers "unknown command".
The button row is **published by the server**, so which commands appear, what they are
called and in what order is one table (`lib/commands.js`) rather than a copy in each
client. Running one lands you where its result actually is: `/compact` stays in the chat
lens with its progress indicator, while `/clear` and the TUI-only panels hold the terminal
lens until you have read them. `/clear` asks first and sorts last — on a phone the first
button is the one a thumb reaches by accident — and no button can fire into an agent that
is still starting.

**Nor can a prompt, in either client.** A new session hands you a compose bar seconds
before its agent has booted, and anything sent in that window reaches the *shell* instead:
it runs as a command, or does nothing, and is gone with no error anywhere. Both the submit
and the live `/`-line now wait for the agent to actually be up — the second matters as much
as the first, because that path streams to the terminal *as you type*, so half a slash
command can end up on bash's command line with the launch command typed onto the same line
after it. Typing is never blocked and your draft is never cleared; the bar says why nothing
was sent, and you press Send again once the agent is up. It is deliberately **not** sent
for you — firing a sentence somebody was still editing is its own way to lose their words.

**A swallowed prompt says so, and gives the words back** — submit while the agent's TUI
is somewhere other than its composer (a full-screen `/usage` view, an open slash menu, a
crashed CLI back at the shell) and the keystrokes are eaten as navigation; until now your
words simply vanished with no error anywhere. The server does not guess at that state
(measured: none of those views emits a distinguishing byte). It **verifies the outcome
instead** — a compose-bar submit that produces no sign of life from the agent is
reported, and the client puts your text back, but only into a compose bar you have not
already started retyping into. Claude sessions on a server whose hooks are installed;
every gate errs toward saying nothing, because a false alarm on a prompt that did land
would be worse than the silence it replaces.

**And a session that is stuck behind a question says which question** — open a session
in a folder Claude has not been trusted with and it parks on a selector before its
composer ever exists. Nothing about that session looks unusual, so you type a prompt and
send it: the keystrokes are taken as navigation and the trailing Enter confirms the
highlighted row, which is **`No, exit`** — the agent is not merely deaf, it is gone, and
your next prompt lands in the shell. The server now recognises that screen by its
*shape* rather than its wording (an unnumbered list with a cursor, a sibling option and
`Enter to confirm`), so siblings like the external-`CLAUDE.md` imports prompt are covered
too. Such a session is never published as able to take a prompt, and the compose bar
stops claiming it is "starting": it quotes the dialog's own options back to you and
points at the Terminal lens. Your draft stays in the box, because nothing was ever sent.
Answering it — or any hook from the agent — clears the block on its own.
Typing the answer *for* you is a separate, opt-in setting
(`autoAnswerBlockingPrompt`, **off** by default: trusting a folder is what decides
whether an agent may execute what is in it). Turned on, it answers yes to folder trust
and to the external-`CLAUDE.md` imports prompt, one key at a time: it waits for the
screen to settle, and confirms only when the screen shows the highlight on the yes
row, so a dialog that resets its highlight while the agent is still starting up is
never confirmed on `No, exit` (#430).

**Sessions dashboard** — the ▦ button (in the companion app, the dashboard icon on the
Sessions screen) opens every session on every server at once: the
work item(s) each one is on and their state, what it is doing right now, what it just
finished, and what you last asked it, with a **Needs you** strip on top. It is built to
be **true**, not merely filled in: what the hooks prove (the current tool, the last
turn's summary, a commit or a `gh issue close` that touched an item) is shown as fact,
the agent reports only what only it knows (which item, which state), every Claude
session is told how on every prompt, and a turn that changed an item without reporting
it is held for one short report before it ends. A report that has fallen behind says
so on its card. Pin a work item yourself, or switch reporting off for one session.
Every **claude.ai artifact** a session published (an overview page, a plan, a report) is
a link on its card, newest first, and on the closed-sessions list for a week after it ends. It is read
from the publish itself rather than reported, artifacts published before this shipped are
picked up from the session's transcript, and the filter finds a session by an artifact's
title.

A collapsible **Machines** section answers *which machine should I open a new session on?*
For each server it shows its sessions against the soft session limit (and how many are working
or waiting), CPU load and cores, free memory, free **virtual memory** (commit, which can run
out before memory does), free space on each fixed drive, and uptime. A reading that is low
is amber or red, decided by the server (`lib/machine-profile.js`) so both clients agree. The
drive and virtual-memory figures cost the server a CIM query, so they are read only while
the section is open (`GET /api/machine`, cached for a minute); whether it is open is
remembered per device.

**Resources (#1034, companion)** - Mission Control's third tab (it was Machines): what the fleet has and how fast it is
used. It costs no tokens: every figure is one the servers already hold.
- **Each Claude account's week:** how much is used and when it resets; a graph of the week; and a forecast from the pace of
  the last 1, 2, 3, 6 or 24 hours or of the week so far (one choice for both accounts), drawn on the graph: a line where it runs
  out and how long before the reset, or how much would go unused. Beside it, the pace a day that uses it up exactly by the reset. One line says which
  account new work should go to. A pace drawn from under 3 points is called a rough guess (Claude reports whole percents).
- **At a glance:** a row a machine: its worst reading in words or "Has room", its sessions as a bar, how full its memory is.
- **Each machine:** sessions that need you, work and sleep against the soft limit; memory, processor, virtual memory and
  disks; the memory sleeping sessions hold and how many slept over a day; its account, its share of the week's tokens, its
  server version. One column on a phone, two on an open foldable, up to four on a big screen.

The readings come from Claude's own status line, filed by the week they belong to (its reset time), so a session that still
reports the account before a switch never counts for the new one. Every rise is kept in `logs/account-usage.jsonl`, of which
the last three weeks are used. `GET /api/account-usage` merges every machine's (`lib/account-usage.js`); use of an account outside these machines
shows after the next answer on one of them.

A collapsible **Leases** section shows every cluster resource lease (below): for each resource,
who holds it (the session and its machine, for how long, until when) and who waits behind it in
order, with a tap through to the holder's session. Its title carries the counts, so it tells
even closed. A session's own card says what it holds, or what it is waiting for, its place in
line and who holds it. The table is read every 10 seconds from one server that advertises
`leases` (a server does so only when `leases.authority` is configured; each forwards to the
lease authority); when the authority cannot be reached the
section says the table is unknown, and the cards say nothing, rather than show an empty or old
table. Display only: release stays with the holder.

The session limit is **soft** (`maxSessions`, default 10): a machine never refuses a new
session for the count. The **New session** sheet shows how many sessions the chosen machine
already runs, amber at the limit and red past it.

**Background agents** — the agents Claude runs in the background (`claude agents --json`) are listed machine-wide on the server (`GET /api/dashboard/background-agents`): name, project folder, state and what a blocked one is waiting on. Read-only, fetched only when asked and cached for 30 seconds, and a machine without a recent `claude` simply reports it as unavailable.

It is a place to work FROM: your **Favorites** lead it; sessions group by **why they are not
working** (needs you, including a session stuck in a menu, working, running on its own,
blocked on others, idle, done), by server or
by work item; filter by text or machine and choose the order; and **hide** a session that is
not relevant (with an undo) into a Hidden tab, stored on its server so every device agrees.

In the **companion app** the dashboard is a **session board** you can act from: three columns
(**Needs you**, **Working**, **Idle / done**), and on a wide window it fills the main area whenever
no session is open. A question card answers with one press per option, a session waiting on you
takes a one-line reply, **Stop** interrupts a working session, a session stuck in a menu gets Esc,
and **Not waiting** clears a reported wait. **Closed in the last days** keeps a week of closed
sessions, grouped by day, and **Reopen** starts a new session that resumes that conversation on
the same server.

**Why a session is idle** — the session list and the dashboard say why a session that is not
working is not working: it is waiting on you, it will carry on by itself (a CI run, a build, a
usage cap, with how long), it is blocked on someone else, or it is done. Hard signals come
first; what the agent reports at the end of its turn fills in the rest. When an agent
reports it is waiting on you and it is not, **Not waiting** (in the card's menu, beside its
entry in the Needs you strip, where a hidden session shows, or on its row in the session list)
clears it. The session list also has a **filter by title** box.

**Hand off a long session** — a Claude session that has run for days re-reads its whole
context on every turn, and past ~700k tokens it starts losing track of what it already read.
When one is idle, its own report says it is waiting on someone else or done, and its context
has passed the session's hand-off point (below), the companion's board offers **Hand off** on its row. One press makes
the session update its tracker and write a brief for its successor (it posts no GitHub
comment), says whether closing it would lose anything, then starts a fresh session in the same
folder from that brief. The old session closes only once the new one has actually started a
turn and nothing would be lost; otherwise it stays open and the row says why. Every failure
leaves it as it was, and **Cancel** works at every step until the moment it closes. The brief is
written outside the session's folder, so a session that asks before writing files will ask once.

**It also happens on its own.** About once a minute the server hands off, one at a time, any
session the board would offer it for, with no press. The successor is named like the old
session with a number after it, `name (2)`. A **Cancel** or **Dismiss**, or an attempt that ended
kept or failed, stops it trying that session again until you type into it. The successor of an
automatic hand-off is not handed off on its own again until its context has grown 50k past its size
at the end of its first turn, or has reached its budget's own hand-off point. That successor (the server's own, and a
session's own, #685) starts on **Sonnet** when the old session's launch command names no model: it takes the work up at a
task boundary from a brief, and Opus was the main model of 17.5% of the routine sessions' spend (usage report, 2026-12-15).
A command that names a model keeps it; a hand-off you press, a replacement of a dead agent and a resumed conversation are
left as they were; `handoff.successorModel` names another model, `""` or `false` runs the command as written. Every start and every
outcome (closed, kept, failed, cancelled) is appended to `handoffs/handoff-log.jsonl`, with who
started it, the context size, the verdict and the successor, so the automatic hand-offs can be
judged afterwards. The briefs are kept for a week.

Tune it with a `handoff` block in `config.json` (`ctxThreshold`, default: the session's
context budget; `childCtxThreshold`, default 200000: the size for a session that has a lead (it was started
with `parentId`), used when it is smaller than the general one, so raising `ctxThreshold` never raises the
children's (#630); `idleMin`, default 10; `staleSelfMin`, default 30: a reported "wake myself" wait with nothing running that could wake it (a background command, async subagent, Monitor, pending wake-up or cron job, or a live child session, #443) is stale after that long idle, so the hand-off takes it; `auto: false` to go back to the button only;
`enabled: false` for neither), read live. Claude only: another agent is offered nothing.

**A big child hands itself off (#630).** A child on one long task is rarely idle, so the scan above
never reaches it. When a session that has a lead passes the child size mid-turn, the server puts one note
on the answer to one of its own tool hooks, asking it to hand itself off at its next finished step. The
agent chooses the step: it runs `node scripts/wt-handoff.js ask` and ends its turn, and the ordinary
hand-off follows about a minute after that turn (wrap-up, brief, a successor under the same lead, then the
close), logged with `trigger: "self"`. Nothing is ever typed into a running turn. The successor of an
automatic hand-off is told only once it has also grown 50k since it was first seen, so one that starts near
the size does not hand off again at once. The note is sent once per session and not for
a subagent's tool calls, an unknown size, a session without a lead, a hidden one, with automatic hand-off
off, after a Cancel or Dismiss, during a restart hold or a usage freeze. The ask is refused in the same
cases, and dropped if another turn starts before the hand-off does. An asked hand-off skips the idle time,
boundary and size gates, and a wait on itself holds it only for work a successor could not start again; every
safety gate still applies. Claude only.

**A session kept open is asked once more (#879).** The old session stays open when its verdict said something
would be lost, often only because a child session was still running. An hour after that (`handoff.recheckMin`,
default 60; 0 turns it off), once it is idle with no child session or background job left, web-terminal asks it
once more whether it can close, and closes it on a yes. It is not asked while it holds a question for you, while
its terminal is open somewhere, while text is unsent in it, after someone worked on in it, or when its successor
is gone. A second no is final: closing it is then up to you.

**Before Claude's idle compaction (#610).** Claude compacts a conversation of 200k tokens or more
on its own once it has been idle 54-55 minutes (before its one-hour prompt cache expires), whatever
it was waiting on: 62% of the fleet's compactions in Nov 26-Dec 7. So from 15 minutes before
that point (`preCompactLeadMin`, default 15; 0 turns it off) such a session is handed off at that
200k bar even while it waits on its own background command or Monitor, or reported no boundary.
A wait on you, an open menu, a usage cap, or a live child session, subagent, wake-up or cron job
still holds it, and the wrap-up still keeps a session whose running job would be lost.
The log line says `beforeCompaction: true`.

**Check-in on an idle session (#443, #458, #461)** — a session that said it would resume on its own
(`wait: self`) can lose whatever was meant to wake it: a watcher killed by a restart, a timer
cut off by a compaction, a report another session never posts. Once such a session has been
stale (nothing alive that could wake it, see `staleSelfMin` above) for another hour and a half (so, with the defaults, once
it has been idle **2 hours**, #685: at an hour 47.5% of the check-ins found nothing changed), web-terminal types **one** short, tagged question into it: are you finished (report wait
`done`), or was a watcher lost (pick the work back up), or do you need the owner (report wait
`you`)? The answer is the wait the session reports, not its prose. The session list and the
dashboard show it: "Checked in 14:02 → done", "→ resumed", "→ needs you", or "→ still nothing
running" when it reported self again with nothing to wake it. Its answer often starts a fresh
watcher, and that one can miss its event too, so a session that answered self or external (or
reported nothing while work is still listed as running) is asked again once it has been idle
`repeatMin` (default 60) minutes since that
answer, then twice that, then four times (1 h, 2 h, 4 h; but never before the session has been idle 2 h since its answer, so the
first repeat comes at 2 h), at most `maxPerPeriod` (default 4)
times per idle period (#463). A session that answered "you" or "done", or pressed Esc, is not
asked again until it has been active again. Never typed into a session that is
working, compacting, booting, capped or armed to auto-resume, in a menu, asking you a question,
waiting on you or reported done, showing an API error (until it has stood an hour over the turn it cut, below), being handed off (or handed off and not
active since), under a restart hold, or that someone typed into in the last 10 minutes
(counted from the server's start after a reload); never when its transcript cannot be read,
because "nothing running" must be a reading, not a failed read; Claude only. The chat lens shows it as a **Check-in** system turn,
never as "You". Every check-in and every answer is appended to `handoffs/check-in-log.jsonl`.
On by default: a `checkIn` block in `config.json` turns it off fleet-wide (`enabled: false`) or
tunes it (`afterMin`, default 90: minutes after the session became stale, so 120 min idle with
the default `staleSelfMin`, which the hand-off keeps at 30; `everyMs`, default 60000: at most one check-in per scan), and
`PATCH /api/sessions/:id/brief` with `{"checkInOff": true}` turns it off for one session.
Two more cases are asked even though something is still listed as running (#456), each in its own
words: a lead whose child sessions have **all** stopped (finished, or waiting on someone - often
on it), once the last of them and the lead have been idle 120 min, whatever its own watchers say;
and, as a backstop, any reported self-wait idle `withLiveWorkMin` (default 120) minutes, because
a running watcher is not proof it will ever fire. So every reported self-wait is first asked at 2 h
idle, and raising `afterMin` alone delays nothing: raise `withLiveWorkMin` with it. A session that reported waiting on someone or something else (`external`: CI, a PR, another
session) is asked too once idle `externalMin` (default 120) minutes (#458, #685): what it waited for may
have come without waking it; if it is still pending it reports `external` again, and one that
reports nothing keeps its standing wait ("→ blocked on others"). A wait on you
and a session that reported done are never asked. The log line records which case asked (`why`).
A turn cut short by an API error (#461) reports no wait at all. Network failures such as
"Connection lost mid-response" or "Can't reach the API server" now count as transient, so once
Claude goes idle on the turn the error cut (about a minute later), the worker types `continue`.
It never types for an error line that only appeared on screen in a turn that then finished, or
after you pressed Esc, and it gives up after continue, continue, /compact until a turn succeeds.
If that gives up, or the error is one it never retries, the session is asked once its error has
stood `apiErrorMin` (default 60) minutes, in its own words: what failed, and to pick the work
back up if it is unfinished. It is asked once per run of failed turns, never hourly.
A session whose wait was cleared without a new one (you or another session typed a follow-up,
and its reply reported nothing) is asked too if reporting is on for it, it has reported before,
and work is still listed as running after `withLiveWorkMin` (#463), in words that say it reported
no wait. Why a session was NOT asked is in `handoffs/check-in-skips.jsonl`: the gate that refused
it (typing, cannot tell, a menu, ...), one line per session when the reason changes and the same
reason at most every 15 minutes; "no reading yet" is not logged.

**A check-in wakes a whole conversation, so it is asked only when it can learn something (#540).**
Three layers, cheapest first. (1) **No repeat on an unchanged session:** after an answer, the repeat
above waits for the session's world to change as well as for the clock: its reported wait, its work
items, the work listed as running, its child sessions, the tracker state of its items (a PR
merged or closed), the CI of an open PR finishing, or its wait's deadline (`checkBy`) passing. The first look after an answer records that state; the clock alone never asks
again. A session whose state cannot be read is never typed to (the same fail-closed rule as before).
Something that finishes without touching any of those is seen on the next change, not by itself.
(2) **A cheap pre-check:** before a check-in is typed, a fresh small model (the agent registry's
cheap tier, Haiku for Claude, tools off) reads the session's last turns and its published state and
answers `skip` (what it waits on is plainly still pending: nothing typed, held quiet by layer 1),
`tell` (it needs you: a card on the dashboard, nothing typed) or `wake` (type the check-in as
before). Any failure of the model, a timeout, an answer that is not one of the three, or a session
showing an API error means `wake`: the pre-check never makes a check-in rarer by failing. It cannot
overrule a reading that proves the session stranded (its own wait with nothing alive to wake it, or
every child stopped). `checkInPrecheck` in `config.json` turns it off (`enabled: false`), overrides
the model (`model`, a CLI alias) or the timeout (`timeoutMs`). (3) **A big session is handed off,
not woken:** when the answer is `wake`, the session has been idle `bigIdleMin` (default 60) minutes
and its context is above the hand-off threshold, the existing hand-off (#340) starts instead, so the
next wake reads a brief and not the whole conversation (`checkIn.handoffInstead: false` turns that
off; the hand-off's own gates still apply: its off switch, a Cancel, typing, a draft). Every
decision (skipped, told, woken, handed off) and the session's context size is appended to the usage
ledger (`~/.claude/usage-ledger.jsonl`, `WT_USAGE_LEDGER_FILE`), and the check-in log gets
`precheck` and `handed-off` events and the verdict and reason on `sent`. A session found unchanged
is compared again only every `checkIn.changeCheckMin` (default 10) minutes. No restart is needed:
`server.js` and `lib/` only.

**An unsent draft holds the server's prompts (#479)** — the server never types its own prompt
(a check-in, a hand-off, the restart hold's question, a supervisor wake or close-out) into a
session whose input box holds text a person typed and did not send: the prompt's Enter would send
their words with it. It reads what is left in the box from the keys it forwards (Enter sends,
Ctrl-C at an idle prompt clears, Backspace and the line-edit keys are followed; history and
anything it cannot follow count as a draft). The prompt is deferred and retried (the restart hold's "back" notice only until its timeout),
and the refusal is logged as `draft`; a supervisor close is refused too. A draft nobody has typed
into for the check-in's quiet period rides the session row as `composerDraft` (for clients) and
shows under the Journal's **Needs you** (`release` says how it ends): send it, or clear it (Ctrl-C at the idle prompt), and the session is reachable again. Esc Esc (or
`/rewind`) opens Claude's Rewind picker, which can put an old prompt back in the box, and an Enter
the server cannot see land (a slash command, a key it does not follow, a recalled prompt) may not
have emptied it: in those cases Ctrl-C does not release it (`release: "send"`), and the session stays held until Claude next reports a prompt sent.
A plain shell (no agent with a composer) is not followed.

**Notices that need nothing wake no model (#1021)** — a subagent's note that it only still waits, a message
from another session that says the same again or changes nothing, and a supervisor case beside a question
that already stands before you are held at the server. Anything that may be news, a failure, a question or
an order goes through, and so does whatever the rule cannot read. A held message that says something comes
with the session's next turn, and a subagent that then stays silent for two hours is reported to its
session. `GET /api/notices/held` lists what was held, with its words; `noticeGate` in `config.json` turns it
off, whole or by part ([docs/CONFIGURATION.md](docs/CONFIGURATION.md)), with no restart.

**A script for the bug hunt's routine steps, off by default (#1021)** — starting the next bug, following a worker,
passing its fix on and closing it, from data the server already holds; a model is asked only for a real decision, in
one small call. `bugDispatch.mode` in `config.json` turns it on (`on`), or lets it only write down what it would do
(`dry`). See [docs/BUG-DISPATCHER.md](docs/BUG-DISPATCHER.md).

**Wake a coordinating routine, off by default (#1046)** — the server can tell one Claude Code routine per project
when a session has a result, is stuck or has a question for you: grouped, capped per day, quiet at night and over
Shabbat, with no model deciding anything. `dryRun` only logs what it would send. Agents get the same news cheaply with
`wt_sessions since`. See [docs/WAKE.md](docs/WAKE.md).

**One alert when a machine goes down (#1021)** — a machine of the cluster that gives no answer for ten minutes is
told to your phone once, by script, with what is known: nothing answers there, only its web-terminal is broken, or its
sessions are stuck. Quiet hours hold it, and drop it when the machine is back by then. Name a laptop that sleeps in
`machineDown.sleeps`, and one other machine as `machineDown.deputy` to watch the one that watches
([docs/CONFIGURATION.md](docs/CONFIGURATION.md)).

**The supervisor, phase 1: facts and the journal (#466)** — the first part of a cluster-wide
supervisor ([docs/SUPERVISOR-DESIGN.md](docs/SUPERVISOR-DESIGN.md)). It is **read-only**: it
takes no action on any session yet.
- A reported wait can name what it waits on, so it can later be looked up: `"target"` is one of
  `session` (`id`), `lead` (the session that opened this one), `pr` and `ci` (`provider`
  github or ado, `repo`, and `number`, `pr` or `runId`), `workitem` (`ref`), `time`
  (`until`, ISO) or `child` (`ids`); `"checkBy"` gives the minutes until it is overdue. A wrong
  shape is refused with the right one; a wait with no target works as before.
- **Decision cards (#492):** a `you` wait can carry `"decision"`: a `question` (up to 200
  characters), an optional `context` (up to 1200, paragraphs kept), 2-4 `options` of `label`
  (up to 80) and optional `consequence` (up to 240), and an optional `recommended` option index.
  Only a `you` wait takes one, and it clears with that wait. The companion shows it as a card in
  Mission Control; a pick is sent to the session as the reply `Decision: <label>`. A card is read alone,
  often on a phone (#570), so a decision (and each standing `asks` entry) is refused, with the
  reason, when its question, context, labels or consequences point at a lettered option defined
  only in the agent's chat (`option C`, `B only`, `staged from B`, a label that is a letter); the
  agent must say what each choice is.
- `POST /api/sessions` takes an optional `goal` (one line, up to 300 characters). A hand-off
  successor inherits it.
- **A new session's name carries its work item's number.** The server adds `#<number>` when the name has none: from the one item the
  `goal` names, from the session a hand-off replaces, from the item Mission Control starts, else from the first item the session's agent
  reports in its first two hours. Several items, or none, leave the name as written (a lead's list is not what it is for), and so does a
  name that holds an item already. The answer of the create says the name it got; running sessions are never renamed (`lib/session-name.js`).
- `POST /api/sessions` also takes an optional `favorite: true` (#595): the new session is pinned to the
  favorites, with the same rank a star gets: every new pin, started or starred, goes to the TOP of the favorites (#714; the rank is the negated wall clock, so no cluster coordination), and a drag-reorder keeps its explicit rank. It is for a session a PERSON starts (the companion's
  New session, Fork and Resume send it); an agent's call sends nothing, so children, hand-off successors and
  workers never fill the favorites group. Any value but the boolean `true` is ignored (the session is still
  created), and a hand-off successor keeps the pin and rank it inherited. The answer always carries
  `favorite` and `favoriteRank`; a client that gets no `favorite` is on an older server and pins with
  `PATCH /api/sessions/:id/favorite`.
- A launch command (`autoCommand`) is at most 500 characters; `POST` and `PATCH /api/sessions` refuse a longer one with a
  `400` that says so, and never store it cut (#753). Move long text to a file (`--append-system-prompt-file <path>`).
- `POST /api/sessions` also takes an optional `model` (#533), a model name such as `sonnet`, `opus` or `claude-sonnet-5-5`: the server puts `--model <name>` inside the command's claude call, right after the `claude` program word (so `claude "go"; exit` still runs on that model), unless that call already names one (its own choice wins), and answers the model of the command it stored as `model`. A name with brackets such as `opus[1m]` is stored quoted. It is a 400, with a reason and nothing created, when the name is malformed, when the command has no claude call (`model` is only for claude sessions) or cannot be read as a plain shell line, or when the flag would push the command past its 500 characters (never cut to fit). The same rule and the same name check (`lib/model-flag.js`) serve the supervisor dispatcher's model (#525). A routine task (fix with a repro, review round, watch/deploy/merge run) names `sonnet`; design, ambiguous or security work and the one final gate stay on the default.
- Every server appends its sessions' lifecycle (opened, hand-off, closed and why: closed, reaped,
  handed-off, exited, lost) to `logs/sessions-journal.jsonl` and serves it at `GET /api/journal?since=`.
- `POST /api/sessions/:id/prompt {text}` types one `[web-terminal supervisor]` prompt, only when the
  gates the check-in and the restart hold use all allow it (idle, ready, no menu or blocked
  prompt, no restart hold or hand-off, nobody typing); otherwise it answers `refused` with why.
- On the lease authority (`leases.authority`) only, every server is polled each minute into one
  work graph (`GET /api/supervisor/state`: sessions, leads and children through hand-offs, Needs you,
  Live, Ready to close, History). A session whose lead is no longer listed by the server that lead was
  last seen on, on two scans at least 5 minutes apart with that server answering, is marked an orphan
  (#562: sessions never move between servers, so another peer being down for days does not blind it; the
  cluster-wide `complete` flag still says whether every server answered); a lead whose own server did not
  answer, or one the supervisor never saw, makes it "unknown", never an orphan. Changes are logged to
  `handoffs/supervisor-log.jsonl`.
  Config `supervisor`: `enabled` (default true), `exclude` (server names left out entirely),
  `everySec` (default 60).

**The supervisor, phase 2: wake on fact and reach the owner (#467)** — the supervisor now acts,
only on what can be undone, and only through the gated prompt of the session's own server.
- **Wake on fact (R1).** Every targeted wait is looked up each scan: `session`, `lead`, `child`
  and `time` from the cluster graph; `pr`, `ci` and `workitem` through the `gh` login and the ADO
  REST API (`ADO_PAT`, read from the User environment and never logged; `supervisor.ado.org` and
  `.project` say where ADO targets live). The answer is pending, resolved, gone or unknown, and
  **unknown never acts**. A resolved or gone target wakes its session **once per wait** with
  `[web-terminal supervisor] Your wait "<what>" changed: <fact>. Carry on, or report a new wait.`
  The prompt names the wait it answers (`expectWaitAt`), so a session that has since reported a different wait is
  refused `stale`. A bare `#123` target is qualified with the reporting repo when it is reported.
- **Tell an orphan (R2).** A session whose lead is confirmed gone is told so, once.
- **Reach the owner (R4).** A reported wait on the owner (`wait.on = you`, its turn ended) sends a
  new `owner-wait` push from the lease authority only, naming the session's own server, once the wait
  has stood `pushAfterMin` (10), then a reminder every `remindEveryMin` (1440, daily) by day. The phone
  buzzes for these at most once in `pushGapMin` (30): what falls due meanwhile goes out together, one
  notification per session, one sound (#830). An answer stops it; a new report starts it again.
  Approvals, live questions and the supervisor's cards are pushed at once.
- **A session that skips permissions and still asks (#863).** Claude stops on a command it cannot check for a dangerous
  removal, even with permissions skipped. It alerts like any approval; opt in with `autoAllowUncheckedCommands` (off by
  default) and the server says yes for you when the command holds no delete (`docs/CONFIGURATION.md`).
- **A notification says what is asked (#830).** The push itself stays content-free: it carries the pushing
  server's URL (`data.origin`), and the phone reads the words from that server's
  `GET /api/sessions/:id/attention` over the private network - the question with its options, the tool that
  asks for permission, or a finished turn's TL;DR. No answer in 5 s: the notification says so. A tap opens
  the session at once; a summary of several opens Now.
- **A request that waits for your Approve pops up (#829).** A start, a message, a close or an Azure DevOps change someone
  asked for opens over whatever screen the companion is on: who asks for what, the machine, the time left (an hour), with
  Approve / Dismiss / Later (15 minutes) / Hide (on a request to close: Close / Keep it open). It takes no key from the terminal, and its buttons wake a second after it
  appears or the app comes back from off the screen; a click that only brings the window into focus counts (companion 1.169.0). Its phone notification is its own and says what is asked; tapping it opens the pop-up. On Now these cards come
  first. A desktop window that is not in front raises a toast. One Approve is enough: a message whose session is busy
  goes by itself once the session can take it, for up to an hour. Messages that only wait like that are not cards: Now
  shows one small line, "5 messages waiting to be delivered", closed until tapped; opened, each says to whom, what and why
  it waits, and has its cancel ("Do not send it"). They raise no alert and are not counted as waiting on you.
- **Quiet hours.** Nights (`22:00-08:00`), **Shabbat and every Yom Tov** (Israeli calendar) by
  Jerusalem times, from 1 h before candle-lighting (40 min before sunset) to 1 h after tzeit (8.5°),
  computed on the server with no outside service. Owner-wait, approval, API-error, auto-resume and
  idle pushes are **held**, each only when the session's level lets that kind through; when quiet hours end the
  whole cluster sends at most **ONE** push, the supervisor's "N things wait on you", and only if something still does
  (#958): an approval or question still open, a request, an alert that still stands. What was answered, finished or
  recovered meanwhile is not told. If the server that runs the supervisor is down then, nothing is sent and the
  dashboard has it. Without a cluster authority each server sends its own summary; one of several carries `data.count`. Every other alert waits too (#868): a request's push, the account-switch and
  weekly-retrospective messages, the access-key and Claude-login notices, and the desktop app's own toasts. A request
  still lapses an hour after it was filed, so one filed early in the night is not alerted in the morning.
- **One gate for every other sender (#958).** A script that alerts the owner posts to its own machine instead of to ntfy:
  `POST http://127.0.0.1:7681/ntfy-gate/<topic>` (or `/ntfy-gate` with ntfy's JSON form), the same request ntfy takes, from
  this machine only. The gate asks the quiet hours: a routine report (priority 3 or lower, or good news) is dropped while
  quiet, the rest is held for the one push after. Header `X-Needs-Owner: <words>` marks a quiet report that does need
  the owner. Point every sender that reads the config block at it with
  `claudeAccountAutoSwitch.ntfy.server: "http://127.0.0.1:7681/ntfy-gate"`. One server decides for the cluster (`leases.authority`), so
  one event is one alert: "every Claude account is at its limit" is told once, not by each machine. If the quiet rule
  cannot be read, alerts are held. The summary goes out about three minutes after quiet hours end,
  so every machine has handed over what it held; one that wakes up later adds no second notice. `GET /api/owner-alerts` lists what passed and what waits.
- **Mute everything until a time (#868).** In the companion's Quiet hours screen: every alert waits until then, also
  for a session that ignores quiet hours (`PUT /api/quiet-hours {"muteUntil": <epoch ms>}`, at most 25 h ahead,
  `null` to unmute).
- **Notification control (#699).** Each session's push level is Off / Questions (`important`: approvals,
  questions, API errors, auto-resume, and the supervisor's "Waiting on you" push) / Finished (`finished`:
  only the task-done push; one shared table, `LEVEL_KINDS` in `lib/notify-push.js`, mirrored in
  the companion and gated by `tests/notify-levels-parity.spec.js`) / Everything (`all`); Off and Finished
  silence the owner-wait push. The wire values are unchanged; desktop alerts wait for quiet hours too. Quiet hours are edited in the companion (Settings > Quiet hours:
  on/off, night start-end, Shabbat and Yom Tov), saved on every server through `GET/PUT /api/quiet-hours`
  (`supervisor.quietHours`; behind auth, refused untouched if `config.json` will not parse). A session
  can **ignore quiet hours** (`PATCH /api/sessions/:id/ignore-quiet-hours`, `ignoreQuietHours` on the
  session list) only where config `supervisor.quietHours.sessionExceptions` is true; by default nothing is let through (#958).
- **Stale notifications leave the phone, seen or not (#748).** A notification is retracted once what it
  reported is over: "finished" when the session runs again, an approval once answered, an API error once
  recovered, "auto-resumed" when that turn ends (one rule, `statusEndsAttention` in `lib/notify-push.js`),
  "waits on you" once the supervisor's ladder drops the wait or case, and anything a closed session
  still shows. The FCM clear names the kind it retracts (`data.clears`) on its own collapse key, and the
  companion keeps its own record of what it shows (Android cannot read a notification back) and orders
  clears and alerts by the server's `ts`: a clear removes only its kind, never a newer alert or a summary,
  and an alert older than its clear is not shown. A clear naming no kind (opened, closed) removes any kind. ntfy cannot recall a push.
- Every action shows inline on its session in `GET /api/supervisor/state` (`supervisor`,
  `waitState`), with `quiet` and the recent `actions`; every decision is logged with its inputs.
- Config `supervisor`: `wake` (false: plan and log only), `ownerPush`, `remindEveryMin`, `pushAfterMin`, `pushGapMin`,
  `actionsPerHour` (default 4 per session), `resolveEveryMin` (default 2), `ado`, and
  `quietHours` (`enabled`, `nights`, `timeZone`, `holyDays`, `latitude`, `longitude`, `candleMin`,
  `tzeitDeg`, `marginMin`, `sessionExceptions`; `false` switches them off).
- **A push needs a transport:** `push.provider` (`fcm` with `push.fcm.serviceAccountPath`, or ntfy).
  With none configured, the supervisor decides and logs, and nothing reaches the phone.

**The supervisor, phase 3: the dispatcher and the night shift (#468)** — what the rules cannot
settle becomes a **case** for the Supervisor's own brain: one Claude Code session on the
authority, named `web-terminal supervisor`, that the server starts when the first case needs it
and again whenever it is gone (at most once per 5 min). It works in `handoffs/supervisor/`, where
the server writes its standing rules (`CLAUDE.md`, from `lib/supervisor-dispatcher.md`: the
"bother the owner last" ladder, coaching, the verbs) and where it keeps `notes.md`, its memory
across hand-offs. The #351 reaper and the check-in leave it alone. Its row carries `role: "supervisor"`.
- **Sonnet, short context (#525).** It runs `supervisor.dispatcher.autoCommand` (default
  `claude --dangerously-skip-permissions`) with `--model <supervisor.dispatcher.model>` added
  (default `sonnet`) unless the command already names a model; `"model": ""` runs the command as
  written; a refused name is logged at its start. Once its context passes
  `supervisor.dispatcher.handoffTokens` (100000; never later than the generic #393 point) while it
  is idle with **no case in hand** (one handed over or taken in the last 30 min, not resolved, not
  with the owner; read from the case log, not its own report) and every #393 safety gate agrees
  (idle `handoff.idleMin`, nobody typing, no draft, `handoff.enabled`), the server **closes it and
  starts a fresh one** the usual way: its rules rewritten, the configured model, `notes.md` as its
  memory. No wrap-up, brief or successor run; the generic auto hand-off and the hand-off route
  refuse it: a run that failed or was kept would leave a dispatcher nothing can be typed into.
- **Cases** (`lib/supervisor-cases.js`), at most one per rule per session and wait: **R2** an orphan
  whose lead is gone waits on it (stand in for the lead); **R3** no progress: the same check-in answer
  twice in one idle period, or a wait past its own `checkBy`; **R4** a session waiting on the owner
  (by day too; the owner's push still goes out): the dispatcher answers it if the rules settle it or
  it can be undone, steers round it, or asks the owner; **R6** a turn working with no hook for
  `hungMin` (45), not already stopped, with nothing live under it (no command, subagent, Monitor or
  wakeup); **R9** the same failure back across turns:
  every session row now carries `circling` (`lib/circling.js`: the tool and failure line seen most
  often in the last 6 h, numbers blanked, its fingerprint `fp`, with how many times and over how many
  prompts), read from the transcript pass that finds background work; a case needs `circleMin` (4)
  over 2+ turns, and is keyed on the fingerprint, so a new wording is the same case.
  A case whose trigger moves on (a new report, the turn ends) is retired. Cases and cards are logged
  to `handoffs/supervisor-cases.jsonl`. Session text a case line quotes (a name, a wait, a failure)
  is stripped of `` ` $ " \ ``, so a line typed into a shell by mistake stays inert.
- The case reaches the dispatcher as one tagged prompt (`Case <id> (<rule>): ...`) through the
  gated prompt; its first case rides its command line, because a fresh agent reads `active` until
  its first turn ends. **Paused, switched off or at its usage cap**, or a case it has not TAKEN
  (acted on with a verb naming the case, `ask-owner` or `resolve`) 30 min after it was handed
  over, goes **straight to the owner**: "Needs you", and an owner-wait push on the same ladder
  as a reported wait (held at night; an R4 case is that wait itself, so it is not pushed twice). The morning push says what the night shift did
  ("Overnight: 2 answered, 1 coached, 3 woken. 4 things wait on you").
- **Verbs** (`scripts/wt-supervise.js`, Bearer auth, authority only, every one re-checked):
  `sessions`, `cases`, `case <id>`, `tail <session> [n]`, `wake|coach|lead <session> "<text>"`,
  `answer <session> "<text>" --undo "<how>"` (an answer for the owner must say how to reverse it),
  `ask-owner <case> "<question>" [--propose <session> "<text>"]`, `resolve <case> "<what>"`. A typed
  verb counts against the session's `actionsPerHour` and the dispatcher's own
  `dispatcher.actionsPerHour` (30). No verb restarts, kills or changes config.
- **Recommend first, then act (section 12).** Every class (`wake`, `coach`, `answer`, `lead`; `close`
  and `spawn` arrive with phases 4 and 5) acts by default, because each can be undone; the owner
  flips one to recommend with `supervisor.autonomy.<class>` or `POST /api/supervisor/autonomy`. In
  recommend mode, and ALWAYS for a text asking for what only the owner decides (merging or pushing,
  GitHub comments, deleting data, an install, spending money, anything outward-facing, releases
  and licences - matched word by word and deliberately broad: a false positive costs only a card;
  merging, pushing and comments can be lifted per repository, below), the verb
  makes a **card** instead: `POST /api/supervisor/cards/:id {decision: approve|dismiss}` types it
  (through every gate) or drops it; each class's record (approved, dismissed, pending) is in
  `GET /api/supervisor/state` (`cases`, `cards`, `dispatcher`, `autonomy`).
- **Repositories that need no card for a PR or a comment (#979).** `supervisor.noCardRepos`, empty
  by default: run `node scripts/wt-no-card-repos.js add owner/name` (`remove`, or no argument to
  show) on each machine; no restart. In a session whose own folder's GitHub `origin` is listed, the
  supervisor's merge, push and short issue comment are typed, and journalled with how to undo them.
  Only a plainly worded step goes through ("merge PR #12 once its checks are green"): any doubt
  is still a card, and so is any word, flag or name outside that wording (design section 6a).
- **Cards explain themselves (#498, design section 12a).** Each card carries a `title` ("The
  supervisor proposes: ..."), `does` (what Approve does, in plain words), `target` (its session's
  status, headline and work items) and `why` (recommend mode, or the owner-only word it
  mentions; a negated mention is no hit). Besides `approve`/`dismiss` the route takes
  `send {text}` (Edit, then send: the owner's one-line text, through the same gated deliver),
  `tell {note, dontAsk}` (a note to the supervisor's own session) and `later {hours}` (1-24,
  default 3: hidden until then, `laterUntil`). Every 409 carries a plain-words `reason`. A
  pending card **retires** when its session is proven gone (missing on two scans its own server
  answered; an unreachable own server retires nothing, another peer down blocks nothing) or
  replaced; the record counts `edited`, `told` and `retired` apart. A note that does not fit the
  gated prompt is refused (400, `reason`), never cut.
- **Escalations say what you are asked (#498).** Each case in `GET /api/supervisor/state` carries
  `owner` (`kind` question or stuck, `title`, `ask`, `whyYou`, `checking`). A case the rules
  escalated only because the dispatcher did not act on it in time stays the dispatcher's for one
  more 30-minute window (still handed to it, out of the push and the inbox), then reaches the
  owner saying why; one escalated because the dispatcher is off, paused or capped reads
  "Stuck: ..." with what to do. `POST /api/supervisor/cases/:id` also takes `write {text}`
  (through the gated deliver; closes the case), `later {hours}` and `tell {note}` (to the
  dispatcher; the case is its again), only on a case escalated to the owner (else 409).
- **Answered in the companion (#729).** Mission Control's Now shows each pending card and each case
  escalated to the owner beside the other cards (on the authority, when it serves the home): Approve
  and Dismiss (both can be taken back for a few seconds), Edit, then send, Tell the supervisor, Later,
  and for a case a reply typed into its session or "Nothing needed". A refusal shows the server's
  `reason`.
- Routes (authority only, behind auth): `POST /api/supervisor/act`, `GET /api/supervisor/cases[/:id]`,
  `POST /api/supervisor/cases/:id {action: resolve|ask-owner}`, `POST /api/supervisor/cards/:id`,
  `POST /api/supervisor/pause {paused}`, `POST /api/supervisor/autonomy {class, mode}`,
  `GET /api/supervisor/tail/:id`. The app's switches live in `handoffs/supervisor-settings.json`.
- Config `supervisor.dispatcher`: `enabled` (false: every case goes to the owner), `cwd`,
  `autoCommand` (default `claude --dangerously-skip-permissions`), `actionsPerHour`, `hungMin`,
  `circleMin`.
- **The Supervisor entry (#475)** — the dispatcher is the fleet's supervisor, not one of its sessions,
  so it is out of the regular lists and never hidden. Server: `countedSessions` (everything but the row
  `isDispatcherRow` names: its `role: "supervisor"`, or the server's own id for it) is THE list of what
  counts as a session - the machine's session count and soft limit (`/api/machine`) and a replacement's
  capacity check - and the supervisor's own `live` list leaves it out (Mission Control has its own rule
  for the row, #532); the check-in scan (#443) never asks it what it waits on
  (the server types its cases into it and replaces it). Every entry of `actions` in `GET /api/supervisor/state`
  carries `caseId` (the case it served, else null) and `undo` (how to take back an answer given for the
  owner, else null; `POST /api/supervisor/act` takes `undo`, and a card keeps it through Approve).
  Companion: one **Supervisor** row under Mission Control opens its page - the dispatcher's state with
  Pause / Resume and Talk to it, what waits on you, open cases, the autonomy switches, and the decisions
  feed with each one's case and undo. The session list and the sessions board read their rows through
  `listedSessions`, which hides the dispatcher ONLY while the entry stands for it (the authority answered
  with that dispatcher's id; before the first answer the server's `role` decides): with the supervisor
  switched off, or the authority moved, its row is an ordinary session the owner can open and close.
  `app.html` still lists it (its server fields are unchanged). The dispatcher's own wait on the owner
  (a question, a blocked prompt) shows as the entry's state ("Waiting on a prompt") and, by #532, as an
  Answer-now card.

**The supervisor, phase 4: close-out, then close or mark ready (#469)** — **R5**: a session that
reported `done`, is idle, has no viewer at all and nothing live under it is asked to **close out**:
check and fix its uncommitted and untracked changes, unpushed branches, worktrees, the processes
and sessions it started, and the tracker. It answers as **state**, never prose:
`node scripts/wt-closeout.js clean`, or `... blocked "<what is left>"` (`POST /api/session/:id/closeout`,
hook token only). The rules are `lib/closeout.js`.
- **Clean means the subject is finished in full (#543):** merged, not just pushed; every PR the
  session opened completed (open, queued or building is not); reviews answered; leftovers only in a
  tracker item; nothing it started still running. A PR it owns still open keeps it open, watching.
  A PR **shared** by several sessions keeps exactly one owner open: the others answer
  `clean --pr "<ref>" --owner <session id or name>`, and are ready to close only while that owner is a
  live session (an id, a `replaces` alias, or a name one session carries) that has not reported done.
  Naming itself is refused; an owner a complete scan does not find (`owner-gone`) or one that reported
  done (`owner-done`) is **Needs you**, never ready, never closed.
- The prompt is typed through the session's own server's gated prompt as a **template**
  (`{template: "closeout"}`): that server builds the text, naming its own path to `wt-closeout.js`.
  It is asked once per done; a typed prompt, or a report of a wait that is not `done`, is new work
  and clears the answer, so the next done is asked again. At most `maxAsks` asks per day.
- **Clean, and an agent opened it** (the #351 verdict): closed once it has stayed quiet
  `closeAfterMin`, is not a favourite, and no live session names it as its lead (children close
  before their lead). The close goes through `POST /api/sessions/:id/close {closeoutAt}` on the
  session's own server, which re-checks every gate right before the kill and refuses the owner's
  session whatever the caller says. The journal records `closed-out`; the transcript stays, so
  `claude --resume` brings it back.
- **Clean, and the owner opened it** (or its opener is not known): **never closed** by the
  supervisor. It is marked **Ready to close** in the journal, for the owner's one tap.
- **Blocked**, no answer in `answerMin`, or asked `maxAsks` times: **Needs you** (and the owner-wait
  push, held at night), never a forced close. Each session in `GET /api/supervisor/state` carries
  `closeoutState`.
- The dispatcher's `wt-supervise.js close <session>` (`POST /api/supervisor/close`) closes an agent's
  session after its clean close-out, under R5's own gates (switched off, `close: false`, the quiet
  wait, a live child, a scan some server did not answer) and the dispatcher's hourly budget.
  A turn that starts after the answer, typed or not, voids it. `supervisor.autonomy.close: recommend`
  turns every close into a card; Approve closes it.
- Config `supervisor.closeout`: `enabled` (false: no asks, no closes; Ready to close is plain
  done-and-idle), `close` (false: ask and mark, never close), `askAfterMin` (5), `answerMin` (60),
  `closeAfterMin` (15), `maxAsks` (3), `closingMin` (15: how long a close you approved waits for the session before it comes back to you). The #351 reaper keeps running until R5 has proved itself.

**The supervisor, phase 5: replacement sessions (#470)** — a job whose session can no longer
carry it gets a **replacement** on the same machine (its working folder exists only there),
linked through `replaces`, so its lead and its children still find it. The rules are
`lib/replacement.js`.
- **R7, a dead agent.** A session row carries `agentGone {seenAt, endedAt, reason}` when its
  agent's process (`claude.exe`, the registry's `agentExit`) was seen under the session's shell
  and is gone now. Claude's `SessionEnd` hook (now installed by `scripts/install-hooks.js`; re-run
  it on each machine) fires on `/exit` and Ctrl-C twice, so `endedAt` set means **someone exited it
  on purpose**: never replaced, never a case. Gone with no exit hook means it **died**: after
  `supervisor.spawn.goneMin` (5) an R7 case goes to the dispatcher. Nothing is judged dead until
  the agent was seen running (a reload re-learns it), nor while the exit hook is not installed.
  The gated prompt refuses `agent-gone`: nothing is typed into the shell left behind.
- **The dispatcher's `wt-supervise.js spawn <session> [--fresh] [--note "<text>"]`**
  (`POST /api/supervisor/spawn`) asks the session's own server (`POST /api/sessions/:id/replace`),
  which re-checks everything and picks the way:
  - **the agent died**: the server writes the brief (`handoffs/handoff-<id>.md`: the last report
    and items, the tracker refs, the goal, the dispatcher's note, the last turns). The replacement
    **resumes the same conversation** (`--resume`) when its transcript's last line is sound, and
    starts fresh from the brief otherwise (or with `--fresh`). Once it starts a turn, the old
    session (a bare shell) is closed.
  - **the agent runs** (a stuck job, an orphan whose work should go on): the supervisor starts a
    hand-off (`trigger: "supervisor"`); the agent writes its own brief, and the old session closes
    only on its clean verdict.
  - Both are the #340 hand-off run, so every failure leaves the old session where it was. Refused:
    a deliberate exit, a restart hold, a hand-off already running, a person typing, the dispatcher.
- **R8**: never on a machine at its session cap (`maxSessions`) or below its free-commit floor
  (`supervisor.spawn.commitFloorGb`, default 8, set per machine); a commit that cannot be read
  refuses too.
- `spawn` is undoable (the old transcript stays), so it acts by default;
  `supervisor.autonomy.spawn: recommend` makes it a card, and a note asking for an owner-only
  action always does. A replacement of an agent's session is an agent's session (R5 may close it);
  one of the owner's stays the owner's.

**Resume by work item, on any machine** — a session's brief and its hand-off are named after
the SESSION; the work is named after its **work item** (`ado:25309`, `#413`). Whenever a
session's work on an item ends — it is closed, it exits or crashes, it is found gone after a
restart, it is handed off — and whenever an item enters its report or changes state, the server
appends one line per item to `logs/work-items.jsonl` (rotated at 5 MB): which session, on which
machine, when, and how it ended. `GET /api/work-items/<ref>/events` lists them;
`GET /api/work-items/<ref>?cluster=1` merges every server's answer with the newest snapshot and
the hand-off brief, and an agent in a session gets the same from
`node scripts/wt-work-item.js ado:25309` — the starting point for a `continue ado:25309`.
web-terminal does not write tracker cards itself: set `workItemHook` in `config.json`
(`{"command": "C:/Program Files/nodejs/node.exe", "args": ["C:/tools/wi-flow.js", "card"], "timeoutMs": 30000}`)
and the server runs that program once per item with a JSON payload on stdin — the reason, the
item, the session, the machine, the agent's last report and the session's brief. No shell is
used (a `.bat`/`.cmd` is refused: name the program and pass the script in `args`); a failure is
logged and never holds up the close. Absent, nothing runs.

**A delivered item stays delivered** — once any session reports an item `ready-for-test`, `committed`
or `done`, a later session calling it planning, in progress or blocked does not move it back: the
dashboard, the board, `GET /api/work-items/<ref>/events` (`state`), the usage ledger and the weekly
retrospective keep the delivered state, and `wt-report.js` says so. To reopen it on purpose, the report
carries `"reopen": true` on that item. The log keeps what each session said, so older rows read the
same way. A bare `#12` names no particular repo and is never held.
A delivery made on another machine holds here too, once the usage ledger has brought it over.

**One item in progress per session** — a report holding two or more `in-progress` items that are not
one unit is taken as sent, and `wt-report.js` prints a warning naming them. One unit means the tracker
records one as the other's parent (an epic and its child: a GitHub sub-issue or a first line `Part of #N`,
an Azure DevOps parent link). A tracker that cannot be read in 1.5 s counts as no link.

**Probe sessions** — a session opened to test or measure the server takes `"probe": true` on
`POST /api/sessions` (a session it opens, and its hand-off successor, are probes too). Its work items go
to `logs/work-items.probe.jsonl`, which nothing else reads, and no `workItemHook` runs for it.
The mark is per server: a child a probe opens on ANOTHER machine must send `"probe": true` itself.

**What each machine is for** — `machineCapabilities` in `config.json` is a short static list
(`["builds", "flutter", "adb"]`, `["controllers", "host:ci-vm-1", "avoid:heavy-builds"]`):
lower-case letters, digits and `. _ : -`. It is returned by `GET /api/machine` (`capabilities`),
`/api/version` and the cluster's server list (`machineCapabilities`), so a dispatcher can pick the
least-loaded machine that has what a job needs. A malformed list is refused whole
(`capabilities: null` with `capabilitiesError`), never trimmed.

**See how close a session is to compacting** — Claude compacts where its `autoCompactWindow`
setting says, not at the model's window: at 400k it compacts at about 367k, which is 36% of a
1M window. The server reads that setting from `~/.claude/settings.json` (a change applies within
seconds, no restart) and publishes each session's **context budget** on its metrics: warn at
250k at 400k (5/6 of the hand-off point), hand off at 75% of the window (300k; never above 500k), compact at the window minus 33k.
With the setting unset, the model's window is the limit. The size compared is never above the token
count of the session's last request (Claude computes its percentage against the auto-compact
window, not the model's). The companion colours the ctx figure on
the session card and the meta bar against it: green, amber from the warn point, red from the
hand-off point. It also shows how many times the conversation has compacted (`↻3`), counted
from the transcript. An older server publishes no budget and the colour keeps its old % rule.

**Prepare a machine for a restart** — one action, one honest answer.
`node scripts/wt-maintenance.js prepare "Windows update"` (add `--server <url|name>` for a cluster
peer) sets a **restart hold**. The hold **asks, it does not order**: every agent session is asked,
through its own terminal, whether a restart suits it now, and "no" and "later" are fine answers
(in the middle of a long build, with unpushed work). A session is asked only when it is idle at
its composer: one that is mid-turn, or parked on a permission prompt or a menu, is asked once its
turn ends, so the text is never queued behind a turn or answers a question. "Asked" means the
agent's own prompt hook carried the text. A prompt the agent visibly did not take is typed again,
up to three times. While the hold is on, new sessions are refused (`503`; pass `"force": true`
to override) and no hand-off starts.

The session answers with a command, `wt-maintenance.js answer yes|no|later [--minutes N]
[--reason "..."]`, which reports its answer to the server as state under its own
`$WT_SESSION_ID`; nothing it writes in the chat is read. `yes` (after it has brought its step to a
safe stop) makes it `ready` once its turn has ended and nothing runs under it. `no` makes it
`declined`, with its reason, and blocks the restart until the hold is cancelled or a new one is
prepared. `later` makes it `deferred` for N minutes (5 to 240, default 30), after which it is asked
again, at most four asks in all. A session that has been asked, ended its turn and said nothing
stays `answering`: silence is not agreement. A plain shell is never asked and is `ready` when
nothing runs under it.

`wt-maintenance.js status --wait` reports one verdict per session (with its answer): `ready`,
`working`, `needs-you`, `busy` (a build or test still running under it), `answering`, `declined`,
`deferred` or `not-told`. It exits 0 once it is safe to restart, which means every session is
`ready` or `gone` (closed since the hold began). The verdict is decided from state the server already has. The hold clears itself once
the restart has happened: the machine rebooted, every tracked session runs in a new process, or
the worker itself is a new one (so a hold over a machine with no sessions clears too; a hot
reload of `server.js` keeps the worker and never counts). The sessions it had asked are then sent
a "the machine is back" notice once they are up again. `wt-maintenance.js cancel` lifts it by
hand and tells every session it had asked that the restart is called off and to carry on as
normal (typed once each is idle at its composer). Routes: `POST /api/maintenance/prepare`,
`POST /api/maintenance/answer` (`{sessionId, answer, minutes?, reason?}`), `GET
/api/maintenance/status`, `DELETE /api/maintenance`.

**Usage freeze: the machine pauses its own spending.** When usage rises unusually, the usage
monitor (`claude-memory/usage-monitor.js`, every minute, reading each transcript incrementally) freezes the machine first and then
sends the alert. The freeze is one file, `~/.claude/usage-freeze.json` (fields `since`, `reason`,
`by`, `windowM`, `top`). If the file is there, the machine is frozen, even when the file
cannot be read. Only a resume removes it, so a restart never clears a freeze. The scripts
that spend (the AM8 pre-PR review, the bug-hunter) check the same file. While it is there,
web-terminal:
- refuses new sessions (`503` with `usageFreeze`; pass `"force": true` to start one yourself);
- types one short notice into each agent session that existed when the freeze began. A session
  that is mid-turn (Claude queues it for the next step; that is the session spending) is told to
  finish only its current step, start no new subagents, sessions, reviews or `claude -p` runs,
  then wait. An idle one is told to start no work and, if something wakes it, to check
  `wt-freeze.js status` first. Both say lifting the freeze is the owner's decision. It never goes
  into a permission prompt, a question, a menu, a session still booting, a capped session, a turn
  an API error cut, or a shell whose agent exited;
- types nothing that would start spending again: no check-ins, no automatic or supervisor
  hand-off (a run already under way holds before it boots its successor; a person's forced
  hand-off still passes), no replacement, no gated prompt (the answer is `refused: usage-freeze`), no 5-hour
  auto-resume `continue` (it waits and is sent after the resume), no API-error continue or compact;
- runs no model of its own: the inbox summary, the Mission Control Analyst and the check-in
  pre-check fail with reason `usage-freeze` (the app shows its usual "could not answer" words).
  The Monday retrospective waits for the resume (a freeze that lasts into the next one skips that
  week: build it by hand); one run by hand during a freeze has its figures and no judgement.

`node scripts/wt-freeze.js freeze "<reason>" | resume | status [--server <url|name>]` drives it
by hand. After a resume, the sessions that were told while mid-turn are told that the freeze is
lifted and to carry on; an idle one is told nothing (it had nothing to carry on with). The
resume is logged with who did it.
Routes: `GET /api/usage-freeze`, `POST /api/usage-freeze` (`{reason}`; an existing freeze is
never overwritten; one by hand takes over an account's stop, #1043), `DELETE /api/usage-freeze` (`?by=account-stop` lifts only an account's stop). `GET /api/version` carries `usageFreeze` (null,
or `{since, reason, by, told, pending}`) so the companion can show it. The monitor's thresholds
live in `config.json` `usageMonitor`: `autoFreeze` (default true), `fastWindowMin`/`maxFastM`
(10 min / 10M weighted units), `windowMin`/`maxWindowM` (30 / 25M), `freezeGraceMin` (5),
`escalateM` (5M) and `escalateCooldownMin` (30), `dayBudgetM` (150), `cooldownMin` (120).

**Share scarce resources across the cluster** — one queue for AM8 slots, test VMs, office
controllers and build turns (`slot:`, `vm:`, `controller:`, `build:`), so two sessions on two
machines cannot take the same VM and a crashed session cannot hold one forever. ONE server is the
authority (`leases.authority` in `config.json`); every other server forwards lease calls to it
with its cluster token. `node scripts/wt-lease.js acquire vm:X [--wait]` from inside a session
asks YOUR machine's server, which is granted or queued (FIFO, with its position). With `--wait` a
failure that may pass (no answer, a 5xx, an answer with no lease in it — a server or the authority
restarting) is tried again until the minutes run out; a `4xx` ends the wait at once (and with
`--no-session` the first request is never repeated, as it could make a second lease). The lease ends
on `release`, at its TTL, after three missed heartbeats (only a lease without a session needs
them), or when its holder session ends — closed, reaped or crashed: its server tells the
authority at once, and the authority confirms every holder's session against its machine each
minute. The next waiter is then granted. An authority that cannot be reached grants nothing (fail
closed) and stops nothing: holders keep running, and a returning authority restarts their
heartbeat clocks. `leases.resources` reserves a resource for a role (`reservedFor: "release"`) or
bars it (`neverLease: true`). A request may state `needs: {memGB, diskGB}`, checked against this
machine's own readings (`/api/machine`) before anything is queued. `wt-lease.js record <id> --pid
N --path <dir>` lists what the lease started on this machine; release kills only a recorded pid
that is still the same process (by creation time, never by name) and removes only recorded
folders inside `leases.cleanupRoots` (none until configured) — junctions are unlinked, never
followed, and nothing in or above a git repository or worktree is ever removed. Only the lease
table that granted a lease can declare it ended, so a rolled-back or replaced authority never
triggers a cleanup. A session closed by its own hand-off passes its leases to its successor. Only the lease's holder — its own machine and its session (`$WT_SESSION_ID`, or `--no-session` for a lease taken without one) — may release or heartbeat it; anyone else gets `403`. `wt-lease.js list` shows who holds what, who waits, and for how long. A call to or from the authority that fails (unreachable, timed out, or answered 5xx or with no JSON; a 4xx is the authority answering, not a failure) is logged on the calling server, naming the call, the lease or resource, the peer, the failure and the elapsed time; at most once a minute per kind, with a count of the repeats.
Routes: `POST /api/leases`, `GET /api/leases[/:id]`, `POST /api/leases/:id/heartbeat`,
`DELETE /api/leases/:id`, `POST /api/leases/:id/record`, `GET /api/admission`. The companion's
dashboard shows the table (Leases section, above).

**Scoped tokens: a credential for one job (#769).** A full API token can do everything the owner can,
so an agent that only has to LOOK at the cluster, or only has to ASK for work, gets a token that can do
that and nothing else. A scoped token (`wts_...`) lives in its own store (`scoped-tokens.json`, git-ignored;
`WT_SCOPED_TOKENS_FILE` moves it), never in `api-tokens.json`, and only the auth gate reads it. Two grants:
`read` (the cluster's sessions, a session's recap, transcript and scrollback, the usage freeze, and the
token's own `GET /api/scoped-token/self`) and `bridge` (`read`, plus filing a start or a message request
that waits for the owner's Approve, and reading that request's status). Any other route answers `403`; an
unknown, expired or revoked token answers `401`, and is never retried as another kind of credential. It is
never accepted as a WebSocket login or as the key of a direct-terminal token. Mint, list and revoke with the
CLI on the machine that holds the store, no restart needed: `node scripts/wt-scoped-token.js create --label
duet-bridge --grant bridge [--days N] --out token.txt` (90 days by default, 180 at most; the token goes to
the file, only its id is printed), `list`, and `revoke --id <12 hex>`; `enroll --hash <sha256> --label <l> --grant <g>`
registers a token made on another machine without the token ever coming here (what the Duet bridge's `install` runs). **A `bridge` token renews by itself:**
used with under 30 days left, it gets the life it was made with again (same token, same grants, nothing for
its holder to do). `create --no-renew`, or `renew --id <12 hex> off`, stops that; any other token renews only
with `--renew`. An expired or revoked token never comes back. If a renewing token nears its end anyway (nobody
used it, or the renewal could not be saved), you get a push at 14 days, at 3 days and when it has ended. To replace one, `create` a new one, then
`revoke --id` the old; two tokens may share a label and are revoked one at a time. On a card, a request
filed with one names its credential as `scoped:<label>`. The rules are one table, `lib/wt-grants.js`;
`tests/wt-scoped-token.spec.js` walks every route of `server.js` under every grant.

**Switch a machine's Claude account** — with two Claude subscriptions, move a machine from one
to the other without logging in again. In the companion, the account button on a machine's card
(Resources, or Board → Machines) shows who that machine is logged in to and the accounts saved on it; pick
one and the machine switches. Its **running** sessions follow with no restart, because Claude Code
rereads its login from disk. Only the login changes (`claudeAiOauth` in
`~/.claude/.credentials.json`, `oauthAccount` in `~/.claude.json`), plus Claude Code's own approval
of the move (`approvedAccountMoves` in `~/.claude.json`): without it, Claude Code 2.1.341 and later
stops a running session at its next request and waits for someone to pick an account. The server
writes that approval **ahead of any switch**, for the move between every two accounts the machine
knows (the saved ones, the active one, and any already named in an approval), at start, when the
login changes and every minute. So a switch by hand (`/login` in a Claude session) does not stop
running sessions either; a first-ever account is approved within seconds of its first login. MCP logins and everything else in both files stay as
they were. The current login is saved before every switch, so its newest
refresh token is never lost. Each machine is switched on its own, and each keeps **its own** saved
copy of each account in `~/.config/web-terminal/claude-accounts/` (readable only by you): never
copy one machine's login to another, or they may log each other out. To add an account on a
machine, run `/login` in a Claude session there, then save it (the sheet's **Save this login**, or
`node scripts/claude-account.js save`). The same from a terminal: `node scripts/claude-account.js
status | save [label] | switch <label|email>`. Routes: `GET /api/claude-account`,
`POST /api/claude-account/switch` (`{"account": "<label or email>"}`),
`POST /api/claude-account/save`; advertised as the `claude-account` capability. No response ever
carries a token.

**On macOS** the login is in the login keychain (item `Claude Code-credentials`), with
`~/.claude/.credentials.json` only as Claude Code's fallback when there is no item. The account is
shown and saved as elsewhere (saved copies are owner-only files). A **switch** works only while the
whole item is small, about 2 KB: `security` takes no more on stdin. A login with several MCP server
sign-ins is larger, and the switch then says so and changes nothing; use `/login` there, or set
`"claudeLoginOnCommandLine": true` in that Mac's `config.json`. That setting is off by default, because
every user of the Mac can read the tokens (with `ps`) while the write runs. Whether a running
session follows a switch on macOS has not been verified. A login renewal and the Duet bridge's login
are not supported there.

**Switch automatically at the weekly limit** (opt-in, per machine) — set
`"claudeAccountAutoSwitch": { "enabled": true, "ntfy": { "topic": "<your topic>" } }` in a machine's
`config.json` and, when the account it is logged in to reaches `switchAtPct` of its **weekly** window
(default **95**%, 50 to 100; Claude never reports the 100% that refuses a request), it switches
itself to the next saved account and sends one ntfy message: from which account, to which, and when
the old one's week resets. The next account is the next saved one by label that is not known to be
capped and whose saved refresh token has not expired; if none is left, nothing switches and one
message says so, naming the earliest reset. **An account that also serves other things can keep a
margin:** `"switchAtPctByAccount": { "<email or label>": 80 }` gives it its own switch point, and no
automatic switch moves into it once its week has reached that point, as this machine or a peer it can
reach has read it (#1037). Set it on every machine. **And a point to stop at:**
`"stopAtPctByAccount": { "<email or label>": 90 }`. A machine that cannot leave that account (no other
account has room, or switching is held or failing) keeps working up to the stop point, then stops and
asks you (#1043): a usage freeze of its own, one alert, and agents finish their step and wait. To go
on, tell any session there to lift the usage freeze; it does not ask again on that machine until that
account's week resets. The stop lifts by itself once the machine is on another account or the week has
reset. A session parked on the cap, weekly or 5-hour, resumes
on the new account through the usual auto-resume. The trigger is the status line's weekly reading,
and only a reading from an API response that **began after** the last switch counts (the status line
can redraw the old account's numbers for a while after a switch), and never one that names a weekly
window (its reset time) seen on the account switched away from: a running session can carry the old
account's numbers for a while even on a new response (#490). At most one attempt per
`cooldownMinutes` (default 30; a failed switch is reported and not retried before then), and never
during a restart hold; a reading that is waiting out either one is kept across a restart. A switch
that cannot prove the login on disk is the account it wrote (another writer refreshed it at that
moment) says so in its notice, and no further automatic switch happens until you switch by hand.
The notice has its own `ntfy` target, so it does not turn on the session pushes. Read live; off by
default.

**The Duet bridge's login** (#817) — a machine that hosts a Duet bridge shows its login on the same
page as a row of its own, labelled **Duet bridge** (usually under the same email as the host's). It is
renewed the same way, and only into the bridge's own folder; the account switch never touches it.
A peer that predates this simply shows no bridge row.

**Renew every Claude login from one page** (#764) — a Claude login has a fixed deadline about 30 days
after it was made, and using it does not extend it: when it passes, the machine's sessions stop on a
login that has expired. `http://localhost:7681/claude-logins`, opened **on the PC you sit at** (use
that machine's own port if it is not 7681), renews the logins of this machine and of every cluster
peer in one sitting. **Renew logins** starts a `claude auth login` for every login that falls due
within `windowDays` (default 25) on each reachable Windows machine, and the page then shows one
**Authorize** button per machine and account. claude.ai blocks a scripted click on its Authorize
button, so that one click per machine and account stays with you; the page does the rest. The
approval comes back to the PC you sit at, goes to the login on the machine that owns it, the new login
is tried with one real request, and only then is it installed through the same code as the account
switch above, so running sessions keep going. A renewal never installs a login for a different
email or organization than the one wanted (the page says "wrong account approved"), and **Restart**
and **Cancel** sit beside every login in progress. A machine needs the `claude` command and Git for
Windows (Claude opens its login page through Git bash); any other machine says why it cannot renew.
A machine that holds one email in several organizations renews only that email's ACTIVE login (the
others are listed as skipped, with the reason: make one active with the account switch first).
Config in `config.json`, read live: `"relogin": { "alert": false, "alertDays": 5, "windowDays": 25,
"recentDays": 3, "command": ["claude"], "ntfy": { "topic": "<your topic>" } }` (`recentDays`: a login
renewed that recently is not started again; `command`: the claude to run). With `alert` true, set on
ONE machine only, that machine sends one ntfy notice a day while any login is within `alertDays` of
its deadline or past it (to `relogin.ntfy`, else the server's own `ntfy`), with a link to the page when
`publicUrl` is set. Routes, all behind auth: `GET /api/claude-account/relogin` (this machine's logins
and renewals), `GET .../relogin/overview` (every machine), `POST .../relogin/start`
(`{"email", "restart"?}`), `.../deliver` (`{"email", "code", "state"}`), `.../cancel`
(`{"email", "machine"?}`), `.../renew` (`{"only"?: [{"machine", "email"}], "force"?}`) and
`.../alert-check`; advertised as the `claude-relogin` capability. No response, log or push carries a
token, and the authorize address leaves the server only while a login waits for its approval.

**Renewal starts by itself and the approvals open without a password** (#797) — nobody presses
Renew, and the PC you sit at needs no web-terminal login. **Who acts:** among the reachable machines
that can renew and have a registered push device, the first by name (case-insensitive) is the
*actor*; each machine computes the same answer from `GET /api/claude-account/relogin` (booleans
`canNotify`, `auto`, `frozen`, never a device), and the overview's `auto` says who it is, or why
nobody (for example no machine has a push device). **When it starts:** every 5 minutes (and once
90 s after boot) the actor looks; when a login on any reachable machine is within `alertDays` of its
deadline or past it, it starts every login in the `windowDays` window, so the clicks come in one
sitting a month. This covers the Duet bridge's login too, as its own login beside the host's. It
starts nothing before 08:00 (the actor's own clock) or during quiet hours (`supervisor.quietHours`; the
first tick after both does), nothing on a machine under a usage freeze (the notice says so; a manual Renew still
works), and never while a renewal is already waiting or verifying. A renewal that ended expired,
refused, failed or cancelled is started again the next day, not sooner; a **wrong-account** approval
is restarted at once (from 08:00), at most twice per login a day, whether or not that login is itself
within `alertDays`. When logins are due and nothing reached a waiting approval (every start refused, or
the machines frozen), a "could not start" notice goes out instead, once a day and without a link; a
refused start is logged. **The notice:** one a day, through your own push
(FCM wake, plus ntfy when the provider sends it; kind `claude-relogin`), naming the accounts and
machines to click, and which machines were not reachable or under a freeze ("not started"). **The
link:** the ntfy tap target is `http://127.0.0.1:<port>/claude-logins?t=<signed link>`, which opens
the page on the PC that taps it, so the relay for the approvals binds on that PC. The link is
HMAC-signed and purpose-bound, ends with the latest waiting renewal and never more than 12 h after it
was minted, and only the machine that minted it judges it (another PC asks it through the cluster
token; nothing secret is copied, and clock skew cannot matter). It opens the page, its overview and
a **Restart** of a renewal the overview lists (an already approved login is tested again, not thrown
away), and nothing else: it is read from a header, never
sets a cookie, and every other route refuses it. The page strips it from the address bar. No link
goes into ntfy when `ntfy.includeContent` is false, and none into FCM, a log or a push record. An
expired or invalid link shows a plain "this link has expired" page. A signed-in client (the
companion) gets a link with `POST /api/claude-account/relogin/link` (answered by the actor).
The PC that opens the link must run this version; an older one shows its login page. **Off switch:**
`"relogin": { "auto": false }` on a machine stops it acting (default true). The page groups the
approvals by account: "Sign in to claude.ai as <email> in this browser, then click each Authorize
below"; advertised as the `claude-relogin-auto` capability. State in `relogin-auto.json` (gitignored).

**Helper sessions don't pile up** — an agent that starts a session with `POST /api/sessions`
(often on another machine) and never closes it used to hold one of the machine's session slots
for as long as it lived. Now a session nobody opens within two minutes of creating it counts as
agent-started (a person opens the session they just made; an agent's API call never does, so
this does not depend on how the caller logged in), and once its turn has ended and nobody has
looked at it or touched it for `spawnedSessionIdleCloseHours` (default 6, `0` turns it off; only a
number is accepted, anything else is the default; read
live from `config.json`) the server closes it and logs a `spawn-reaper: closed` line. A session
that is running, waiting on you, compacting, running a background command, favourited, or held
by a usage limit is never closed, nor is one whose state the server could not read (it keeps it
rather than guess), and neither is any session the server did not see created (restored after a
restart, or made another way). The successor of an agent-started session handed off to a fresh one
is agent-started too. A caller can pass `spawnedBy` (a short label)
when it creates a session; session rows carry `spawn: { by, spawnedBy, createdAt, parentId }`.

**Helper sessions show as children** — a session that opens another passes its own id as
`parentId` on `POST /api/sessions` (inside a web-terminal session that is `$WT_SESSION_ID`; the
parent may be on another machine, and a malformed id is refused with 400). In the companion's
session list the helper sits under its parent, indented; one whose parent is on another machine
stays in its own machine's group, and its family line (below) names the parent. On the dashboard a helper sits under its parent
within a column, says who opened it, and the parent's card lists the sessions it opened with
their status, each one tap away. A hand-off keeps the tree at both ends: a helper's successor
stays under the same parent, and a parent's successor publishes `spawn.replaces` (the ids it took
the place of), so helpers that still name the old id, on any machine, find their parent.
A session that hands **itself** off (it opens its own successor mid-turn, e.g. when its context
fills) passes `replaces: "$WT_SESSION_ID"` on `POST /api/sessions`: the new session is recorded as
its successor (its predecessor's parent, goal and pins, a `hand-off` in the journal), never as its
child, so it is not an orphan once the old session closes. Only the session itself may: the server
traces the request to the session it runs in and refuses anyone else (403), a `parentId` other than
the replaced id (400), and a session that is not on this server (404).
A script that sends only `spawnedBy` (no `parentId`) is traced instead: when the request comes from
this machine, the server follows the calling process up to the session it runs in and records that
as the parent.

**Moving sessions between parents** — the family can change after a session is created.
`PATCH /api/sessions/:id/parent` `{"parentId": "<id>"}` moves a session under another one
(`{"parentId": null}` makes it top-level). Send it to the server that owns the session; it works
for any session, including one the server did not open (restored, or opened by hand). The new
parent must be a live session on some reachable machine (404 otherwise), and never the session
itself or anything under it (409: a loop). `POST /api/sessions/:id/children/move`
`{"to": "<id>" | null, "children": [ids]?}` hands a session's children (all, or the ones named)
to another session; any server takes it and forwards each child's move to the machine that owns
the child (in parallel, 8 s at most per machine). The answer lists `moved`, `failed` and
`unreachable` (machines that are offline or refuse this server's token: any children there were
not moved, so the answer is 207, never a clean 200); 200 when all moved, 207 when only some did.
A peer's own failure (its 401 for this server's token, a 5xx) is reported inside `failed` and
never passed off as the answer's status.
A server that can do this advertises the `session-parent` capability. An assigned parent survives
a restart, beats the parent the session was opened with, and is kept by a hand-off successor.
From a shell or an agent: `node scripts/wt-family.js parent <id|me> <id|me|none>`,
`node scripts/wt-family.js move-children <from|me> <to|me|none> [--only <id>,...]` and
`node scripts/wt-family.js show [<id|me>]` (`me` is `$WT_SESSION_ID`). In the companion, a
session's menu has **Move under...** (a picker over every session on every machine, never the
session itself or its own sub-sessions) and, when it has sub-sessions, **Hand sub-sessions to...**.
In the session list, a session with sub-sessions in its own machine's group has a line under it (`N sub-sessions`, counting
every level below it): tap it to fold them away and again to bring them back. Folded, the line keeps one
status dot per hidden session, so a helper waiting on you still shows; the choice is remembered
on the device.
A run often spans machines (a lead on one box opens workers on two others), which the per-machine
groups cut apart, so every card with relatives on any machine has a **family line**:
`↑ <parent> · <machine>   ↓ N sub-sessions` (the machine only when it is another one). Tap it
for the whole family: the tree from its top-most session down, on every machine, with live status
dots and the session you came from marked; tap a row to open that session. Inside a session, a strip
under the title lists its ancestors, each one tap away, and opens the same family view.

**A colour per machine** — set `serverColor` on each server and its sessions carry that colour
in the session list and on the dashboard of every client.

**Cluster** — merge several servers into one sidebar, each showing its own CPU and
**free memory** so you can pick where to work; optional direct-terminal mode skips the
proxy hop for a large latency win. The tokens servers hold for each other **renew
themselves** before they expire, each peer shows its token's days left (flagged under 14),
and `node scripts/cluster-relink.js --apply` re-links any broken link from one machine
without typing a password — see [docs/CLUSTER.md](docs/CLUSTER.md#peer-tokens-renewal-and-relinking-415).

**A machine that is off never holds the view up (#715)**: a peer that was unreachable on its last read is answered from that record at once while one background read re-checks it, and the companion paints Mission Control's last answer (with its age) from a cache on a cold start.

**Headroom, not percentages** — the memory readout leads with the room actually left
(*"12.7G free of 31.7G"*), keeping the percentage as context, and colours on the
absolute figure. A percentage saturates exactly where the choice matters: 92% and 98%
are six points apart while the room underneath goes 2.5 GB to 0.65 GB — the difference
between a box that copes and one that is unusable. A server too old to report it falls
back to the percentage rather than showing a fabricated zero.

**Load view** — switch it on (the chart button in the web sidebar, the memory button in
the companion) and every server reports its **paging rate** (hard page reads per second,
the signal that tells 92%-and-coping apart from 92%-and-thrashing), what web-terminal
itself is costing there, and what each individual session is costing — so "which box,
which session" is answered from the list instead of by guessing. It is off by default
and polls nothing until switched on, because each reading costs the server a
whole-machine process query. The CPU/free-memory figure above costs the server nothing
and is always *reported*, and **both clients** show it whether or not the load view is
on — see [docs/CLUSTER.md](docs/CLUSTER.md#server-load-152) for how the companion gets it
for free too.

**Which device did the work** — every prompt is logged with the device that sent it
(phone, tablet or a desktop, told apart by its tailnet address; never the prompt text),
and `scripts/device-ops-report.js` turns a week of it into operations and active hours
per device, in and out of office hours.

**Usage logs (#425)** — written by the server, never shown to an agent, never holding prompt
text, each rolled over at 20 MB: `handoffs/handoff-skips.jsonl` (a session the automatic
hand-off scan passed over, with the gate that said no), `logs/session-cost.jsonl` (the
status line's `cost` and context size, sampled per session), and `logs/device-views.jsonl`
(a client attaching to, switching mode on, and leaving a session, keyed by tailnet address
like the line above), and `logs/ui-events.jsonl` (#608: which companion screen was on view and
for how long per device, which surface - route, screen and card - answered a wait, each `you`
wait's start and wait-to-answer, each push sent and opened; the companion sends screen names
and its device kind in an `X-WT-UI` header (a `?ui=` on the short socket a card replies over)
and batches visits to `POST /api/usage/ui-events`; names and counts only; the usage report sums
it for the fleet). `node scripts/phone-usage-snapshot.js --device <host:port>` keeps the
companion's daily foreground time from a phone over adb in `logs/phone-usage.jsonl`.

**Mission Control, server side (#501)** — the API a cluster-wide Mission Control view reads:
- **Work-item details (#502):** `GET /api/work-items/:ref/meta` and `GET /api/work-items/meta?refs=`
  read an item's title, type, state, severity/priority, author, assignee, area or labels and linked
  pull requests (with their state) from GitHub or Azure DevOps, cached for 10 minutes and served
  stale while refreshing. An unreachable tracker or a bad token answers the last copy with `error`
  and `staleSince`, never a blank.
- **Projects and areas (#503):** config `projects` groups sessions and work items into projects (by
  repo, ADO project or folder) and areas (ADO Area Path, a GitHub label or a folder); anything
  unclaimed lands in **Other**. `GET /api/mc/projects` lists them, answered by the cluster's lease
  authority (another server answers `409` naming it).
- **Progress stage (#505):** a report item may say how far the work got (`triage` ... `merged`,
  `tested`). Evidence from the tracker wins over a stale report: a merged pull request or a closed
  work item shows at least Merged, and a stage never moves backwards (its history is kept). An
  Azure DevOps item's own state counts too (#561): Committed or Parked shows PR open, Merged or Ready
  for test shows Merged, Done shows Tested; a Removed item is not taken as fixed just because it is closed.
  For an Azure DevOps item its station is the authority (#569): the companion shows the state as ADO
  names it (Parked, Ready for test, ...) in place of the stage label on a subject's row and its progress
  track, and the stage is held to it - Committed and Parked show at most In review, Reopen at most
  Fixing - whatever a session reported when its pull request merged into a feature branch (the stage
  bars count such an item under that held stage). GitHub items keep the generic stage.
- **Subjects (#504):** `GET /api/mc/subjects` joins every server's sessions on the work item they
  report into one subject each (live sessions and the week's closed ones), with its details, stage,
  what it waits on and the runs (an orchestrator and its helper sessions) that group several;
  `GET /api/mc/subjects/:key` answers one. `GET /api/mc/projects` counts them per project and area.
- **Answer now / My to-do (#506):** `GET /api/mc/now` lists every session stuck on you (a question,
  a permission prompt, a decision, a reported `you` wait), most blocking first (#732: also, after every wait, the
  supervisor's owner items that are no wait - a close-out it could not finish, a person's unsent draft holding back
  the server's prompts - and background agents waiting on you, as ordinary cards on the same lifecycle): the sessions waiting
  above it and the work items they carry, then tracker severity, then age, with the reason in words.
  **Asks (#526):** a session keeps a standing list of decisions it needs from you (`"asks"` in its
  dashboard report, up to 5, each with its context and 2-4 options), whatever else it waits on. Each
  is one `ask` card after every wait on you; reporting `done`, `self` or `external` does not clear
  it. You answer it from the card (the answer is typed into the session as `Answer to "..." [ask:id]:
  ...` and drops exactly that ask); a prompt you type yourself only dims the cards as **may be
  answered**, and the session drops them in its next report. A session that ends a reply with a
  question it never listed shows as a **possible unreported question** (a fixed rule on the reply's
  end, no model). A turn that itself reported a question or a wait on you is not guessed at. The
  supervisor's own dispatcher (#532) is no session of the lists and counts, but what it needs from you
  is a card like any other.
  **Answered on the card (#541, companion):** an ask or decision card prints its question once; a tap
  on an option chip answers through that same reply path after a 5-second Undo, and a tap on the card
  (or its chevron) expands it in place: the context, every option with its consequence (the
  recommended one starred), and a one-line reply of your own words. A pending AskUserQuestion card
  opens the same way: the card reads the question on its session's screen, and a simple one (one
  question, single choice, no preview, 2+ options) lists its options, a tap answering with the keys
  the answer panel builds after the same Undo; anything else shows no options and **Answer** opens
  the sheet.

  **Answer now holds still (#550, companion):** a card already on screen never moves because
  another card arrived. New cards wait behind an "N new" pill at the top of Answer now and join when
  you tap it, pull to refresh, or come back to Mission Control (at once, when nothing is shown);
  a card the server drops goes, and the scroll stays anchored on the card you have open. An answered
  card folds into a slim "Answered: <choice>" row at once (not after the next poll), wherever the
  answer was typed (the card, the answer sheet, the ask dialog); the row fades out, and Now is
  re-read every 2 seconds for 24 seconds after an answer; a card that a read made after
  20 seconds still lists comes back as "not taken - answer again". A read that fails or times out
  proves nothing, so the answer stands until a fresh read decides. The Mission Control server is unchanged:
  from the send to its list the card took about 2 s, the rest was the Undo window and the 10 s poll.
  **Which item a card is about (#541):** a wait or an ask may name its work item (`"ref"`, one of the
  session's own items; a wrong one is refused with the list). A card shows that item's title; with no
  `ref` it takes a session's one bound item before it reports, the one item reported blocked (a wait)
  or the item whose title and note share at least two significant words (filler like "this" or
  "should" never counts) with the question; otherwise it shows the question alone, never the title of the
  session's first item - except that a session holding exactly ONE work item (a `#0` placeholder is none)
  is what its cards are about (#548). Two cards of one session can therefore carry different titles.
  A decision card shows the first line of its context under the question (the whole text when opened).
  **A wait you answered elsewhere (#547):** when you type into the session's child (or another
  session on the same item) after it reported a wait, the parent's card says "may be answered in
  <session>" and offers **Tell it** (`POST /api/mc/tell`), which sends the parent one line through
  the gated prompt: what you typed there and that session's last reply.
  **To my to-do** (`POST /api/mc/todo`) parks one for the desk and tells its session once, through
  the gated prompt, to carry on and report that wait as external. A to-do can be ticked done,
  reopened or sent back (the same action twice is a success, not an error); **Later** (`POST /api/mc/later`) hides a card for 1-24 hours, and `POST /api/mc/later/cancel` brings it back now.
- **Action waits (#522):** a session that needs you to DO something (try a build on the phone, be
  at home for a drone test, plug in a device) reports `wait: {"on": "you", "kind": "action", "what",
  "steps": [...], "where"}`. It is never shown as a question: it lands at the top of **My to-do**
  with its steps and the device or place, ranked by what it unblocks. **Done**
  (`POST /api/mc/actions/done`) tells the session once, through the gated prompt (never onto unsent
  text in its prompt box), that you did it and it can carry on, and ends that wait, so it no longer
  pushes. If the message may have landed but no answer came, the card stays
  and says so, with no second Done.
- **You press once (#882):** when a session cannot take a Done, a park message or a Tell it just then
  (it is working, has unsent text in its box, a menu or question open, its machine is away), the message
  is kept and sent by itself as soon as it can, for up to an hour. Nothing is ever typed over your draft.
  If it has to be given up, you are told once.
- **Ask (#511):** `POST /api/mc/ask {question, scope}` - a read-only Analyst answers a question
  about every session, a project, a work item or one session, with the sources it used (sessions,
  their reports and recaps, work items, pull requests) and how old that data is. It is a tools-off
  `claude -p` run over what the server already knows (reports, a few recaps, the cached tracker
  details), capped in size, and it never types into a session. The current companion has no Ask
  screen (#722); the route stays for older builds.
  Config `mcAnalyst` (`enabled`, `model`, `command`, `timeoutMs`) in `config.json` only.
- **A card says why it comes first (#706):** a `wt-report` wait or ask may add `why` (one line, at most 160
  characters: the cost of waiting) and `blocks` (a count 1-99, or up to 5 refs: what waits on it). Both are
  additive and refused when wrong, never cut; the card carries them as `why.said` and `why.saidBlocks`, and
  the companion shows ONE reason line - the agent's (amber when it says what waits on it), else the server's
  own ("blocks this session ..."). They never change the order, and `app.html` reads neither.
- **Now, a minimal home (#662):** Mission Control opens on "Now": a header (how many cards wait on you,
  how many items are in progress, how many are stuck), then every card that waits on you - flat, in the
  server's order, its question large, its context, options with their consequences and a reply box showing
  without a tap - then ONE row per live work item (what it does now, its session, a pill: waits on you,
  stuck, its stage, working, waiting), and everything else (finished, waiting for test, not started,
  stranded, closed sessions) folded into one line. Server: `now` in `GET /api/mc/home`
  (`docs/mission-control.md` "Now (#662)"). On a phone (Mission Control narrower than 900) a card's face
  is the question, its reason line, the recommended option as ONE tap (Undo still applies) and Later;
  Show all opens the full context, every option and the reply box, and every target is at least 48 dp.
  An AskUserQuestion option whose label says "(Recommended)" arrives marked `recommended: true`.
  **Per-machine freshness (#708, companion):** under the header, one small chip for each machine whose data is
  old or missing - `XPS 3 min old` (the latest read failed; the age is the read on screen) or `Home unreachable -
  last heard 3 min ago` (it did not answer; its cards may be missing). Amber, like the stale banner. Every machine read fresh: no chip.
  Client only: it reads `servers` of `GET /api/mc/home`; the rule is `lib/services/mc_freshness.dart`.
- **One Now, one home (#513, companion):** Mission Control is the app's only home: Now, Browse and
  Resources, the same on the desktop rail and the phone's bottom bar. Now's In progress lists one row per
  work item, or, switched to **Missions** (kept on the device; offered when the server advertises
  `mc-sessions`), one row per session you started - the cards stay first and flat either way, and a
  mission opens as its own page. **Browse** holds **Sessions** (the session list, with its split pane on a
  wide window: what used to be the separate sessions home, built once and kept) and **Board** (the work
  items' board). Settings "Open on" picks Now or Sessions at launch. Server routes are unchanged.
- **Open foldable and tablet (#1025, companion):** on a touch window at least 600 wide and 480 high the
  session list sits beside the session, and a button at the top of the session hides it. Folding and
  unfolding keeps you in the same session.
- **Two columns for Now (#1028, companion):** on that same open screen the waiting cards sit on the left and the
  selected one opens in full on the right, with its answer box, last reply and work items. An answer offers the
  next card; folding and unfolding keeps the card and what you typed.
- **The homes hold still while you answer (#649, companion):** Now and a mission's page
  keep their cards while a card is on screen - no card leaves, nothing moves. An answered card keeps
  its "Answered" row, one the server dropped is dimmed (same height), and new cards wait behind a
  "N new · M done - show the latest" pill floating over the list (only for cards: the counts, the
  In progress rows and the rest are drawn live); the latest shows on the pill, Refresh or a pull
  (at once when no card is on screen). A mission's page keeps its
  facts live under held cards too.
  A held card does not go stale under you (#661): the server keeps a re-reported wait's card id, so
  an answer is still taken, and on screen a card follows the same question's newer words (the old
  ones struck out), is dimmed and tagged "no longer asked" once nothing asks it, or says which
  server did not answer - never a dead card that looks answerable.
- **Start work (#512, #707):** one entry point in the companion's Mission Control, on every tab (a button at the top of the rail on the desktop, a floating button on the phone that steps aside while a list scrolls down), and on each
  project's page: pick a project, then work items (or a bug hunt with no list), then a machine (the
  least-loaded healthy one is suggested by `GET /api/mc/machines`). `POST /api/mc/start` creates the
  session in the project's folder with a name and a brief for its agent, and binds it to the project
  and work items at birth, so it shows under them before its first report; sessions it starts
  inherit the binding. Config `mc.startCommand` sets the launch command. **Describe (#650):** no work
  item at all - say what it should do; its agent finds the matching item in the project's tracker (open
  and closed) or opens one, reports it, then does the task. A first prompt too long for the launch
  command (or holding characters a shell acts on) is never refused or cut: the session starts with the
  agent alone and the prompt waits in its compose bar for you to send (the companion's New session
  description too). **A mission's + (#593)**, on its
  home card and its page, opens the same sheet with the mission's project and items, and the new session
  joins that mission under its live lead.
- **Start requests (#739):** an agent that must not start sessions itself (the Duet bridge) can ASK for a start: the request is checked as Start work checks it and becomes a "Start a session" card on Mission Control's Now, with a push. The task can be full instructions (up to 5,000 characters): the card shows how it begins and opens the rest, and what does not fit the launch command is typed as the session's first prompt once its agent is ready. Nothing starts until you approve it there; the caller that asked can never approve its own request, and an unanswered request expires after an hour. Contract: `docs/mission-control.md` "Start requests".
- **Message requests (#756):** the same for a message to a running session: the agent asks, the "Send a message" card shows the session and the whole text, and nothing is typed until you approve it (or send your own words instead). A session that is working refuses it, and the card waits. Contract: `docs/mission-control.md` "Message requests".
- **Lines of work (#523):** a project runs several lines of work side by side (a bug hunt, health
  checks, a feature, a release cut), and Mission Control shows each line apart, at the top of Now
  (tap one for its page; the Lines tab was dropped in 2026-11, #561), with its stage bar, what needs you, its sessions and machines; the project is
  a label on the line. A work item's line, first match wins: your **Move to line...** (stored on the
  authority), the line its session reported (optional report field `line`) or was started for
  (Start work asks), or that of the orchestrator that started it; then the project's rules in
  `config.json` `projects[].lines` (listed items, tags, title prefixes, session-name patterns); then
  its tracker parent Feature/Epic; else a line of its own (its run, or the item) - never a
  catch-all. `GET /api/mc/lines`, `POST /api/mc/lines/move`, `?line=` on `/api/mc/subjects`.
- **A session's wait shows once (#546):** a session on five work items that waits on you used to put
  the same "waits on you" line on all five (and count five). The wait is now on the one item it
  names (its `ref`, its only item, the one it reports blocked, or the one its words are about);
  with none it is one card at the top of the line or project page ("Waiting on you"), counted once
  per line, project and area (`waits` on `GET /api/mc/subjects`). Each item keeps only its own stage.
- **Questions with context on demand (#510):** **More context** on an Answer-now card (Now, a
  subject) opens it at three levels - **Just the ask** (and the recommendation), **Context** (the
  work item, what the session did, what each answer does, the inbox digest when one is cached) and
  **Everything** (the last turns, every link) - built from what the server holds, no model run
  (`GET /api/mc/questions/:cardId/context?level=`). **Ask about this option** puts a question to
  the Analyst and shows its answer under that option (`POST .../followup`); **Suggest more
  options** has it propose other answers (`POST .../suggest`), and **Compare** lays every option
  side by side. None of it reaches the waiting session: only a suggestion you pick and confirm is
  sent, as the answer, through the same path as any answer (a decision's or a wait's reply, a
  question's `Other` row - which exists only for one compact question).
- **Questions on the card, answered in place (#531):** a question card on Now shows what it asks - each
  question's header and text, the first two and "+N more" - instead of "answer a question". **Answer**
  opens an answer sheet inside Mission Control (an AskUserQuestion with the session screen's answer
  panel, a decision by its options or your own words, a wait by a reply) through the existing
  server-typed answer path; **Ask about this** on the card puts a question to the Analyst, which now
  also reads the waiting session's last turns, so it can explain the terms the question uses.
- **A card opens to its full context (#571):** tap a Mission Control card (a phone shows it full screen,
  a desktop as a dialog) and read what is needed to answer it, in the session's own words: the
  question or decision with its context and EACH option's consequence (the recommended one starred),
  every work item the session names with its Azure DevOps station (or GitHub stage) and the state it
  reported - tap one to open it - and the session's last reply IN FULL, markdown rendered (not the
  TL;DR the card shows). **Answer** and **Open session** are there too, on the card's own paths. The
  chevron still unfolds a card in place; "More context" still asks a model. A reply the session has
  not written, or a read that failed, is a line saying so. Server: `GET /api/sessions/:id/recap?full=1`
  adds `reply.full` (the default recap is unchanged).
- **Every card follows one lifecycle (#718, companion + server):** answer, Later, To my to-do and Done fold a
  Mission Control card the same way on every screen, and a folded card comes back ONLY with the report that
  brought it back shown on it ("Not taken: ... the session still asks", "Later ended", "Still open: PR #703") -
  never because a timer ran out. Done on an action card that says to merge or land a PR checks it first: one still open stops
  it and the card says so; one that cannot be read is named and Done goes ahead. A to-do's Done or Send back,
  and a Later's Bring back, act at the tap (#711, #712). Every fold and return is logged (`card` UI event).
  Contract: `docs/mission-control.md` (`saidAt`, `checks`); rules: `ai-terminal/DESIGN.md` "Card lifecycle".
  **Follow-ups (#724, #713):** `GET /api/mc/now` reports the Laters running (`laters`), so every device, and the app after
  a restart, shows the Later row and can Bring back (offered only on a server that sends it); a to-do whose session closed
  ends by itself and sits under Done saying so (`ended`); a to-do ticked Done whose card comes back says the session still
  asks; Done's PR lookups are shared per card, so a double tap costs no more than one.
- **One home by project (#589, server):** `GET /api/mc/home` (capability `mc-home`) arranges what runs as
  project > mission > item and places every card that waits on you exactly once: on the item it is about, else on its
  mission, else on its project; `order` lists them in screen order for a "Waiting on you" bar. A card about no work
  item now carries its session's project, so it is no longer project-less. The companion screen follows.
- **The home is what runs (#561):** the companion's Mission Control home (Now) is the **Running** view when
  the authority serves `GET /api/mc/efforts` (capability `mc-efforts`; an older authority keeps the Now
  screen). One card per **effort** - a lead session and every session it started, on any machine - in
  the server's order: needs you (oldest ask first), stuck, moving, waiting. A card says its state, its
  machines, what it is doing now, the supervisor's verdict on its wait (`legit: ...`, `suspect: ...`, or
  `unknown`, which the supervisor decides and Mission Control only shows; a suspect wait makes the effort
  *stuck*), a strip of its work items (an Azure DevOps item shows its station) and, when a card waits for
  you, Answer right there; tap it for its page (items, the session tree, what waits on you: the cards to answer and its to-dos, with Done). One chip per
  machine in the header says how full it is (`Home 4/10`). **My to-do** stays above. Below, folded, **Not
  running (N)** lists the work nobody runs grouped by line (waits for test, not started, stranded,
  finished), each with Start work; tap a line for its page. A machine that did not answer is said, and an
  effort whose lead may live there is marked, never called gone. A wait on you that no effort carries
  (the dispatcher's own, a closed tree) is shown above the efforts, never dropped. Server: `lib/mc-efforts.js`.
- **An effort's problem comes with its remedies (#588):** a lead-is-gone (R2) verdict now names its session and the
  actions that fix it (`actions: [{verb, label, consequence}]`; the server decides which apply, the app only renders
  them). An orphan that waits on its own children or works is no longer *stuck* ("lead closed; runs on its own");
  one that waits on its gone lead is, with **Take over as lead** (it becomes the top of its effort) and **Hand to a
  lead** (pick a running session; it becomes its child), both through the #558 routes. An effort's page now reads:
  the problem strip (tap the line for the **why** sheet: rule, since when, the session and its wait, each remedy's
  consequence) -> what waits on you -> **Live sessions** -> items -> **Closed (N)** folded; when the lead has closed
  the header says how long ago and on which machine. Item chips open the item's page, `+N` the whole items list, and a
  stuck card on the Running list or the home shows its top remedy as one button.
- **The session list as the home (#603, server side; built beside the current home):** `GET /api/mc/sessions` serves
  one row per session you started (a mission when it opened others), its live children and grandchildren inside, what
  it is doing, who in it waits for you, and its open work items counted by stage with the finished ones as one number.
  Above the rows, everything that waits for you, each with the chain it came down (`mission > child > grandchild`) and
  the work item it is about (and the parent it sits under). `POST /api/mc/sessions/:id/attach {ref}` attaches a tracker
  item to a mission (`{ref: null}` detaches); without one, the item the lead reported is offered.
  **Companion (Now's In progress grouped by Missions, offered when the server advertises `mc-sessions`, #513):** one row per mission
  with its counts (the cards are Now's own, above). A row opens its page: that mission's waiting cards with their chain, the item and
  "1 of N items under ...", the question and its options (answered through the same Undo path as Now; cards that may already be
  answered come last and muted), sessions by generation, a box to write to the main session. A row's menu moves a session into a mission or back to "Its own"
  (`PATCH /api/sessions/:id/parent`) and attaches a tracker item. New session takes a description ("What should it do?"), starts
  `claude --dangerously-skip-permissions` with it as ONE bash-quoted argument, and "Part of <mission>" sends `parentId`. A description that does not fit the
  server's 500-character `autoCommand` whole (never cut) starts Claude alone and goes as `firstPrompt` (#659): the server holds it
  and types it in once Claude is ready (composer drawn and settled, never onto an unsent draft), answering `firstPrompt: "queued"`;
  a server that does not answer that gets it pasted into the session's compose bar instead (#650).
- **The work board (#567, read-only):** a **Board** tab beside Now - five columns: **Candidates** (the next ~10 per source: this
  server's GitHub repo, each configured project's repos and Azure DevOps project, and the bug hunter's own queue, read from its run
  folder, or "not wired yet" with why), **In progress**, **PR / in review**, **Committed / merged**, **Ready for test**. A card shows its
  source, project, title, how long it has been in its column and a wait badge - on you, valid wait, suspect or none - which is the
  supervisor's verdict as an effort's card shows it, never worked out again. Tap a card for its live session, or its page; a candidate
  opens its tracker link. Candidates come from a cheap tracker query (no model), cached `mc.board.refreshMin` minutes (default 10)
  and re-read on demand; an item with a card or a live session is never also a candidate. Read-only: no Queued column and no Start
  yet. Server: `GET /api/mc/board` (capability `mc-board`; an older server says it has no board yet), `lib/mc-board.js`,
  `lib/mc-candidates.js`.
- Shapes and rules: [docs/mission-control.md](docs/mission-control.md).

- **Fleet usage ledger (#529):** what every Claude session on every machine cost - tokens and weighted units
  per day, model and subagent, the cost of wake-ups after an idle hour (#680: by what prompted each, whether the woken turn changed anything, and the idle time before it), cache reads and writes by context
  size, cold starts and which tools filled the context (#630), the effort level each call ran at (#998, `usage-report.js --effort`), active versus waiting-on-you time, who
  started it (a person, a hand-off, a script such as `claude -p`, a Remote Control session such as the Claude Duet bridge - #671, its own report figure, `usage-report.js --remote`; a cloud session on the list - #997, `--cloud`) and what it was for, per project (work or private; #679: a session that started in the folder holding the repositories takes the repository its tool calls named most, and the projects of one Azure DevOps organisation are grouped under it), plus the bug hunter per work item and a
  "quality by context" section (does a smaller context give better results?), and a "Machines" section (#596:
  each machine's last record and its usage alert monitor's state and version). Each machine appends to its own
  file and copies the others' through the cluster, so any machine answers; nothing is ever sent to a model and
  no prompt text is stored. `node scripts/usage-report.js --days 7`, `GET /api/usage/report`, and
  [docs/USAGE-LEDGER.md](docs/USAGE-LEDGER.md).
- **What a landed fix took, by model (#632):** the report and the weekly page count cost per landed work item by
  the model that wrote it - thrown-away attempts and follow-up fixes included, with published list price beside
  the units - and print "too few" instead of a conclusion until there is enough data. Record a take-over or a
  "caused by" link with `node scripts/fix-log.js`.
- **Operations recorders (#612):** each machine also keeps what the weekly retrospective needs and nothing
  recorded before: every test run (duration, failing and slowest specs), lease waits and holds (on the lease
  authority), input the server could not deliver or confirm, a start line per server start and an hourly
  health sample (version, restarts, error lines, free memory and disk), and review findings per change
  (`node scripts/review-log.js`). Counts, names and times only: [docs/WEEKLY-RETRO.md](docs/WEEKLY-RETRO.md).
- **How I work (#611):** the same report ends with a week-by-week picture of the owner - prompts typed against
  automated ones, how long sessions waited and how fast they were answered, which device was used, card answers,
  wake-ups, hand-offs against compactions, Opus share - and what each work item took (time to done, sessions, units,
  how often you were asked). It also shows which companion screens are used and which surface answers a wait
  (#608). The server's own logs are rolled up into counts that replicate with the ledger.
- **Weekly retrospective (#612):** every Monday the server reviews the week before - cost, quality, speed, your
  time and reliability against the four weeks before it - with up to three proposed changes, a check of whether
  last week's moved their numbers, and a preview of the week ahead (weekly limit, sessions waiting for you, open
  and stuck work). Read it at `/usage/retro`; the phone gets a notification. Scripts compute every number; a
  Sonnet call writes only the judgement. Off until `config.json` has `retro.enabled`:
  [docs/WEEKLY-RETRO.md](docs/WEEKLY-RETRO.md). Stuck work items are named, with their title and state read from
  their tracker (#629). With `retro.artifact.slug` set, a short visual version with charts is also published to
  your private claude.ai artifact after each build; `node scripts/retro-artifact.js --publish` refreshes it on demand.
  Name the account that owns the page in `retro.artifact.account`: a machine signed in to another one hands the
  page to a cluster machine that is signed in to it, and never switches a login (#996).
  The page opens with "Where the week went" (#675): out of every 100 units, how much went to the sessions you
  drive, child and scripted sessions, the bug hunter, reviews and watchers, and to which projects (an Azure DevOps organisation's projects are named as one, with the biggest parts - #679), how much ran in
  sessions past 200k and 300k, what the week produced and the biggest avoidable costs, in plain sentences; the owner's
  page carries the same section. A total or count is compared with the earlier weeks at this week's level of work
  (per message sent), so a short week no longer reads as a good one.
  Each figure says how many cases it rests on, is compared only with weeks that recorded the same things, and
  gets no verdict on a handful of cases (#634).
  It also says how many work items had a pull request ready, how many were merged and how many waited when the week
  ended, with the units spent per ready item (GitHub and Azure DevOps; Azure DevOps needs `ADO_PAT`); an estimate of
  the share spent by sessions that manage other sessions; how many stuck sessions nobody saw; and the points of its
  week each Claude account spent, from an hourly record the same machine keeps in `logs/account-week.jsonl` (#1021).
- **Change log (#638):** record a change meant to move a figure (`node scripts/change-log.js add`, then `live`), and
  the retrospective shows that figure before and in each whole week since, what is due for review, and no trend
  across a figure whose definition changed.

**Companion app** — a native Android, Windows and macOS client with the chat lens and push that
works while the app is closed.

Full list: **[docs/FEATURES.md](docs/FEATURES.md)**.

## Documentation

| | |
|---|---|
| **[docs/INSTALL.md](docs/INSTALL.md)** | Install, auto-start, remote access, updating |
| **[docs/CONFIGURATION.md](docs/CONFIGURATION.md)** | Every setting and environment variable |
| **[docs/AI-AGENTS.md](docs/AI-AGENTS.md)** | Claude vs Codex support, hooks setup |
| **[docs/FEATURES.md](docs/FEATURES.md)** | The complete feature reference |
| **[docs/CLUSTER.md](docs/CLUSTER.md)** | Multi-server setup and direct terminal mode |
| **[docs/COMPANION.md](docs/COMPANION.md)** | The Android, Windows and macOS companion app |
| **[docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md)** | Known symptoms and dev tooling |
| **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)** | How the three-process design works |
| **[docs/WEEKLY-RETRO.md](docs/WEEKLY-RETRO.md)** | The weekly retrospective: the operations recorders (test runs, leases, delivery, health, reviews) and the report |
| **[docs/USAGE-LEDGER.md](docs/USAGE-LEDGER.md)** | The fleet usage ledger: what is recorded, replication, work versus private, the report, quality by context, size |
| **[docs/DUET-BRIDGE-MOVE.md](docs/DUET-BRIDGE-MOVE.md)** | Moving the Duet bridge to another machine, preparing a new host, recovery, `ado.mode` |
| **[docs/MCP.md](docs/MCP.md)** | The MCP server: Claude Code sessions list, read and wait on every machine's sessions, at almost no token cost |
| **[docs/mission-control.md](docs/mission-control.md)** | Mission Control's wire contract: work-item details, projects and areas, stage, subjects and runs, Answer now and My to-do, Ask, Start work, questions with context, lines of work |
| **[AGENTS.md](AGENTS.md)** | Point an AI agent at this repo and it can install and operate it |
| **[CONTRIBUTING.md](CONTRIBUTING.md)** | Dev setup and the PR gate |
| **[SECURITY.md](SECURITY.md)** | Threat model and vulnerability reporting |

## How it works

Three supervised Node processes. `monitor.js` supervises the other two and restarts them on
crash. **`pty-worker.js` owns every PTY** — which is why killing the web layer costs you
nothing. `server.js` is stateless with respect to sessions and talks to the worker over an
authenticated local pipe.

```
Phone / Tablet ──┐
                 ├──> VPN ──> server.js ──(IPC)──> pty-worker.js ──> shell ──> agent
PC Browser ──────┘                │
                                  └──> other servers (cluster proxy)
```

That split is the reason a `server.js` restart keeps your sessions running — see
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Platform

**Windows-first by design**, where browser-based terminals are scarce. On Linux or macOS
you probably want [ttyd](https://github.com/tsl0922/ttyd),
[gotty](https://github.com/sorenisanerd/gotty) or
[code-server](https://github.com/coder/code-server) instead.

Requires [Node.js](https://nodejs.org) 18+ and [Git for Windows](https://git-scm.com/download/win).

## License

MIT — see [LICENSE](LICENSE).
