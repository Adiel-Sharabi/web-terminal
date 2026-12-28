# Fleet usage ledger (#529)

A record of what every Claude session on every cluster machine cost, who started it, what it was for and
how it went, so "where does the week go?" and "does a smaller context give better results?" are answered from
data. **Scripts only: nothing here ever calls a model.** Source: `lib/usage-*.js`; the routes are
`/api/usage/*`; the reports are `scripts/usage-report.js` and `GET /api/usage/report`.

## What is recorded

One **session record** per Claude conversation (a main transcript plus its subagents), from the transcripts
under the Claude home, read by a worker thread so the server never waits on it:

| Field | Meaning |
|---|---|
| `tok`, `units`, `byDay` | Tokens by kind and **weighted units** `in + cacheWrite*1.25 (2 for 1-hour) + cacheRead*0.1 + out*5` (`lib/usage-weights.js`, the same weights as the account's usage meter), per local day |
| `cls: external`, `usd` | A chat in the cloud that reports its own use (`POST /api/usage/external`, the `wt_usage` tool; `lib/usage-tokens.js`): its key is source + id and its record holds the totals so far, so a repeat replaces. What was added since the last report counts on the day it was reported (all of it, when another server takes the report before it has copied the last one); it holds one model, the last one reported; at most 60 changing reports an hour; its cache writes count as 1-hour ones. `usd` is the cost it gave, used only for a model the price table lacks |
| `cls: cloud`, `cloud` | (#997) A Claude Code cloud session, counted from what each read of it showed: see "Cloud sessions" below. `cloud.partial` says some of its calls were never seen, `cloud.agents` how many subagents it started (their usage is not in it) |
| `efforts` | (#998) Calls and units per model and **effort level**, `main` the part that was the session's own and not a subagent's: see "Effort level" below |
| `models`, `sub` | Calls and units per model; subagents' count, units and units by agent type |
| `time` | Active time (gaps up to `activeGapMin`), time waiting on a person (a longer gap ending in a human prompt after the agent finished), idle time, and each individual wait (minutes, capped at 200) |
| `wakes` | A **wake-up** is the first main-agent call after more than an hour idle; its cost is the cache re-write it caused. `auto` counts those an automation caused; `by` (#680) breaks them down by cause, whether the woken turn changed anything and the idle time before it: see "Wake-ups by cause" below |
| `prompts`, `compactions`, `peakCtx` | Human and automatic prompts, compactions, the largest context the session reached |
| `ctxBands` | Calls, cache reads and cache writes by the context each call sent (`under100k`, `to200k`, `over200k`), main and subagent calls alike (#630) |
| `cold` | Cold starts: the first call of the session and of each subagent, and the cache-write units they paid (#630) |
| `toolOut` | Characters of text each tool's results put into the main context: the 12 biggest tools and `other`. Sizes only, never the text; images are not counted (#630) |
| `cls`, `project`, `branch` | What the session was (below), the repository it worked in, its branch |
| `wtId`, `name`, `parentWt`, `spawnedBy`, `replaces` | The web-terminal session that ran it and who started it (see "Who started it") |
| `quality` | Counts only: tool calls, tool errors, tools the person refused, the same tool failing twice in a row, human corrections, compactions in the middle of a task |
| `bh` | For the bug hunter: the work item and role (`worker` / `orchestrator`) |
| `made` | (#632) Commits the session made (a `git commit` command that did not fail; one made inside a script is not seen) and the ids of the pull requests it opened; absent when none |
| `mainModels`, `models.*.tok`, `models.*.long` | (#632) Units per model of the main transcript alone (only when it had subagents); each model's own tokens (only when there are two or more); the part in requests over a model's long-context price |

Other record types: `bh-item` (one per bug-hunter work item: outcome, band, attempts, gate and review
verdict counts, measured complexity, the worker sessions), `inventory` (the project names found on a machine)
and `settings` (the context/effort regime in force: auto-compact window, the general effort level and those set per model, default model, hand-off
thresholds), `classify` (a work/private override), `monitor` (below), and `week` / `work-item` (the server's own
logs rolled up, see "How I work").

### The alert monitor's state (`monitor`, #596)

claude-memory's `usage-monitor.js` (a 30-minute scheduled task) only **alerts**: it keeps its own reading history in
`~/.claude/usage-ledger.jsonl`, one line per reading, each stamped with `at` and `v` (its version, currently 2; a
copy older than that writes no `v`). It no longer writes a roll-up or copies peers' files: **this ledger is the one
source** for what the fleet used. The collector reads only the **tail** (the last 4 KB) of that file at each pass
and writes one `monitor` record per machine (key `<origin>|monitor`) **only when it changed**:

| Field | Meaning |
|---|---|
| `state` | `running`: the last reading is under 2 hours old. `stopped`: older, or the file holds no whole reading. `none`: there is no file |
| `version` | The `v` of the last reading; `null` when it has none |

A file that cannot be read (locked, no access) records nothing and is logged: it is never reported as `none`. The
record is only as fresh as the last collect: a machine that is switched off cannot report that its monitor stopped;
its "last record" age in the report is what shows that.

**Never stored:** a prompt, a reply, a tool input or output, a hook's text, a folder path (a session record keeps
the repository's name, not where it lives), or a reviewer's free-text verdict. A correction is detected on the
first 120 characters of a human prompt by a local pattern and only **counted**. **What is stored as text:** the
web-terminal session's name as the sessions list shows it, or a cloud session's title as the cloud list shows it (which can be the first
line of its first prompt) (agent-started sessions are named after their task, so
it can carry a short gloss of a work item's title), the repository name and branch, and a bug-hunter item's
**escalation reason** (why the run stopped on it), cut to 120 characters and kept only for escalated items. The
ledger lives in `logs/` (git-ignored) and travels only between the cluster's own machines.

## Classes

`bh-worker` / `bh-orchestrator` (the bug hunter, found by the web-terminal session name and the run's event
log), `remote` (a Remote Control session, below), `pr-review`, `pipeline-check`, `wt-automation`, `slash` (first-prompt classes), `headless` (a script ran
it, see below), `handoff` (a session that `replaces` another), `child` (a session with a parent), `interactive`
(the rest). The *routine* classes (`pr-review`, `pipeline-check`, `wt-automation`, `headless`, `child`,
`handoff`) are summed in the report as routine work.

**Precedence** (first match wins): bug-hunter worker (by name) → bug-hunter orchestrator → `remote` → the first
prompt's class → `headless` → `handoff` → `child` → `interactive`. A headless bug-hunter worker therefore stays a
`bh-worker`, and a headless `pr-review` stays a `pr-review`; `headless` is what is left of the scripts.

**Headless and the entrypoint.** Every transcript line carries an `entrypoint`: `cli` (the terminal UI),
`claude-desktop`, `sdk-cli` (a headless `claude -p`), `sdk-ts` / `sdk-py` (the Agent SDK). The session summary
keeps the first one it sees (`facts.entrypoint`, a short lower-case word; it is never written into a record,
only the class is) and a session whose entrypoint starts with `sdk-` is `headless`. It ranks above `handoff`
and `child` because a nested `claude -p` inherits its parent's web-terminal hook variables: measured on Home
(2026-11-30), two `sdk-cli` sessions carried the parent's `replaces` link and would have read as hand-offs.
Before this class a script that no first prompt named (a model replay, a `claude -p` one-shot) fell through to
`interactive` and overstated what people typed. The entrypoint does not change within a session (519 Home
sessions since 2026-11-24, none mixed); the first one seen is kept, so a `claude -p` session later resumed in a
terminal stays `headless`. Any `sdk-` entrypoint counts, so an interactive editor built on the Agent SDK would
read as headless: none appears in the data today.

**Remote Control (`remote`).** A session someone drives from claude.ai, the phone app or Claude Duet through
`claude --remote-control`: Claude writes a `bridge-session` line (ids only) into its transcript at each connect, and
no other session has one (measured on Home, claude 2.1.346: the line is in the 5 Duet-bridge transcripts and in none of
the rest). Who drives it decides the class, so it ranks above the first prompt; it is not routine work. Sessions
recorded before this class keep `interactive` until their transcript grows (they are not re-read for it). The report
gives it its own figure, `Remote Control (Duet bridge)`: units, questions (the prompts that came in), units per
question, sessions, peak context, units by day and model, and the tools whose results filled its context most.
**It is only the machine side of a Duet question:** Duet's own model turns run in Anthropic's cloud and are in no
transcript on any machine, so no ledger counts them; they show only on the account's usage meter.

**A session recorded with no project is re-read once (#679).** The state entry carries `pv` (`PROJECT_REV`). A session whose
stored record says `(none)` and whose entry has no `pv` is read again though its transcript did not change
(`needsProjectRead`; the service leaves it out of `known`, the same pattern as the entrypoint re-class below), and
every read stamps `pv`. A session recorded with a project is never re-read for this, so one that started inside a
repository keeps its project. The re-read works from the machine's own transcripts: a machine whose transcripts are
gone keeps the old record. The inventory is asked for once more when `state.fv` is not `FAMILY_REV` (the families
below), so a machine writes its families the first time it runs this version.

**Past sessions are re-classed once.** The collector's state remembers per session `{sig, at, hash, cls, ev}`.
A session recorded under `interactive`, `handoff` or `child` with no `ev` (or an older `ENTRYPOINT_REV`) is
read again once though its transcript did not change (`needsEntrypointRead`, the same pattern as the
bug-hunter name re-class); a changed class changes the record's fingerprint, so a new record is written, and
the newest record of a session wins in the report. Every read then stamps `ev`, so nothing is re-read for it
again. Each machine re-classes its own history when it runs this version. A session recorded under any other
class is never re-read for this, because the entrypoint cannot change it.

### Cloud sessions (`cloud`, #997)

A cloud session (#975) runs on Anthropic's machine and leaves no transcript here. Each read of it (`lib/cloud-cli.js`) brings its transcript
for a moment; `lib/cloud-usage.js` counts it with the same accumulator as every other session (`lib/usage-session.js`), without the lines the
teleport adds, before it is deleted. **No read is made for this**: the list already reads a session until it is finished. The record's session
id is `cloud:<cloud session id>`, its project the repository's name, and each message counts on the day it was written.

- **Never twice.** A call is known by its message and request id, so a second read adds only what is new. Two servers that read the same
  session each write a record, and the report counts the one with more in it. A copy of the messages from a peer (#988) brings no usage.
- **Never less.** After the cloud session compacts, a read holds only the last call before that and what follows. So the calls of every read
  are kept on the server that read them (`logs/usage/cloud/<id>.json`: ids, times, models, token counts, the repository and the title), and a
  total never goes down. A call seen again keeps its fuller usage: a session resumed after a compaction can carry one again with zeros.
- **What stays missing:** a session started on claude.ai or in the app that is not on the cloud list; every subagent a cloud session ran (a read
  does not bring them; `cloud.agents` counts how many it started); and the calls made before a compaction when no read came before it, or
  between two compactions no read saw. Such a record is marked (`cloud.partial`) and the report says how many there are.
- **A read's own transcript is no session.** The collector passes over the project folders of the cloud clones. Before that, a few reads were
  counted as `headless` sessions; a record of the same project that starts at the very millisecond a read does, and whose units
  are exactly the cloud session's own in that time, is written over with a `cloud-copy` record that counts nothing.
- **Counted twice, still:** a cloud session someone continues on a machine (`claude --teleport` by hand) copies the conversation into that
  machine's own session, which counts the copied calls again.
- An older server in the cluster keeps these records but, of two for one session, reports the newest and not the fuller one.

Measured 2026-12-28 on 9 real sessions: every message has its usage and effort level, two reads of one session gave the same totals, no
subagent line in any of them, and three had compacted before the first read.

### Effort level (`efforts`, #998)

Claude writes `effort` on every assistant line, and **that is the only source** (`lib/usage-effort.js`). Measured on one machine over 6 days
(58,806 calls, a bit over half of them by subagents): every call has it, a subagent's equals the level in its own `.meta.json` wherever that names one,
and after `/effort` in the middle of a session the next call carries the new level. The settings are not what ran: the general `effortLevel` is
overridden per model (`modelSettings`), and sessions ran at levels neither of them names. The status line shows only the main session, now.

A call that names no level is `unknown`, and so is a whole record from before this: neither is guessed. A session recorded before it is read
once more while its transcript is still there (`EFFORT_REV`, the state entry's `xv`). A session's own level is the one that 80% of its own
units ran at, else `mixed`.

The report gives units, share, calls and sessions by level and by model and level; the bug hunter's first-pass yield by the level its workers
ran at; and what a landed fix took by the level of the sessions that wrote it, under the same limits as the table by model (n, "too few"). A
level is not compared at equal work or on the same model: a difference is a lead, not proof.

## Who started it

The transcripts know nothing of web-terminal. The server therefore remembers each (web-terminal session,
Claude session) pair when the hook first names the Claude session (`logs/agent-sessions.jsonl`, written once
per pair with the name, parent, `spawnedBy` and `replaces` of the session). The collector joins on it. A
session that ran before this was deployed has no pair and is classed from its first prompt alone.

## Replication: every machine holds every machine's ledger

Each machine appends only to its **own** file, `logs/usage/<origin>.jsonl`: records with a `seq` that grows by
exactly 1, so a copy is always a **prefix** of the original and can never fork. A record's `key` names the
fact it states; the newest record per key is the current one (a session is re-recorded as it grows).

Every `syncMin` minutes a machine asks each cluster peer `GET /api/usage/heads` (`{origin: head seq}`) and
pages `GET /api/usage/feed?origin=X&after=N&limit=500` for whatever it is behind on, for **every** origin the
peer holds, so a machine that was down catches up on a third one through any peer, and a machine whose disk
was wiped gets its own history back from the others before it collects again. A peer that answers 404 (an
older server), fails, or sends a record out of order is skipped for that round. A bad line in a file is
copied aside (`<file>.corrupt-<time>`) and the file is cut to the last good record; the missing records are
pulled again. All routes are behind the normal auth; the cluster tokens already in use are what peers send.

**A machine never writes while it is behind on its own history.** Writing a record with a seq a peer already
holds for this machine's origin would fork it. So the collector and a classify wait (`recovering`, HTTP 503 for the
route) in two cases:

- **Behind.** A peer has reported a head of this machine's own origin above the local one. This is a high-water
  mark: it holds until a pull has caught the file up, and a later round in which that peer is unreachable does not
  clear it.
- **An empty or cut file.** A fresh file, or one that was cut at load, waits until **every** configured peer has
  answered once since the server started (HTTP 200, or 404 from an older server, which holds nothing of ours). One
  peer answering is not enough, because another one may hold the history. A machine with no peers writes at once.

An intact file keeps writing while the peers are unreachable. A retired peer that will never answer again would keep
a fresh machine waiting for good: list its server name (case-insensitive) in `usageLedger.ignorePeers`. Residual
risk: a file restored from an old backup looks intact, so if it writes before any peer has answered it can reuse
seqs a peer already holds; a fork is not repaired automatically (that machine's own file is then the one to delete
and pull again).

Origin names are the machine's server name made file-safe, compared case-insensitively (Windows file names are):
renaming a server keeps writing to the existing file, and the report counts a Claude session once, by its newest
record, even if an older record of it exists under the previous name.

## Work or private

Decided when a report is **read**, never stored in a record, so a correction applies to the whole history.
`classify` overrides win (the newest per project; `auto` withdraws one); otherwise a project is **work** when
the machine named by `usageLedger.workSource` has it in its inventory (the git repositories under its project
roots). With no `workSource`, nothing is work until it is classified. `node scripts/usage-classify.js <project>
work|private|auto` writes an override.

The project of a session is read from its folder's `.git` (a worktree's `.git` file, its common dir, the
`origin` URL's last segment, lower case) **without starting git**; no origin means the folder's name, no
repository `(none)`.

**A session that started outside a repository (#679).** The large sessions start in the folder that HOLDS the
repositories, which is no repository, so the first folder alone gave them `(none)` (counted private: a third of one
week's units). Rule 1: a session whose first folder is inside a repository keeps that project, whatever its calls
name. Otherwise its project is the repository its tool calls named most. Per tool call (main transcript and subagents;
a `tool_use` id counts once) the candidate paths are the `cwd` of its line, the path inputs of the file tools
(`file_path`, `notebook_path`, `path`, `filePath`; a relative one against that folder) and the absolute paths in a
Bash/PowerShell `command` (`C:\x`, `C:/x`, Git Bash `/c/x`); a path counts when walking up from it (a file, a missing
path and a plain folder all walk up) reaches a repository, once per repository per call. The most named wins; no
repository named, or a tie, stays `(none)`. A network path (`\\host\share`, `//host/share`) is never a candidate: the walk-up reads
`.git` files with blocking calls, and a dead host would stall the collector's worker for about 20 s while a live one is sent
the user's credentials; a path over 1024 characters and an MCP tool's `path` (the remote's, not a folder here) are not
candidates either. `lib/usage-project.js` owns it (`repoOf`, the one walk-up `projectKey`
shares; `namedProject`); the accumulator only tallies the paths as text (no file system) and a path never reaches a
record, only the key.

**Families (#679).** A project's family is the **Azure DevOps organisation** of its `origin` (both https forms and
both ssh forms give the same one: `am8_core` and `am8_testhub` are `amadeus8`). A GitHub repository, a repository
with no origin and `(none)` are each their own family: grouping by a GitHub owner would lump unrelated personal
repositories under a person's name. The family is a fact about the project, not the session, so it is not on a session
record: each machine's `inventory` record carries `families: {project: organisation}` (only when it has any; a
machine with no organisation repository writes nothing new), and the report reads them from every machine's
inventory, the work-source machine's first. An inventory from an older server names none: every project is then its
own family and the report reads as before. Work or private still follows the project.

## Reports

```
node scripts/usage-report.js [--days 7] [--work | --private] [--machine <name>] [--json]
                             [--server <url|name>] [--remote | --cloud | --effort]
```

Reads this machine's copy of the ledger directly (read-only, so it works with the server stopped);
`--server` asks a peer's `GET /api/usage/report` instead. It shows, for the window: units by machine, scope,
class, project (top 10) and model, with each project's family and the top 10 **families** (the projects of a family
indented under its total in the text, `byFamily` in the JSON; a family of one prints as a project does); the cost of **wake-ups** and how many of them there were; routine work;
compactions; where the time goes (active / waiting on you / idle, median and 90th percentile of the waits);
the most expensive sessions; the **bug hunter** (per item: outcome, attempts, gate failures, worker units,
the orchestrator's overhead); **quality by context**; and **what a landed fix took, by model** (below).
`--remote` prints only the Remote Control lines (the Duet bridge), with `--json` only that object.
`--cloud` prints only the cloud sessions and `--effort` only the effort levels, in the same way. In the whole report's JSON they are `cloud`
(`unitsM`, `sessions`, `incomplete`, `subagentCalls`, `byDay`, `models`, `projects`) and `effort` (`levels`, `rows`, `bugHunter`), with
`landed.efforts` beside `landed.models`.

### Wake-ups by cause (#680)

A cache that has sat unused for an hour has expired, so the first call after a pause re-writes the whole context. The owner
asked which automation causes these, whether they are worth it, and whether the timing needs adjusting. `lib/usage-wake.js`
owns the definitions (pure; the accumulator in `lib/usage-session.js` calls it); a session's record gains
`wakes.by[cause] = { n, units, nothing, tools, idle: [b1, b2, b3, b4] }` - counts only, never a prompt, a command or a path.

**Cause** = what prompted the call after the pause, read from the user line before it: `human` (a prompt you typed, a typed slash command included),
or an automation: `check-in`, `supervisor`, `hand-off`, `restart` (the restart hold) and `usage-freeze` by the tag their prompt opens with
(the constants are `lib/user-turn.js`'s - no second copy of a tag), `task-notification` (a finished background task),
`message` (a message from another session, `classifyUserTurn`'s teammate kind; Claude writes it as a meta line, which is read for this and nothing else),
`scheduled` (a scheduled wake-up: the line's own `turnOrigin: 'scheduled'`, `wakeupSource` or `scheduledTaskId`, since its text is the loop's prompt and tells nothing) and
`other` (another automation: a review or pipeline-check script, a mission-control line). A match is always on the **opening** of the turn, so a typed
prompt that merely quotes a tag is `human`: a typed prompt is never automatic. Known limits: a prompt another session types through the API with no tag
(a lead's "From your parent (...):") reads as `human`; a usage-freeze notice still counts as a human prompt in `prompts{}` (`promptClass` is untouched, it also feeds the session class).

**Worth it** = did the woken turn (from the wake call to the end of that turn) change anything beyond looking and reporting. It **changed nothing** when,
leaving out its reports back to web-terminal (`wt-report.js`, `wt-maintenance.js answer`), it made at most 3 main-thread tool calls and none was a
write-kind tool (`Edit`, `Write`, `NotebookEdit`, `Agent`, `TaskStop`, `ScheduleWakeup`, `Monitor`, `CronCreate`). It judges by the tool's name and a count, never by what a shell
command does, so a command that changes something counts as a look and a turn that read a lot to answer "still waiting" counts as work. Checked
against 47 automatic wake-ups on Home read by hand: right on 41 (87%); of 33 held out from choosing the threshold, 29 (88%). One reader, so a rule of thumb, not a measurement.

**Idle time** = the gap between the last model call and the wake call, in four bands: 1-1.5 h, 1.5-3 h, 3-8 h, over 8 h; the upper edge belongs to its own band
and a gap of exactly one hour is no wake-up.

**Totals do not move**: `wakes.n` and `wakes.units` are what they were (tested). `wakes.auto` **rises**: a finished background task, a usage-freeze notice, a message from
another session, hook feedback and a scheduled wake-up used to be counted as whatever typed prompt came before them (usually a human one), and now they are automatic; a typed slash command is now human. A record from before the map
(`wv` below 1; every session is re-read once) has no `by`: the report shows its automatic wake-ups as "cause not recorded" and the rest as `human`, and the rows add up.

The report carries it as `report.wake.byCause[]` (cause, label, plain name, `auto`, n, unitsM, sharePct, nothingN, nothingPct, toolsPerWake, idle bands), `automatic`
(recorded, changed nothing, not recorded, idle bands) and `idle[]`, with the definitions under `basis` (`wakeCause`, `wakeWorth`, `wakeIdle`); the text prints the same as a table.
No check-in, supervisor or hand-off setting follows from this: the first full week of data decides, and `docs/WEEKLY-RETRO.md` shows what the retrospective says of it.

### What a landed fix took, by model (#632)

Cost per token cannot say whether a cheaper model is cheaper: it may need a second attempt, more review rounds or
a follow-up fix. `lib/usage-landed.js` counts per landed work item instead.

| term | meaning |
|---|---|
| fix | A work item whose dashboard state reached committed, ready for test or done, or a bug-hunter item that ended fixed. Features count: the ledger does not know the type |
| its model | The model that made at least 80% of its commits; else `mixed`; no commit seen = `not attributed`. A lead's commits count only when nobody it ran made any; a bug-hunter item nobody else committed is its workers' |
| its cost | Every session that reported it, the lead included (a session that reported several is shared evenly). A lead is a bug-hunter orchestrator or a session that started another one; its part is also shown ("of which lead") |
| thrown away | An attempt another model took over: recorded with `fix-log.js takeover`, or a bug-hunter item whose later worker ran on another model without a hand-off |
| follow-up | Recorded with `fix-log.js caused-by`: its cost belongs to the fix that caused it, and it is not a fix of its own |
| all-in | (cost of the model's fixes + its thrown-away attempts + the follow-ups of its fixes) / fixes |

An item is one however it was written: `owner/repo#N` and the bare `#N` of a session in that repo are the same.
A recorded take-over that matches no counted item or no session in the ledger is counted and said, not dropped.

It never gives a verdict. Only fixes landed since 2026-12-08 are counted (nothing recorded take-overs before),
and until 21 days of recording, or for a model with under 5 fixes, every figure is printed with its n and
"too few". It also lists sessions by role (author, reviewer, orchestrator, worker, other) and model.

**Record the two things only you know**, from any repo (`#N` = the current GitHub repo's issue, else
`owner/repo#N` or `ado:N`):

```
node scripts/fix-log.js takeover  --ref '#12' --session <id of the attempt thrown away | me> [--from sonnet-5-5] [--to opus-5-5]
node scripts/fix-log.js caused-by --ref '#15' --by '#12'
```

**List price.** `lib/model-prices.js` holds the published list prices with the page and the date they were read,
and the report shows them as a second column beside the units, which are unchanged. It is not what a subscription
pays. A price is computed from tokens, not units: a cache read costs 0.05x of input on Opus 5.5 and Sonnet 5.5
where a unit assumes 0.1x. A model that is not listed has no price.

### How I work (#611)

The report ends with two sections about the **owner**, not the projects.

**Weekly rows.** Every Monday-UTC week the window touches, each summed in full (so a week reads the same whichever
day the report is run; `*` marks the week that is not over). They cover **all projects**: `--work` / `--private`
do not cut them, because the server logs carry no project. `--machine` does.

| Column | Meaning |
|---|---|
| prompts / auto | Prompts typed by a person, and typed by automation |
| cards / asked | Answers given from a question card (`Answer to "..." [ask:id]:`), and `AskUserQuestion` calls |
| sessions, wait/sess h, median min | Sessions with a typed prompt, the hours each waited for you, and the middle wait |
| units M, opus %, corr | Units spent; Opus's share of the Opus + Sonnet + Haiku units; corrections |
| phone / tablet / desktop | Prompts sent, and hours a terminal was watched, per device kind |
| wakes, auto, wake M | Wake-ups, those caused by automation (a finished background task and a usage-freeze notice count since #680), and what they cost |
| hand-offs, failed, compactions | Automatic hand-offs against compactions |
| check-ins, skipped, answered, sup. sent, refused | Check-ins typed, skipped by the pre-check, answered; supervisor prompts delivered and refused |

**Companion use (#608)**, shown once any machine has recorded some: the screens (visits and hours on view per device
kind) and the answers by surface (`route@screen`: how many per device kind, the `you` waits it ended and the middle
minutes they had stood), both over all the weeks shown; then per week the `you` waits started, answered and ended
with no answer seen, and the pushes sent and opened. `-` as a screen is a reply the app did not name one for (the
web page, an older app). A median is taken after every machine's minutes are put together.

The definitions are those of the 2026-12-07 usage review: units by the session's days, every other session figure in
the week the session **started** (so the latest weeks still move while their sessions live), a median is the middle
value (the upper of two), viewer time is that of sockets in the foreground when they closed. `--json` also carries
the units per typed prompt, the median peak context, the routine units, sessions opened, items reported and the
statusline's dollar total. That total is the review's: each Claude session's LAST reading, in the week of that
reading. A resumed session restarts its counter, so it is a floor, not a bill.

**Work items.** Each item the window touched: when it was first reported, hours to the first `done`, the
web-terminal sessions that reported it, their units, how often you were asked, and how often they stopped until you
typed. Joined by web-terminal session id; **a session that reported several items is shared evenly** between them.
An item none of whose sessions the ledger can tie to a transcript shows unknown units, never zero. Under
`--work` / `--private` such an item cannot be classed: it is left out, and counted in a line.

**Where it comes from.** Two record types, written by the collector from the server's own logs
(`lib/usage-week.js`) and replicated like the rest:

- `week` (key `<origin>|week|<monday>`): prompts and viewer milliseconds per source address with each address's
  device kind, check-ins, automatic hand-offs, supervisor prompts, sessions opened, items reported, statusline cost,
  and the companion's screens, answers, waits and pushes (a name past the 60th of a kind counts as `(other)`).
  Logs read: `device-ops`, `device-views`, `session-cost`, `sessions-journal`, `work-items`, `ui-events`, and the
  `check-in`, `handoff` and `supervisor` logs.
- `work-item` (key `<origin>|item|<key>`): the item's key, first report, first `done`, last day, web-terminal ids,
  and its state with `stateAt` (when it got it) and `reopened` (the last explicit reopen), folded by #633's rule.
  Only a reference (`#12`, `owner/repo#12`, `ado:12`) is recorded, never a free-text key.

The card answers, questions and check-in prompts are counted from the transcripts into the session record
(`weekly`); history is read once more for them. **Counts, times and ids only: no word of a prompt, title, note,
session name or reason.**

- A **device kind** is decided on the machine that wrote the week, from `tailscale status` (Android/iOS is a phone,
  else a desktop) and that machine's `deviceClasses` (name the tablet there). A configured class on **any** machine
  beats a guess on another. An address no machine could name is `other`.
- A log that **rotates** drops old lines: a recorded week keeps what it had rather than shrink to what is left, and
  so does a figure whose log is missing or unreadable. The open week is rewritten at most every 2 hours.
- A machine whose server is older writes no `week` records; the section names it (`NO log records from ...`).
- A card answered while the agent was mid-turn is stored by Claude as a queued command, not a user turn, and is not
  counted (3 of 24 on one machine when this was written), like the prompts count itself.
- **Another log** is added in `lib/usage-week.js` (its time field and its figures) plus its path in the `logs`
  server.js hands the service; `lib/usage-how.js` sums and prints it.

### Machines (#596)

The report has a Machines section (after the totals line): one row per machine (every origin the ledger holds a
record of) with the time of its **last record** and how long ago that was, and its alert monitor's state and
version, so a stale monitor copy is visible and a machine that has gone quiet shows an old "last record". An old
last record does not by itself say *stopped* (a machine that is idle writes nothing): read it with the monitor's
state. In `--json` and `GET /api/usage/report` it is
`machines: { monitorVersionMax, rows: [{ machine, lastAt, lastAgeMin, monitor }] }`, with `monitor` as
`{ state, version, note, asOf, asOfAgeMin }`, or `null` for a machine that has written no `monitor` record (a
server older than this report, or one with no readable Claude home; the text says `not reported`).

- **The monitor's state is as of `asOf`**, the time of its `monitor` record, which is written only when the state
  changes: a monitor that stopped after a machine's server went down still reads `running` until a later collect
  sees it. The text prints the age (`as of 3 h ago`) beside the state for that reason.
- `note` is `old copy - re-register from C:\dev\claude-memory` when the version is below the highest in the fleet
  (`monitorVersionMax`) or `null`, `no monitor` when the state is `none`, and `null` otherwise.
- The last record is the newest `at` of the origin's records (a record's own time, set when it was written).
  `--machine` limits the rows; the version is still judged against the whole fleet.
- A retired or renamed machine keeps its row (its file still exists); its last-record age shows it is gone.

### Quality by context

"Does a smaller context give better results?" The ledger records the **settings regime** a machine ran under
(`settings` records, joined to a session or item by time) and, per session, the quality counts above plus the
peak context. The report groups by context band (under 100k, 100-200k, 200-300k, over 300k):

- **Bug-hunter items**, compared **within a complexity band** (small / medium / large, from the measured fix:
  files, lines, layers, GUI, hardware, database; else the run's own band): first-pass yield, review reject
  rate, gate fail rate, escalation rate, attempts.
- **Other sessions**, which are **not** controlled for complexity: corrections per 10 prompts, tool errors per
  100 calls, the share that was handed off.
- Each cell shows **n**; a cell under 5 is marked *too few* and is not a finding.

This is observation, not proof: sessions that grow large are the harder ones. The clean answer is a deliberate
A/B (two regimes on comparable work, switched by time), which the `settings` records make joinable.

## Configuration

`usageLedger` in `config.json` (all optional; see [CONFIGURATION.md](CONFIGURATION.md)): `enabled`,
`collectMin`, `firstRunMin`, `syncMin`, `activeGapMin`, `budgetSec`, `workSource`, `projectRoots`,
`bhRunDirs`. The collector is incremental: a session is re-read only when its size or modified time changed,
a growing one at most every 2 hours, and a final version once it has been quiet an hour; a pass stops at its
time budget (newest sessions first) and the rest wait for the next. A record is written only when the
summary changed.

## Size

Measured on one machine's real transcripts (1,583 sessions, 69 days on disk): an average record is about
**1 KB**, 1.5 MB for the whole history. A session is re-recorded while it grows (at most every 2 hours, plus a
final one), so about two records per session: roughly **20 MB a year per machine**, and every machine keeps
every machine's file, so a five-machine fleet holds about 100 MB a year. Files are append-only and are not
compacted; a record is capped at 64 KB.

## Known limits

- The weights are copied from the account usage meter's rules; a follow-up should make that meter import
  `lib/usage-weights.js` so there is one copy.
- A replay of one machine's transcripts matches that machine's own daily roll-up to within 0.1M units on 36 of
  37 days; the other differs by 0.7% (see the PR).
- A session that ran before the agent-session map existed cannot be tied to its web-terminal session, so it
  is classed by its first prompt.
- A cluster-wide classification needs every machine on this version; an older peer is skipped, not broken. The
  same holds for the `monitor`, `week` and `work-item` records: an older server does not know its type, so it stops copying that
  machine's file at the first one (it is "skipped", and catches up once updated). **Until then it also copies none of
  that machine's later records, sessions included, so its report undercounts that machine, and it fetches the same page
  again every round: update the machines together.** A machine rolled back to an older server cuts its OWN file at the
  first such record (a `.corrupt-*` copy is kept) and gets the rest back from its peers once updated again.
- A Remote Control session is counted on the machine it runs on; the cloud side (Claude Duet's own model, claude.ai)
  is not in the ledger. A cloud session on the server's list is (#997, what it misses is under "Cloud sessions").
- A bug-hunter item run twice is two records (one per run); each carries only its own run's events.
- (#632) A record written before it, whose transcript is gone, has no commits and, with two models, no per-model
  tokens: its item reads as `not attributed` and its price is left out.
