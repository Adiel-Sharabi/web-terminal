# Mission Control wire contract (v1)

The SSOT for every Mission Control shape (epic #501). Every change to a shape is made HERE, in the
PR that changes the code. All routes sit behind the normal auth middleware (cookie or Bearer). All
are ADDITIVE: no existing route or field changes. Every response carries `generatedAt` (ms).
Unknown/missing data is `null`, never guessed. Sections below a milestone that has not landed yet
are the plan, not a description of the server.

Landed: Who answers, Work-item meta (#502), Projects and areas (#503), Stage (#505), Subjects
(#504), Answer now / My to-do (#506), Ask (#511), Start work (#512), Questions context (#510), Lines of work (#523), Asks (#526), card context sheet (#571). Advertised in `/api/version`
`capabilities`: `work-item-meta`, `mission-control` (#502/#503), `mc-subjects` (#504/#505: the
subjects routes, `stage` on report items, `counts.stages`), `mc-needs` (#506: `/api/mc/now`,
`/api/mc/todo[/:id]`, `/api/mc/later`), `mc-start` (#512: `POST /api/mc/start`,
`GET /api/mc/machines`) and `mc-lines` (#523: Lines of work below); Ask and the question routes have no
capability of their own (a server without them answers a bare 404).

## Who answers (one owner for cluster-wide state)
Mission Control is computed on ONE server per cluster: the same authority the supervisor uses
(`supervisorAuthority()` -> `leasesLib.resolveAuthority`); the rule is `lib/mc-authority.js`
`mcRefusal`. Mode `self` or no authority configured (single machine) -> this server answers from its
cluster view (the cached `GET /api/cluster/sessions` view, `cachedClusterSessions`, which already
merges every peer). Mode `remote` -> every `/api/mc/*` route answers
`409 {role:'peer', authority:{name, url}}`. Mode `invalid` (`leases.authority` names a server this
one does not know) -> `503 {error}` naming the bad value. The companion calls `/api/mc/*` on its
first server and, on that 409, on the server in its own list whose url matches `authority.url`
(else shows "Mission Control is served by <name> - add that server"). Persisted MC state lives on the
authority only (`lib/mc-state.js`: `mc-state.json`, override `WT_MC_STATE_FILE`, written 2 s after a
change by tmp+rename, a corrupt file renamed aside to `.corrupt-<ms>` and logged, as the brief store
does): each subject's stage history (#505; a subject unseen for 30 days is dropped, at most 2000
kept), the person's to-dos and "later"s (#506), and the Start work bindings under their own key
`bindings` (#512; kept until 8 days after a session it reaches was last listed, at most 2000).
`/api/work-items/:ref/meta` is answered by any server (per-server cache).

## Work-item meta (#502) - `lib/tracker-meta.js`
`GET /api/work-items/:ref/meta` (ref URL-encoded: `owner%2Frepo%23123`, `ado%3A12345`) -> `Meta + {generatedAt}`
`GET /api/work-items/meta?refs=<comma-separated, max 50>` -> `{items: {<key>: Meta}, generatedAt}`.
`refs` is one query value: encode each ref (`#` must be `%23`) and join with `,`.

A bare `#123` names no repo. Both routes take `?repo=owner/repo` to qualify it; without it the
single route answers `400` and the batch answers that item with `error` set (never read).
A string that is not a work-item ref, or a bad `repo`, is `400 {error}`; so are an empty `refs`
and more than 50.
```
Meta = { key, ref, tracker: 'github'|'ado', url,
  title, type,            // 'Bug'|'Task'|'Issue'|'Pull request'|... (GH: issue type, else Issue / Pull request)
  state, closed: bool,    // tracker's own state text (a merged GH PR: 'merged'); closed = Closed/Done/Removed/Resolved or GH closed
  severity, priority,     // NUMBERS, 1 = highest (priority 0 = P0). ADO: the leading digit of
                          // Microsoft.VSTS.Common.Severity ('2 - High' -> 2) and Priority. GH: from labels
                          // ('severity:2', 'sev1', 'severity/high' -> 2; 'P1', 'priority:2'). Else null.
  severityText,           // the tracker's own severity text ('2 - High', 'severity:2'), or null
  createdBy, createdAt,   // display name / login; ms
  assignee,
  area,                   // ADO System.AreaPath; GH: null
  labels: [string],       // GH labels; ADO System.Tags split on ';'
  prs: [{url, number, repo, state: 'open'|'merged'|'closed'|null, draft: bool}],  // at most 10
  parent: {key, ref}|null, // #523: ADO's System.LinkTypes.Hierarchy-Reverse link; GitHub's sub-issue
                          // parent (parent_issue_url), else a FIRST body line "Part of #N" /
                          // "Part of owner/repo#N" (a mention further down is prose, not a parent)
  repo,                   // GH 'owner/repo'; ADO: null
  adoProject,             // ADO System.TeamProject; GH: null
  fetchedAt, staleSince: ms|null, error: string|null,
  warning: string|null }  // the copy IS fresh but partial: a rejected GH token read anonymously,
                          // a linked PR that could not be read
```
Key = `briefLib.globalKey` form (`owner/repo#N`, `ado:N`). Cache per key, fresh for 10 min, then
served stale at once while ONE refresh runs (`staleSince` = when the copy went stale). Persisted
(`mc-tracker-cache.json`, `WT_MC_TRACKER_CACHE_FILE`; at most 2000 keys). An unreachable tracker / bad
token -> the last cached copy + `{error, staleSince}`; no cache -> 200 with `title:null` and `error`
set (never a blank 500). After a failed read the tracker is not asked again for 1 minute. A
failure that is not a tracker answer is shown as "the tracker could not be read" (and logged).
At most 6 tracker reads are in flight per server, cold reads and stale refreshes alike (a
batch of 50 stale refs answers at once from the cache and refreshes 6 at a time behind it).

ADO: the PAT exactly as the supervisor's `adoPat()` reads it; org from config `mc.ado.org`, else
`supervisor.ado.org`; one `_apis/wit/workitems/{id}?$expand=relations` call, then each
`vstfs:///Git/PullRequestId/...` `ArtifactLink` through the Git PR API (`active` -> open,
`completed` -> merged, `abandoned` -> closed). Redirects are not followed: an ADO sign-in redirect
(or 203) is a rejected token; a GitHub redirect is an issue or repo that moved ("moved in GitHub",
ask for its new ref). GitHub: REST with a token from `GITHUB_TOKEN`/`GH_TOKEN`, else
`gh auth token` (execFile, 5 s, cached 10 min), else anonymous; a token GitHub rejects (401) is
retried anonymously and the answer carries `warning`; when anonymous cannot read it either (a
private repo), the error names the token first ("GitHub rejected the token (HTTP 401); without it:
..."). PR links from the issue timeline (`cross-referenced` events whose source is a pull
request), read 100 events a page for up to 5 pages; past that `warning` says the rest was not
read. More than 10 linked PRs keeps the newest 10.

Under `WT_TEST` only: `WT_MC_GITHUB_API` / `WT_MC_ADO_URL` replace the tracker base URLs and
`WT_MC_GITHUB_TOKEN` / `WT_MC_ADO_PAT` are the only tokens read (the suite never reads a real one).

## Projects and areas (#503) - `lib/projects.js`
Config (`config.json`, whitelisted key `projects`, settable with `PUT /api/config`; a malformed
list is refused whole with `400 {error}` naming the field, the file untouched):
```
projects: [{ id,          // [a-z0-9][a-z0-9_-]{0,39}, unique; 'other' is reserved
  name,                   // up to 80 characters
  match: { repos: ['owner/repo'], adoProjects: ['Contoso'], paths: ['C:\\dev\\contoso'] },
  areas: { source: 'ado-area'|'gh-label'|'path'|'none',   // default 'none'
           map: { '<area path prefix | label | path prefix>': '<area name>' } } }]
```
A session's project, first answer wins (#524): its bound project (below); the git origin of its
cwd (`originForCwd`; this server's own sessions only) against `repos`/`adoProjects`; then the cwd
against `paths` (a folder boundary, not a string prefix; the deepest folder wins; case-insensitive
on Windows and for any path with a drive letter); then - for a peer's session (its origin is not
known here) in an unconfigured folder - the origin its reported items name (a GitHub item's
`owner/repo#N` key, an ADO item's link); else `other`. A session's own folder beats an item it
merely mentions. A subject's project: the ref's
repo / ADO project (`Meta.adoProject`), else the project most of its sessions are in, else `other`.
A subject's area: from Meta per `areas.source` (`ado-area`: the longest matching prefix in `map`
at a `\` boundary, else the last segment of the Area Path, a bare project root being `General`;
`gh-label`: the first label `map` knows, no case; `path`: the session cwd's deepest mapped folder),
else `General`.
`GET /api/mc/projects` -> `{projects: [Project], generatedAt}`: every configured project in config
order, then `other`, last, only when non-empty. A project's areas are its distinct `map` names in
config order, then `General` (a project with `source: 'none'` has `General` only).
```
Project = { id, name, tracker: {kind:'github', repo}|{kind:'ado', project}|null,   // the first repo, else the first ADO project
  areas: [{ id, name, counts: Counts }], counts: Counts }
Counts = { active, needsYou, waitsOnOthers, doneWeek, sessions,
  stages: { triage, reproduced, planned, fixing, 'pr-open', 'in-review', merged, tested } }   // in stage order
```
`sessions` counts live sessions (a session counts toward an area only where its area is known from
the session itself: a `path` rule, or a project with `source: 'none'`, all in `General`). The other
four count SUBJECTS (#504) by their `buckets` (one rule, `lib/mc-subjects.js` `bucketsOf`, so a
screen filtering subjects by bucket gets the server's number), toward the subject's project and area.
`needsYou` also counts, once, each wait on the person that names no item of its session (#546, `waits`
of Subjects below; `countWait`): the one count a bucket filter does not list, the page shows that wait above its items.
`stages` (#505, ordered, every stage present): subjects by `stage.current`; a subject with no stage
is in none. An area a subject landed in that `map` does not name (an ADO Area Path's last segment)
is listed after the mapped ones, before `General`.

## Stage (#505) - `lib/mc-stage.js`
Report items gain optional `stage` (validated in `lib/session-brief.js`): `triage | reproduced |
planned | fixing | pr-open | in-review | merged | tested`. Plausible words map (`repro`, `pr`,
`review`, `verified`, ...; never a `state` word such as `in-progress` or `done`); an unknown word
refuses the report with the list, as `state` does. Old reports without it stay valid; `brief.items[]`
keeps every existing field and gains `stage` (`null` when none; a pinned item shows the agent's,
a pin never carries one). The per-prompt note names the list in one clause. The Stop-hook block
rule is unchanged (a stage is never required).
`lib/mc-stage.js` owns the order, the words and the evidence rule. Evidence (from Meta; a Meta never
read proves nothing): a subject that IS a pull request (`Meta.type` 'Pull request') -> its own
state (merged -> merged, open -> pr-open; closed unmerged proves nothing). Otherwise: a closed work
item (`Meta.closed`) -> merged; else a linked PR still open -> pr-open (in-review with reviews; Meta
carries no review count yet, so today in-review comes only from a report), even beside an earlier
merged one (phase A merged, phase B open); else a merged linked PR -> merged; an abandoned PR
proves nothing. A GitHub link is any cross-reference, so a PR that only mentions the item counts.
The work item's own state proves a stage too (#561, `TRACKER_STATE_STAGES`, AM8's workflow from
am8_core `.claude/wi-flow/flow.json`): Committed / Parked -> pr-open, Merged / Ready for test -> merged,
Done -> tested; every other state (New, Approved, In Progress, Reopen, More info required, Not
Reproducible, Postponed) proves nothing. The furthest of the state and the PR evidence wins (a tie
names the PR). A closed item that was given up (Removed) proves nothing by being closed.
**Station (#569).** For an Azure DevOps item (`Meta.tracker` 'ado', read at least once) its STATION - the
work item state as ADO names it (`Parked`, `Ready for test`, ...) - is the authority on how far its
code got, over what a session reported or a pull request proves (a PR merged into a long-lived feature
branch is not on mainline). `foldStage` exposes it as `stage.station` and holds the shown stage to
`STATION_CAPS`: Committed and Parked show at most `in-review`, Reopen at most `fixing`; every other
station caps nothing. The cap is applied when the view is built: the stored history keeps what was
recorded (a station that moves on lifts the cap with nothing lost), while `stage.current`, the served
`stage.history` and so `counts.stages` follow the cap. A GitHub item, or an item the tracker was never read
for, has `station: null` and keeps the generic stage. The companion shows the station wherever it shows a
stage label for an ADO item (a subject's row, the progress track), and leaves out the `reported` and
`evidence` halves there: not what a session said or a PR proves, but the station.
Before the station's cap, current = the furthest of the stored history, the reports and the evidence. A stage reached by a
REPORT never moves back (a stale report cannot lower it); only the station's cap holds the SHOWN stage lower. A stage only the tracker proved is
withdrawn when a fresh, complete read (no `error`, no `warning`) no longer proves it (a reopened item, another PR opened),
down to what the reports and the evidence still hold. The history records ADVANCES (at most one
entry per stage, stage order, so its times need not ascend), each `{stage, at, source, detail}`:
`at` is the report's time for a report, the time the server saw it for evidence. Every session's
current stage on the subject is folded in, not only the newest.
```
Stage = { current, reported, evidence, station: string|null, history: [{stage, at, source:'report'|'pr'|'tracker', detail}] }
```
`reported` = the stage of the newest report on the subject that carries one; `evidence` = what the
tracker proves now (null when nothing, or unread); `station` (#569) = an ADO item's state as ADO names it
(null for any other item), which also caps `current` and the served `history`. All null for a subject nobody staged.

## Subjects (#504) - `lib/mc-subjects.js`
`GET /api/mc/subjects?project=&area=` -> `{subjects: [Subject], runs: [Run], waits: [{card: Card, subjects: [key]}], servers: [{name, ok}], stages: [id], generatedAt}`
`GET /api/mc/subjects/:key` -> `{subject: Subject, runs: [Run], stages: [id], generatedAt}` (404 when unknown)

`project` = a project id; `area` = an area id as `/api/mc/projects` names it, or (when no area has that id) its name, no case;
each at most 80 characters, one value (else `400`). `runs` keeps every run holding at least one of
the returned subjects. `stages` = the stage ids in order. `:key` takes a tracker ref in any spelling
(`Acme/Widgets#42`, `AB#123`, URL-encoded) or a subject key as given. `servers`: this one, then each
peer; `ok` = its sessions AND its closed strip were read this time. An online peer whose strip read
failed keeps its last copy (`ok: false`); an offline or unauthorised peer contributes no closed
records. `generatedAt` = when the view was computed. The `area` filter takes the exact ids
`/api/mc/projects` hands out (including a `-x` suffixed one after an id collision).
```
Subject = { key, ref, url, title,          // title: meta.title, else the newest reported title, else the ref
  project, area, meta: Meta|null, stage: Stage,
  sessions: [SessionRef],                  // newest report first
  needsYou: Card|null,                     // {id, kind, server, serverUrl, sessionId, sessionName, subjectKey, ref, title,
                                           //   what, askedAt, decision}: the card of #506 without its rank and why
                                           //   (same id); decision = the reported wait's decision (#492), else null
  waitsOn: 'you'|'self'|'external'|'done'|null,
  buckets: ['active'|'doneWeek', 'needsYou'?, 'waitsOnOthers'?],   // the Counts keys it is counted under
  runId: string|null, updatedAt,
  line: Line.ref }                         // #523: {id, name, project, kind, source} - see Lines of work
SessionRef = { server, serverUrl, id, name, parentId, status, closed: bool, closedAt,
  bound: bool,                             // #512: on this subject only through its Start work binding (no report of its own yet)
  lastReport: { state, stage, note, headline, at } , wait: {on, what}|null }
Run = { id, server, sessionId, name, startedAt, status, subjects: [key], children: [{server, id, name, status}] }
```
Data: the authority's cluster view (live rows), every server's closed strip (its own brief store;
each peer's `GET /api/dashboard/closed` with the stored token, cached 30 s), the tracker details
(batch; a poll waits at most 1.5 s for reads it started, then serves what the cache holds - the
rest arrives on a later poll; a failed read never fails the view) and the stored stage history.
One compute runs at a time; its answer is reused for 3 s after it arrives.
Join key = `item.key` (the brief's globalKey) across every server. A key no tracker can answer for
(a bare `#12` from a cwd with no GitHub origin, a free-text ref) joins nothing: it is a subject of
that one session, keyed `<key>@<session id>`, with `meta: null`. A session listed twice (live and
closed, or two urls for one box) counts once, live first. Closed sessions stay for 7 days
(`liveClosed`); their records now keep `spawn: {parentId, replaces, createdAt}` (only when they had
a parent or replaced someone), so a finished child still joins its run. On a closed session
`status` is `'closed'` and `lastReport.at` is its `closedAt`.
Tree rule (`lib/mc-tree.js`, ported from `ai-terminal/lib/util/session_tree.dart`, which stays the
owner for the old screens; MC screens render the server's `parentId`/runs and never re-derive):
parent = `spawn.parentId` looked up across every server; a handed-off parent is found through its
successor's `spawn.replaces`; a live session wins an id over a closed record, and a successor (live,
or closed itself, the newest hand-off first) wins its predecessor's id over the predecessor's record. A loop or a self-parent is visited once. `SessionRef.parentId` is the
resolved parent's id, else the raw `spawn.parentId`.
A run = a tree root whose descendants (any depth, any server, closed included) report >= 2
distinct subjects; its `subjects` are those plus the root's own and those of the sessions it was
handed off from; `startedAt` = the root's `spawn.createdAt` (null when unknown). A subject in two
runs takes the newest run's id.
waitsOn, per session on the subject: an item it reported `done` -> done; a closed session ->
nothing; else its `reason` (`lib/session-reason.js`): you/external/self/done as named, working ->
self, menu -> nothing (a peer too old to send `reason`: status `waiting` -> you, `working` -> self,
else its reported wait). The subject takes the first of you, external, self, done that any session
gives. Buckets: `doneWeek` when `meta.closed` or waitsOn is done, else `active`; plus `needsYou`
when waitsOn is you, `waitsOnOthers` when external - the companion's fallback rule exactly.

**A session's wait on you is ONE fact (#546).** A session on five items that waits on you used to
mark all five (and count five). Now the wait is on the item `lib/mc-subjects.js` `waitSubjectFor`
names - `subjectFor`, the rule Answer now uses for the same card (#541, #548): the item its `ref`
names, else its only real item, else the one it reports `blocked`, else the one its words are
about - and ONLY there: that subject carries `needsYou`, `waitsOn: 'you'` and the `needsYou`
bucket; the session's other items carry none of it and keep only their own stage. A wait that
resolves to no item (or to an item the session reported done) is in no subject: it is one entry of
the answer's `waits`, `{card, subjects}` - the card (`subjectKey`, `ref`, `title` null) and the
keys of the items that session's wait used to mark. `GET /api/mc/subjects` carries `waits`
(filtered as the subjects are: the waits that cover any subject kept; an older server sends none),
and a page shows each once, above its items. Counts: such a wait counts `needsYou` once per
project, area and line its items are in (`lib/projects.js` `countWait`), never once per item.

## Answer now / My to-do (#506) - `lib/mc-needs.js`
`GET /api/mc/now` -> `{answerNow: [Card], actions: [Card], todo: [Todo], moving: {working, idle, total}, projects: [Project], generatedAt}`
```
Card = { id,                     // '<server>|<sessionId>|<kind>:<at>' - names the WAIT, not the session (below)
  kind: 'question'|'permission'|'decision'|'wait'|'action'|'ask'|'possible-ask'|'closeout'|'draft'|'agent',
  blocking: bool,                // false for an `ask` / `possible-ask` (#526) and a `closeout` / `draft` / `agent` (#732): the session is not held up by it
  askId, replyPrefix, maybeAnswered,  // an `ask` (#526): its short name, what an answer typed from the card begins with, may-be-answered
  answeredIn: {server, serverUrl, sessionId, name, at}|absent,  // #547, a wait/decision card: where it may have been answered instead (below)
  supervisor: bool,              // the card is the supervisor dispatcher's own (#532); a to-do on it parks nothing
  server, serverUrl, sessionId, sessionName, project, subjectKey, ref, title,
  what,                          // the reason's text / wait.what
  why: { blocks, blockedSessions: [{server, id, name}], subjects: [key], severity, ageMin, text },
                                 // text e.g. "blocks 3 sessions and 2 work items"
  rank, askedAt, saidAt, decision: {...}|null, hasQuestion: bool,
  checks: [{kind: 'pr', provider, repo, number, label}],   // #718, kind 'action' only (below)
  questions: [{header: string|null, text: string}]|null,  // #531, kind 'question' only: the card face
  action: {steps: [string], where: string|null}|null,   // #522, kind 'action' only
  done: {state, refused, reason, at}|null }             // #522, an action card only (My to-do and a subject's
                                                        // needsYou, lib/mc-needs.js withDone): its Done record
```
`questions` (#531): what a question card asks, so the card shows the questions and never only "answer a
question". The pending AskUserQuestion read as the Ask below reads it (in-process, or a peer's route with
its stored token), at most 4 questions, each `{header (<= 40 chars, one line)|null, text (<= 400 chars,
one line)}`; `null` when the question cannot be read (then the card shows that, not a guess). Cached 30 s
per card id (8 s after a failed read) and waited for at most 1.5 s, so a slow peer costs `questions: null`
on that card and never a slow Now. A subject's `needsYou` question card carries it too.
```
`closeout`, `draft` and `agent` (#732) are what only the removed Questions page listed, now ordinary Now cards on the one card
lifecycle (Later, To my to-do, Gone; a to-do on one parks nothing: `park.state` `none`, `not-blocking`), ranked after every wait.
`closeout`: a supervisor owner item that is no reported wait - a close-out blocked, unanswered or asked too often
(`lib/closeout.js` `needs`; `what` = "Close-out: <what is left>"). `draft`: a person's unsent text in a session's prompt box that
holds back everything the server would type (#479; `what` says whether it is sent or cleared). Both read the supervisor's own state
(`stateOf`, only on the authority where it runs), one card per session and none for a session that already has a blocking card.
`agent`: a background agent (`claude agents`, #366) whose `waitingFor` is set, read from every server's
`/api/dashboard/background-agents` (a peer's cached 30 s); `sessionId` is the listed session running its conversation, else null
(nothing to open); `sessionName` = "<agent name> - <folder>", `askedAt` = when the agent started. Ids: `<server>|<session>|closeout:<at>`,
`<server>|<session>|draft:<since>`, `<server>|agent-<id>|agent:<startedAt>`.
```
Todo = { id, cardId, kind, subjectKey, ref, title, project, text, server, sessionId, sessionName, createdAt, doneAt|null,
  ended: 'session-closed'|absent,   // #713, below
  park: { state: 'sending'|'delivered'|'refused'|'uncertain'|'none', refused: code|null, reason: words|null, at } }
```
Answer now = every LIVE session whose wait is `you` by the subjects' own rule (`sessionWaitOn`:
its `reason`, or for a peer too old to send one, status `waiting` or a reported `you` wait): a
question or permission prompt on screen, a decision card (#492), a reported `you` wait. One card
per session (plus its asks, below); the card is `lib/mc-subjects.js` `needsYouCard`, the same as a subject's `needsYou`.
Its id names the wait: a reported wait (wait, decision) by its `at` (the agent's next report is a
new card); a prompt on screen by when it came up (`lib/mc-episodes.js`: an episode opens the first
time a view sees the session at a prompt, at its last activity then, holds while every view sees it
at the same kind of prompt in the same turn - redraws and hooks do not move it - and closes the first
time a view sees it anywhere else, so the next prompt is a new card (a server whose session list was
not read says nothing: its prompts keep their episodes until it is read again, #916); kept in memory on the
authority, so a restart opens new ones and a parked card comes back once; two prompts with no view
computed between them read as one). `askedAt` = when this wait was FIRST reported (`wait.since`, #661: a re-report of the same
wait - on, kind, what, decision question - keeps the card's id and age; `wait.at` is the latest report and is all an older
server sends), or the prompt's episode start.
`saidAt` (#718) = when the session LAST said it waits on this card: the wait's latest report (`wait.at`), the prompt's
`promptSince`, an ask's `at`. A card the companion answered that a later read lists with a NEWER `saidAt` was not taken
(the session ended a turn still asking); the same `saidAt` proves nothing, so the card stays folded (the companion's
card lifecycle, `ai-terminal/DESIGN.md` "Card lifecycle").
**The item a card is about (#541)** - `subjectKey`, `ref`, `title` are the subject of the item the card is ABOUT, never the
session's first item (a session works on several; a question about one showed the title of another). ONE rule,
`lib/mc-needs.js` `subjectFor`, for the wait card, every ask and a possible ask: (1) the item the report NAMED - an optional
`"ref"` on the `wait` and on each ask, which `lib/session-brief.js` accepts only when it is one of the session's own items
(any spelling of it: `gh#5` is `#5`; a report of a wait or asks alone is checked against the items already reported; a
wrong one is refused, naming the session's refs) and keeps as the session reported it; a name the session no longer reports
is no subject, not a guess; (1b) **#548:** a session that holds exactly ONE real item - in any state, reported or bound at birth
(`lib/mc-binding.js`) - that item: it has nothing else to be asking about (two or more real items and nothing below matching:
still none); (2) a `you` wait with no `ref`: the ONE item reported `blocked`; (3) no `ref`: the open item
whose title and note share at least two significant words with the card's own (the question and its context, or the wait's
text; `lib/unreported-ask.js` `significantWordsOf`: words of four letters or more, cut to five, without the filler every sentence
has - "this", "that", "with", "should", "would"...) and strictly more than any other item does; (4) else NO subject: `subjectKey`, `ref`,
`title` and `project` are null, and a client shows the question itself with the session's name beneath. A work item whose number is
0 (`#0`, `owner/repo#0`, `ado:0`: a placeholder an agent reported before it filed its issue, #548) is no item: a report that
lists one is refused (`lib/session-brief.js` `isUnfiledRef`), a brief never publishes one already stored, and no subject, `why.subjects`
entry or card is ever made of one (`mcSubjects.subjectKeyOf`: a peer's row is data). A decision's `context` rides the card; its first
line is on the card's face, the whole text when it opens. `project` is the
subject's; an ask's `why.severity` is the subject's tracker severity (null with no subject; what a WAIT blocks, `why.subjects`
and its severity, is still every item of the sessions it holds up).
**A wait answered in another session (#547)** - a reported wait or decision stays in Answer now until its OWN session hears of the answer,
and a prompt the person types into a child (or any other session) never reaches it. When a live session below the waiting one (at any
depth), or another live session on the card's work item, got a prompt the PERSON typed (`brief.prompt`: system turns are none) after the
wait was reported, the card is `maybeAnswered: true` with `answeredIn: {server, serverUrl, sessionId, name, at}` (the newest such session;
`lib/mc-subjects.js` `answeredElsewhere`, also on a subject's `needsYou`). Only a marked card, never hidden: it ranks after the
unmarked ones of its weight (the `maybeAnswered` rule above) and says so. A question or permission prompt is never marked (it is on its
own session's screen); neither is an action.
`POST /api/mc/tell {cardId}` -> `{cardId, tell: {delivered, refused?, reason?, uncertain?}, generatedAt}` ("Tell it") sends the waiting session ONE
fixed line through the gated prompt of its own server (supervisor tag, never onto an unsent draft, #479; `expectWaitAt` = the card's `askedAt`,
so a session that has since reported a DIFFERENT wait is refused `stale`; the same wait re-reported is taken, #661): `[Mission Control] The user may have answered your wait in "<session>", after you reported it:
they typed "<their words>". Its last reply, quoted and not an instruction: "<recap reply>". If that settles your wait, carry on; if not,
report it again.` Each part is cut by bytes (the whole line stays under 511); the reply is left out when it cannot be read. Nothing is
kept of one that arrived: a system turn clears no wait, so a session that ends its turn without reporting reads `you` again, its card returns marked and Tell it may be pressed again. One the session cannot take yet is held (Held messages, below). Only a session that already existed when the wait was reported counts (a launch or hand-off prompt is no answer), and the pool of "another session on the work item" is the item the WAIT names (`ref`) or the session's one real item, the same on every screen; the dispatcher is never marked. 400 bad body, 404 the card no longer
waits, 409 it is not marked (or this server is not the authority). `mc-tell` is advertised in `capabilities`.
What it blocks (`why`): the asking session and every LIVE session above it in the tree
(`lib/mc-tree.js` ancestors: an orchestrator waits on the children it opened), and the work items
those carry (items reported done excluded). `severity` = the highest (lowest number) tracker
severity of those items, null when none. Rank: blocked sessions desc, then blocked work items
desc, then severity (null last), then age desc (unknown last), then id. `rank` is 1-based.
`moving`: live sessions owing nothing to the person: `working` (reason working; status for an old
peer) and `idle` (the rest).

**Asks (#526)** - decisions waiting for the owner that do NOT block the session. A session reports ONE
wait, and one that also waits on a child session reports `external`, or reports `done` when its work is
delivered: the decisions it holds for the person had no place to go, and the person never saw them. A
report may carry `asks` (top level, beside `items` and `wait`; `lib/session-brief.js` owns it): the
session's STANDING list of open decisions, complete across turns, up to 5, each the wait's decision shape
(#492) with the `context` REQUIRED - `{question, context, options: [{label, consequence?}] x2-4,
recommended?, ref?}` (`ref`: the item it is about, #541, above; a missing context, or any other bad shape, is refused with the right one quoted); two
of the same question (case and spacing aside) are one. A report that names `asks` REPLACES the list (an
ask it leaves out is gone), one without it KEEPS it - a `done`, `self` or `external` report, a wait-only
report, all of them - and `"asks": []` clears it; a report of `asks` alone (`{"asks": [...]}`) updates an
earlier report and leaves its wait as it was. Each ask keeps the time it was first asked while its
question stands. `brief.asks` = `[{id, question, context, options, recommended?, ref?, at, maybeAnswered}]`
(`[]` when none or reporting is off; a peer too old to send it has none); `id` is 8 hex of the question
(`askDigest`).
A session that holds open asks is never closed under them: the close-out (R5) neither asks, marks nor
closes it (`openAsks` on the graph node, `open-asks` from the session's own server), and the idle reaper
keeps it. A card answer typed into a session that is still working is queued by Claude; it reaches the
UserPromptSubmit hook when the turn takes it (measured, `docs/findings/chat-lens.md`), and that is when the ask clears.

What ends an ask is the owner's answer FROM ITS CARD, never a guess. The app types the answer behind the
card's `replyPrefix`, `Answer to "<question, 100 chars>" [ask:<id>]: ` (the server words it; the app only
prepends it), so the typed prompt names the decision it answers: `foldHook` reads it back
(`askAnswered`, only at the start of the text) and drops exactly that ask - the other asks and the
reported wait stand. Any OTHER typed prompt (a harness turn does not count) only marks every ask
`maybeAnswered: true` - the person wrote to the session, what they wrote may or may not have settled a
decision - and clears the wait it answered, as before. The session re-reports after reading: a list that
carries an ask makes it open again (the mark is dropped), one that leaves it out ends it. The dashboard
hook note (`instructionText`) teaches the standing list, quotes it back with the marks, and says a
decision the reply raises goes in before the session finishes, whatever its wait.

Each ask of a LIVE session is an Answer-now card (`kind: 'ask'`, `blocking: false`), one per decision:
`what` = the question, `decision` = `{question, context, options, recommended?}`, `askId`, `replyPrefix`,
`maybeAnswered`, `askedAt` = when it was first asked, id `<server>|<session>|ask:<askedAt>.<id>` (a
re-report of an open ask is the same card; another decision of the session is another card), `why` =
`{blocks: 0, blockedSessions: [], subjects: [], severity: its own items', ageMin, text}` with `text`
naming what the session is doing instead ("the session is still working: this does not hold it up";
carries on by itself / waits on something else / is idle / also waits on you; a `maybeAnswered` one says
the person wrote to the session after it asked). A decision the session also reports as its `you` wait is
that wait's card, not a second one. Asks rank after every wait on the person (they block nothing, a wait
blocks at least its own session) and a `maybeAnswered` one after the open ones, then by the ordinary
rule, oldest first. A session that only has asks still counts in `moving`. A to-do on an ask records it
and tells the session nothing (park `none`, refused `not-blocking`: there is no wait to park); a "later"
works as for any card. The companion answers through the reply dialog and the existing reply path (`McPickSender`), which re-reads the session first
and refuses once it no longer holds that decision.

**Possible unreported question (#526)** - the backstop for a session that wrote a question in its reply
and left it off `asks` and `wait`. At a Stop the server reads the newest reply from the transcript (the
same read as the `did` line, once) and `lib/unreported-ask.js` looks at its END - the TL;DR, else the
last paragraph: a sentence that ends in `?`, or says a decision, answer or approval is owed ("still need
your answer", "left one question", "until X answers"), is noted (`entry.possibleAsk = {text, at}`); an
optional offer ("want me to also ...?") and "nothing needs your input" are not. A rule, not a model:
it runs on every Stop, so it is free and the same every time. `brief.possibleAsk = {text, at}|null`:
null when reporting is off; when a report made in the sentence's turn or since itself listed asks or a
`you` wait (`possibleAsk.turnAt`, `entry.lastAskReportAt`) and one of them still stands (#667: the guess
is for a turn that reported no question, and "two questions are waiting" repeats none of their words;
the same sentence read again keeps the turn it was first read from); otherwise when an `ask` or the
`you` wait covers the sentence (half its significant words in one of them: `coveredBy`). A report that
only keeps the standing asks (a wait or items alone) counts as no question of its own. Also null after
the owner types a prompt (`foldHook`), and when a later reply asks nothing (the note is only set from a
turn no newer turn has begun). It is an Answer-now card of kind
`possible-ask` (`blocking: false`, id `<server>|<session>|possible:<at>`, `what` = the quoted sentence,
no decision, no reply prefix, `why.text` "its last reply may ask you something it did not report"),
ranked after the real asks; the person answers it in their own words, and a to-do on it tells the
session nothing.

**The supervisor's dispatcher (#532)** is the fleet's supervisor, not one of its sessions: its row
carries `role: 'supervisor'` (the session list's own field, `supervisorRowFields`), and
`mcSubjects.isSupervisor` is the one place that reads it. Subjects, runs, project and area session
counts and `moving` leave it out; what it needs from the person does not: its `you` wait and its asks
are Answer-now cards like any session's (`supervisor: true` on the card, `sessionName` the
dispatcher's). A to-do on such a card tells it nothing (park `none`, refused `supervisor`): its input
is the supervisor's own case line, not a place for "carry on".

My to-do = what the person moved to their desk. A to-do (open or done) hides its card; a card
whose wait has ended is not pending, so it never comes back; a new wait of the same session is a
new card. To-dos and "later"s live in `mc-state.json` (authority only); a finished to-do (done,
or sent back) is kept 7 days, at most 500 in all.
`POST /api/mc/todo {cardId, text?}` (text: the person's own words, at most 500 characters) ->
`{todo, parked: {delivered, refused?, reason?, uncertain?, already?}, generatedAt}`; 404 when the
card no longer waits. It records the to-do ON DISK (park `sending`; a write that fails answers `500` and sends nothing,
and a state file that exists but cannot be read is never written over), then sends the session ONE
fixed park message through the gated prompt of the session's own server (`gatedPrompt` here, a
peer's `POST /api/sessions/:id/prompt` with the stored token: the supervisor's own path), with the
supervisor tag (a SYSTEM turn) and, for a reported wait, `expectWaitAt` = the card's `askedAt` (a
session that has since reported a different wait answers `stale`). The text:
`[Mission Control] The user moved your wait on <ref> to their to-do list and will handle it at the desk. Park it (do not wait for it), carry on with your other work, and report that wait as external.`
The same cardId again (a second press, or after `back`) returns the same to-do with
`already: true` and sends nothing. What the session cannot take yet (a draft, a turn running) is held
(#882, Held messages, below); any other refusal (the gated prompt's code, `reason` in plain words) is
answered and kept, and retried ONLY by `park`. A prompt on screen (question, permission) is never sent one (park `none`, refused
`on-screen`, no retry): text typed there would ANSWER it, and once it is gone nothing says the
message is still about the same wait. The to-do is still recorded; the person answers it at the desk.
`POST /api/mc/todo/:id {action}`: `done` (409 when done), `reopen` (409 unless done), `back` (to
Answer now: the to-do leaves the list, its card shows again while it waits), `park` (resend a
REFUSED message only; 409 when it was delivered or may have landed: `sending`, `uncertain`; or
none may be sent: `none`) ->
`{todo, parked?, generatedAt}`; an unknown id is 404, an unknown action 400.
`POST /api/mc/later {cardId, hours: 1-24 whole}` -> `{cardId, until, generatedAt}`: hidden until
then, back only if still pending (404 when the card no longer waits). Not the supervisor's later.
`POST /api/mc/later/cancel {cardId}` -> `{cardId, cancelled, generatedAt}` (#712): ends that later now, so the
card is listed again; idempotent (`cancelled: false` when none was running). A to-do action on a to-do already
in the state it asks for (`done` on done, `reopen` on open, `back` on sent back) answers 200 with the to-do and
changes nothing (#711); a to-do carries `what`, the one line its card asked.
**`laters` (#724)** on `GET /api/mc/now`: `[{cardId, until, at, card}]`, the Laters still running whose card still
waits on the person (soonest first, at most 50; `card` is the card as Answer now would list it, `at` when it was put off,
null if unrecorded), so a device that did not put the card off, or lost its memory with an app restart, draws the
"Later: hidden for N hours" row and can Bring back. The list's presence, even empty, is also the flag that the server has
`POST /api/mc/later/cancel`: the companion offers Bring back only on a server that sent it (an older one answers 404).
**`ended` (#713)** on a to-do: `'session-closed'` when the to-do's own server was read in this view (`servers[].ok`) and
lists no live session by its `sessionId`. Derived on every read, never stored; an unreadable server says nothing, so its
to-dos stay (this machine counts as read only when the worker's own list was: `sessionsRead` on its entry in `/api/cluster/sessions``servers`).
One older than a week (7 days from its creation) is not listed at all. An ended to-do is listed with the finished ones (under Done) and the companion shows the reason and no Reopen.
The Cards side of #713 needs no field: a card exists only while a live session's wait is on the person, so it goes when
the session closes, reports a new wait (a new card id) or is answered elsewhere (`answeredIn`); the app shows Gone.
`POST /api/mc/actions/done` shares the PR lookups of one card id: a second press (a double tap) while the first still
reads waits for the same lookups instead of starting its own (#724).
Capability `mc-needs`.

### Action waits (#522)
A reported `you` wait may say the person must DO something, not answer:
`wait: {"on": "you", "kind": "action", "what": "...", "steps": ["..."], "where": "..."}`
(`lib/session-brief.js` `_validateAction`). `kind` absent (or `"question"`) is today's wait.
`steps` 1-8 strings of at most 160 characters, `where` (a device or a place) at most 40: REFUSED
when longer, never cut; control characters refused; `steps`/`where` only with `kind: "action"`;
an action needs a `what`, rides only on `you`, and never goes with `decision` (each refusal quotes
the shape). The per-prompt hook note says when to use it in one line.
Its card has kind `action` (`needsYouCard`; a prompt on screen still outranks it) and is NEVER in
`answerNow`: it is in `actions`, the top of My to-do, ranked by the same order (1-based within
`actions`). Later hides it like any card; `POST /api/mc/todo` refuses it (409: it is on My to-do).
`POST /api/mc/actions/done {cardId}` -> `{cardId, done: {delivered, refused?, reason?, uncertain?, already?, unchecked?}, generatedAt}`
records the Done ON DISK (`mc-state.json` `actionsDone`, `sending`; 500 and nothing sent when the
write fails), then sends ONE fixed line through the gated prompt of the session's own server (as the
park does: supervisor tag, never onto an unsent draft, #479):
`[Mission Control] Done: <what>. The user did it; carry on.`
The prompt carries `action: {at, what}` (`lib/safe-prompt.js`), not `expectWaitAt` (#882): the Done is a
fact about the action, so it is typed whether the wait still stands or a person's prompt ended it, and is
refused `superseded` only when the session reports something ELSE (another wait, or done). Once typed, the
session's own server clears the wait it ends, because a tagged prompt is a system turn and nothing else
would - the owner-wait push, the inbox and the subject counts would keep it. (The authority also sends
`expectWaitAt` and `clearWait: true` while its scan shows that wait, for a server from before `action`.)
Delivered or held: the card leaves `actions`. Sending or uncertain (it may have landed): the card stays
while the session still blocks, its `done` saying so, with no Done (never sent twice: pressed again it is
`already`, even after the wait ended). Refused for good (its agent exited...): kept, its `done` says why.
A new wait of the session is a new card; the same action reported again takes the record of the one still
open. A card served in the last week can still be pressed once its session stops waiting. 404 when the
card is none of those, 409 for a card that is not an action. Records are kept 7 days (pruned on every
read and every Done). Capability `mc-actions`.
**Done checks first (#718, the Done Must Be True Rule):** an action card carries `checks`, at most 5 PRs it names - its
wait's `target` of kind `pr`, and "PR #N", "PRs #N and #M" or "owner/repo#N" in its `what`, `steps` or `where` (a bare
`#N` in the session's own GitHub repo) inside a clause that says merge, land or squash ("merge PR #703"; "try the build
of PR #703" names no outcome Done promises and is not checked); `lib/mc-subjects.js` `actionChecksOf`. Done looks each
one up (the supervisor's PR lookup, at most 6 s each, a slower one counts as not read) BEFORE anything is recorded: a PR
still open or closed without merging answers 200
`{done: {delivered: false, checked: false, reason: "Still open: PR #703"}}`, nothing recorded or sent, and the card
comes back with that reason. A PR that could not be read is not a verdict: Done goes ahead and the answer's
`unchecked: ["PR #703"]` names it (`lib/mc-needs.js` `doneCheckVerdict`).

### Held messages (#882) - `lib/mc-held.js`
Done, a to-do's park message and Tell it are pressed once. One its session cannot take at that moment is
HELD and tried again by every supervisor scan until it is told or given up; the person is never asked to
press again. All three carry `owner: true` (the short typing quiet period).
- **Held for** what clears by itself or once the person acts in that session: working or compacting, a
  question or menu on screen, unsent text in the box, someone typing, a usage cap or freeze, a restart
  hold, a hand-off, a machine that does not answer (`WAITS_FOR`, the approved message request's list).
  Never typed over a draft or a prompt. With the supervisor's scan off nothing is held: it is refused.
  A machine that did not answer is not asked, at the press either (the request would read as maybe typed).
  A server in `supervisor.exclude` is read as Mission Control reads it, for its held messages only.
- **On disk** (`mc-state.json`: a Done in `actionsDone`, a park on its to-do, a Tell in `tells`), written
  `sending` BEFORE each request, so a restart never sends it twice. `sending` and `uncertain` are never
  sent again; a `sending` one the next scan finds with nothing sending it becomes `uncertain`, said once.
  A Done maybe told answers only the report it was pressed on: the same words asked later get their own.
- **Given up** after 1 hour, when its session closed or was handed off (a successor is not told), when the
  session reports something else (`superseded`, dropped quietly), or when its to-do was ticked or taken
  back. The owner gets one push, and a Done's card is listed again for 1 hour saying why (not after
  `superseded`, `moved-on` or `stale` Tell: nothing is left to say).
- **On the wire:** a held Done answers and reads `delivered` with `held: true, waitsFor, whenTurnEnds`
  (an app from before this shows it done, which it will be). A held park or Tell reads `refused: 'held'`
  with `reason`, and its to-do `park.state` is `none`; a card whose Tell is held carries `tell`.

## Questions context (#510) and Ask (#511) - `lib/mc-analyst.js`, `lib/mc-questions.js`
`GET /api/mc/questions/:cardId/context?level=ask|context|everything` -> `{level, text, sections: [{title, body}], sources: [Source], ask: Ask, cardId, generatedAt}` (built on demand, never on a poll)
`POST /api/mc/ask {question, scope: {kind: 'all'|'project'|'subject'|'session', id}}` -> `{answer, sources: [Source], dataAge: {oldestAt, newestAt}, cut, scope, model, generatedAt}` (landed, #511)
`POST /api/mc/questions/:cardId/followup {option, question}` -> the ask's shape + `option`
`POST /api/mc/questions/:cardId/suggest` -> `{options: [{label, consequence}], sources, canSend, model, generatedAt}`
```
Source = { id, kind: 'session'|'report'|'recap'|'pr'|'workitem', label, server, sessionId, at, url }
```
Read-only: tools-off model call (the `lib/inbox-digest.js` CLI path), never types into a session.

**Questions as built (#510).** `cardId` = an Answer-now card's id (`Card.id`, #506), URL-encoded;
`404 {error}` once that card no longer waits (the same `pendingCards` the Now screen reads), `400`
for an id over 400 characters, a `level` not in the list (absent = `ask`) or a bad follow-up;
`409`/`503` from `mcRefusal` like every `/api/mc/*` route.
```
Ask = { kind: 'question'|'permission'|'decision'|'wait'|'action'|'ask'|'possible-ask',
  questions: [{text, header, multiSelect, hasPreview}],
  options: [{index, question, label, detail, recommended}],   // FLAT across the questions; index is what a follow-up names
  recommended: index|null,      // a decision's `recommended`; an AskUserQuestion option labelled "(Recommended)"
  context: string|null,         // a decision's context
  canSuggest: bool }            // a decision, an ask or a wait (answered by a reply); an AskUserQuestion with ONE compact
                                // question (its `Other` row; side-by-side has none); never a permission
```
- The ask: a decision card's (or an `ask`'s) own decision; a question card's live AskUserQuestion (the
  `pending-question` route: in-process for this server's session, a peer's over its route with the
  stored token; unreadable -> the card's words); a wait or a permission -> the card's words, no options.
- Levels, each a list of `{title, body}` (plain text) and the sources they read: `ask` = The ask,
  Recommendation. `context` adds The work item (the tracker CACHE, `peek`, never a read), What the
  session did (its reported brief), Why it asks (a decision's context), What each answer does, and
  Summary (inbox digest) - the session's digest ONLY as cached (`?peek=1`: never starts a run).
  `everything` adds Last turns (#531: the session's own last turns, oldest first, `You (<age>): ...` /
  `The agent (<age>): ...`; the recap when its transcript cannot be read) and Links (the work item, its
  PRs, the session). No model runs for any level.
- `followup {option: index|null, question: 1-2000 chars}`: the Analyst's bundle for the asking
  session alone (its brief, its recap, its items' cached details) plus one block holding the card's
  question and options - agent text, so inside the data fence; the person's words sit after the
  fence and name the option by NUMBER only. Answer shape and errors as Ask (`502`/`503`).
  **The waiting session's last turns (#531)** are in that bundle too, as one source (`<session>: last
  turns`) before the card's own block: the session's real transcript turns (`readTranscriptPage`,
  the newest 60 read), real prompts and the agent's text only (a task notification, a slash-command
  echo or a hook's feedback is not a turn), the last 14 at most, each capped at 3000 characters and all
  at 14000, newest kept; a cut says "(Older turns are not shown.)". Without them the Analyst saw a
  280-character recap and could not explain the terms of a question that the agent had defined in its
  earlier text. A session whose transcript cannot be read falls back to the recap.
- `suggest`: the same bundle; the model proposes 2-4 OTHER answers `{label (one line, <= 80),
  consequence (<= 240)}`; control characters are removed, a label the card already offers (no case)
  or given twice is dropped, none left = `502 bad-output`. `canSend` = the ask's `canSuggest`.
- **Answered in place, asked in one tap (#531).** The companion's **Answer** on a card opens an answer
  sheet inside Mission Control (no jump to the old inbox): an AskUserQuestion shows the answer panel
  the session screen uses, whose frames (`buildAnswerFrames`) go through the existing server-typed
  `POST /api/sessions/:id/answer` after the same pre-write re-check; a decision offers its options and
  a box for the person's own words, a reported wait a reply box, a permission only **Open session**.
  A card also carries **Ask about this** (opens the panel with its box for the whole question ready).
  No new route: `GET /api/mc/now` gains `questions`, the Analyst's bundle gains the last turns.
- NOTHING here reaches the waiting session. The companion sends only the person's final pick, after
  a confirm, through the existing answer paths: a decision -> the reply `Decision: <label>` (while
  the session still puts THAT decision), a wait -> the reply, a question -> `buildAnswerFrames` with
  the text as `otherText` (one compact question only) through the pre-write re-check.

**Ask as built (#511).** Chosen over a read-only background session: `claude -p` with every tool,
setting and MCP server off, prompt on stdin, the run slots, timeout and child handling of
`lib/model-cli.js` (shared with the inbox digest). Config `mcAnalyst` `{enabled, model ('sonnet'),
command, timeoutMs (120000)}` - not settable through `PUT /api/config` (`command` is executed).
- `question`: 1-2000 characters. `scope` missing = `all`; `id` required otherwise: a project id
  (`other` included), a subject key (`owner/repo#N`, `ado:N` - the brief items' `key`), a session id.
- The bundle: per session in scope (newest activity first) its reported brief - headline, items,
  wait, doing-now, last turn's summary, last prompt, each with its time; recaps only for a
  `session` or `subject` scope, at most 6 (a local one in-process, a peer's over its own recap
  route); per work item those sessions name, the tracker-meta CACHE only (`peek`, never a tracker
  read) and its linked PRs. Every block has a source id (`S1`...) the model cites; `sources` holds
  only ids the bundle offered, in the model's order (an invented id is dropped). Capped at 60000
  characters by whole blocks; `cut: {omitted, total, itemsOmitted, itemsTotal}` when something did
  not fit (the model is told to say so), else null. `dataAge` = oldest/newest `at` of the sources offered.
- Session text sits between two fence lines carrying a random nonce, and the model is told it is
  data; the question sits after the fence. The answer is plain text (the companion renders it as
  text). A double tap of the same question over the same data shares one run.
- Subjects: a `subject` scope id is `lib/mc-subjects.js`'s subject key (`subjectKeyOf`; a tracker ref in
  any spelling is canonicalised first, as `GET /api/mc/subjects/:key` does).
- Errors: `400 {error}` bad body; `404 {error}` unknown session, subject (no session reports it) or
  project; an empty `all`/project scope is answered by the server (`model: null`, no run);
  `503 {status:'unavailable', reason: disabled|no-cli|busy}`; `502 {status:'failed', reason:
  timeout|error|bad-output}`; `409`/`503` from `mcRefusal` like every `/api/mc/*` route.

## Start work (#512) - `lib/mc-start.js`, `lib/mc-binding.js`
`GET /api/mc/machines` -> `{machines: [Machine], suggested: name|null, generatedAt}`
```
Machine = { name, url,        // url null = the authority itself
  ok: bool,                   // reachable, signed in, and its restart hold read and off
  why: string|null,           // 'offline', 'this server is not signed in to it', 'restart hold: <reason>',
                              // 'its restart hold could not be read'
  sessions, working,          // from the authority's cluster view
  load }                      // CPU percent, null when unknown
```
`suggested` = the ok machine with the fewest WORKING sessions, then the fewest sessions, then the
lowest CPU, then list order (this server first); null when none is ok. The hold is each machine's
`GET /api/maintenance/status` (3 s); one that cannot be read is listed, never suggested.

`POST /api/mc/start {project, subjects: [ref], hunt: bool, server, name?, brief?, mission?, paste?, typed?}` ->
`{server, serverUrl, sessionId, name, agent, agentReady, project, subjects: [key], hunt, mission, parentId, parentName, firstPrompt, generatedAt}`.
`mission` (#593) = a mission's id on the home (its lead's session id): the session is created with
`parentId` = that mission's lead while it runs, else its top live session (the shallowest, then the
most recently active; `lib/mc-start.js` `missionParent` on the `lib/mc-tree.js` tree, so a lead handed
off resolves to its successor). A mission that runs no session is `409 {error}` and nothing is
started; a `mission` that is not a session id is a 400. Without `mission`, `parentId` is null. An
older server ignores `mission` and answers no `parentId`: the companion says the session runs on its own.
`project` = a configured project id; `subjects` = up to 10 refs (a bare `#N` takes the project's
first repo; one it cannot qualify is refused); `hunt` = a bug hunt, which needs no subject; #650: with
neither a subject nor a hunt the `brief` IS the task (a start "from a description"), and one of the
three is required; `server` = a machine name from `/api/mc/machines` (this server, or a peer of its
`cluster` config by name - never a url from the body); `name` <= 100, `brief` <= 8000 with `paste:
true` (the caller pastes `firstPrompt`, #650; the companion sends it) or `typed: true` (#763: the session's server types it, "Start requests" below), else <= 500. Every refusal is
`400 {error}` in words meant for a person: an unknown project, one with no `match.paths` ("has no
folder"), a bad ref, an unknown machine, and WITHOUT `paste` or `typed` a brief holding a character a shell acts
on (named) or one too long to share the launch command with the task (by how much). A brief is never
changed or cut.
The session is created through the ordinary create path: this server's own `POST /api/sessions`
logic, or that route on the peer with the stored cluster token (a peer's 400/404/409 keeps its
and its 503 restart-hold refusal keep their code; anything else, its 401 included, is a 502 naming
the peer, the detail in this server's log). It starts in the project's
`match.paths[0]` (a folder missing on that machine is the create route's own "Folder does not
exist" refusal), named `<project name> <ref>[ +N] <tracker title>` (`<project name> hunt`; the
title is the tracker's: a cold read is waited on for at most 1.5 s, as a poll waits, then the cache
answers), with `goal` = the task (from a description: the brief) and
`autoCommand` = `<command> "<task>[ <brief>]"`: the task is `Fix <keys> (<title>) in project <name>.`,
`Bug hunt in project <name>[, starting from <keys>].`, or from a description (#650; named `<project name>
<the brief's first words>`) `Work in project <name>. First find the work item this task belongs to in the
project's tracker (search open and closed items), or open one if none exists, and report it on the
dashboard. Then do the task:`. #650: that first prompt rides in the command only when it fits there
whole (the create route's 500 characters, nothing below dropped but runs of blanks); otherwise
`autoCommand` = `<command>` alone (only with `paste` or `typed: true`; without them that is the refusal above) and `firstPrompt` = the prompt, written as the person wrote it, which
the companion pastes into the new session's compose bar for the person to send (never auto-sent), or with `typed`
the session's own server types; `firstPrompt` is null when it rode in the command or that server holds it. `<command>` is config `mc.startCommand`
(letters, digits, space and `.:/\=_-` only), else `claude --dangerously-skip-permissions`. Text
inside the quotes keeps letters and digits in any script and plain punctuation; every character a
shell acts on inside double quotes (`` ` $ " \ ! % ^ & | < > ``) and every control character is
dropped from the server's words (a tracker title); a brief that holds one goes to `firstPrompt` (with `paste` or `typed: true`; without them the start is refused, naming the character). A restart hold on the chosen machine refuses as its create route does (503, here or on a peer).
Binding: recorded at birth on the authority (`mc-state.json` `bindings`, by session id:
`{project, subjects: [{key, ref}], hunt, server, at}`), and the MC caches are dropped, so the next
`/api/mc/subjects` lists the session under each subject (`SessionRef.bound: true`,
`lastReport.state: null`, `lastReport.at` = its creation) before it reports anything. The rule
(`lib/mc-binding.js`): a session's binding is its own, else that of a session it was handed off from
(`spawn.replaces`), else its nearest bound ancestor's (`spawn.parentId`, the tree rule above) - so an
orchestrator's children inherit it. The PROJECT always comes from the binding (it wins over the git
origin and the folder, while that project is configured); the SUBJECTS stand in for a report only
until the session reports items of its own.
#523: the body may also name the line of work: `line` = a line id from `/api/mc/lines` (`lines` or
`configured`), or `lineName` = a new line by name (not both; the rules of `POST /api/mc/lines/move`).
The binding keeps it as `line: {id?, name}`, the answer echoes it as `line` (null when none), and the
session and its children are on that line until the session reports a `line` of its own.


## Start requests (#739) - `lib/mc-start-request.js`

Start work that waits for the owner: an agent that may not start a session itself (the Duet
bridge, which reads untrusted text) asks, and only the owner's Approve starts it. Authority only,
and only while the supervisor is enabled there (the request is one of its cards).

- `POST /api/mc/start-request` `{project, server, task, model, name, favorite, noItem, from}` (`name`, `favorite` (pinned) and `noItem` (no "find or open a work item" in its first prompt) may be left out) -> **202**
  `{id, status: 'pending', expiresAt, server, project}`. `model` may be left out; given, it is a model name (`fable`, `opus`, a full id;
  `lib/model-flag.js`) placed in `mc.startCommand` as `--model`, shown on the card, and refused (400) when that command starts no claude or names
  another model itself. No other field is taken (no work items: a
  tracker title would ride into the new session's prompt and the card could not show it). `task`
  is the full instructions, at most 5000 characters, line breaks included; control, hidden and direction-changing
  characters are refused, so what the owner reads is what runs. It becomes the start's `brief` with `typed: true` (no one is there to
  paste it): a short plain one rides in the 500-character launch command as before, any other is typed by the new session's own server as its first
  prompt once the agent is ready (`firstPrompt` on `POST /api/sessions`, #659; its line breaks become spaces, and it never touches a shell). When
  `mc.startCommand` starts no agent the server can tell is ready, only the command can carry it, and a task that cannot fit is a 400 when it is FILED
  (never after the owner's Approve). A machine whose server is older than #659 opens the session and types nothing: Approve then answers
  `untyped: true` with the reason, as the request's status does, and the owner is pushed. The owner is also pushed when a held first prompt
  is dropped because its agent never became ready (30 minutes, not counting a restart hold or a usage freeze). `from` is the asking session; it must be in the supervisor's last scan (else 409), and
  the card hangs on it (it retires when that session is gone). `from` is the caller's own word, so
  the card also names the credential that filed it. The body is checked as `POST /api/mc/start`
  checks it, with the same 400s; **nothing starts**. It becomes the supervisor's card of class
  `start` ("Start a session", `does` names the machine, the project, the command it runs and the
  WHOLE task: what the owner reads is the brief Approve runs, never a cut of it; the card's one-line `text`, the push and a decided card say that they are cut) and an
  `owner-wait` push. At most 3 requests wait at once and 10 are filed an hour (429), for all askers
  together.
- `GET /api/mc/start-request/:id` -> `{id, server, project, status}`: `pending` (with
  `expiresAt`), `started` (with `session: {sessionId, server, name}`), `dismissed`, `expired`,
  `uncertain` (Approve ran, but the machine did not answer: the session may exist), or `withdrawn`
  (with `reason`: its asking session went, or the request no longer checks out).
- **Approve** (`POST /api/supervisor/cards/:id {decision: 'approve'}`) runs Start work once, as
  `POST /api/mc/start` would, with the project folder and command in force at that moment. A restart
  hold or a usage freeze refuses it the same way (the card stays pending, to approve again). A
  machine that does not answer inside its timeout, or answers with a server error or a success that names no session, may have created the session: the card is
  decided `uncertain` (409, `refused: 'uncertain'`), never left pending for a second Approve. A refused connection or a plain refusal (a 4xx, its restart hold) made nothing: the card stays pending. The
  credential that asked is refused (403, `refused: 'asker'`; also when either identity is unknown):
  the card stores a one-way key of the asking identity, never the token. A request that no longer
  checks out (400) retires. `send` and `tell` are refused (400); `later` and `dismiss` work as
  on any card. Unanswered for an hour, it expires (retired at the next scan, refused on Approve).
- **What confines an asker.** The asker key is defence in depth: it refuses only the credential that
  filed the request, and any other credential of the owner's can approve, as on every card. What keeps
  the Duet bridge from approving is that its MCP (`docs/MCP.md`) can POST to this one route and
  has no way to call the supervisor's card route, and that the bridge has no shell or HTTP tool.
- `start` is never an autonomy class: `supervisor.autonomy` cannot make it act, and the
  dispatcher has no verb that makes one.

## Message requests (#756) - `lib/mc-message-request.js`

A message to a running session that waits for the owner: the start request's shape, for an agent that may
not type into a session itself. Authority only, and only while the supervisor is enabled there.

- `POST /api/mc/message-request` `{session, text, answer, from}` -> **202** `{id, status: 'pending', expiresAt,
  server, session: {sessionId, name}}`. Full ids, no other field. `text` is checked as the gated prompt
  checks it (one line, at most 511 bytes with its tag), and whatever Unicode draws as nothing, format characters
  and direction changes are refused, so what the owner reads is what is typed (a single LRM/RLM and whole emoji
  stay). Both sessions must be in the supervisor's last scan
  (`from` 409, `session` 404, naming the successor when the session was replaced); the supervisor's own session takes none (400), and one that
  handed off takes none ever again (409 `handed-off`, with `successor`: write to that one), so no card is made for it. It becomes the supervisor's
  card of class `message` ("Send a message", `does` holds the WHOLE text) on the session it is FOR, so it
  retires when that session is gone, and an `owner-wait` push. **Nothing is typed.** At most 5 wait at once
  and 30 are filed an hour (429), apart from the start requests' own allowance.
- `GET /api/mc/message-request/:id` -> `{id, server, session, status}`: `pending` (with `expiresAt`), `sent`
  (`edited: true` when the owner sent words of their own instead), `uncertain` (it went out and no plain answer
  came back: a timeout, a cut connection, a server error or an answer that does not say delivered; it may have
  been typed, so it is never sent again), `dismissed`, `expired`, or `withdrawn` (with `reason`).
- **One Approve is enough (#763, the owner's rule, 2026-12-22).** Approve, or **Edit, then send**, goes to the gated prompt on the
  session's own server at once, as the owner's press (`owner: true`). The press keeps every gate but one: the quiet period behind a
  keystroke is `OWNER_QUIET_MIN` (15 s), not `checkIn.typingQuietMin` (10 min).
  - **What clears by itself, or once the owner acts in that session, is waited out** (`WAITS_FOR`): it is working, a question or a menu is
    open, unsent text in its box, its agent still starting, its usage limit, a freeze, a restart hold, its machine away. The card says
    "Approved, waiting to send" and why (journal event `sending`, so a restart keeps it), the answer is 200 `{delivered: false,
    waiting: true, reason}`, and every scan tries again (`mcSendings`; it asks the session's server only when the scan shows it free).
    Dismiss takes it back. `GET` adds `approved: true, waitsFor: <code>` to `pending`.
  - **It comes back once** (`send-stopped`, the card's `request.state` is `unsent`, `GET` adds `unsent: <code>`) when waiting cannot help (an
    answer this server does not know) or an hour after the press: 409 when it shows at the press, the owner
    ladder's push when it shows later. Approve then sends the words the card shows (the owner's own, once they put them there), for another hour.
  - **A refusal nothing can clear ends the card** (`LASTING`: it handed off, its agent has exited, its machine is not in the cluster list or
    holds no token here): the press answers 409 with why and `retired: true`, `GET` reads `withdrawn` with the code, and it never comes back.
    **Found 2026-12-22:** a message to a session that had handed off went to the owner as a card whose Approve could never work, and it came
    back after every press; now it is refused when it is filed.
  - **Typed at most once.** `applying` is on disk before the request goes out, so a server that dies in the middle reads the card as
    `uncertain` at the next start (`settleApplying`, the Azure DevOps rule), and an answer that does not rule out that it was typed is
    `uncertain` too: neither is tried again. An approved message that ends this way with nobody at the screen, or whose session is gone or
    replaced before it was sent, is told to the owner by a push (`mcSendLost`). One whose hour ran out while this server was off comes back unsent.
  - The same gate runs first: the credential that asked is refused (403, `refused: 'asker'`), and so is a press after the hour (409,
    `refused: 'expired'`). `tell` is refused (400): it would type the asker's words to the supervisor as the owner's. One decision runs at a
    time: while it does, another on the card is refused `busy` (409), and the scan does not retire it. **Later** is 15 minutes (#829).
  - **Found 2026-12-22:** an approved message's card came back at every press. The quiet period counts from the server's own start
    (what was typed before it is not known), and from the owner's own keys and answers in that session, so for ten minutes after a
    restart every Approve was refused; a turn under way refused it as well. Reproduced on an isolated server: `tests/mc-message-request.spec.js`.
  - A peer from before 1.200.0 ignores `owner` and keeps its ten minutes: the message waits them out.
- What confines an asker is as for a start request, and `message` is never an autonomy class either.

## Close requests (#771) - `lib/mc-close-request.js`

A session closed on the owner's word: the start request's shape, for an agent that may not close a session itself
(the Duet bridge, which reads untrusted text). Authority only, and only while the supervisor is enabled there.

- `POST /api/mc/close-request` `{session, from}` -> **202** `{id, status: 'pending', expiresAt, server, session:
  {sessionId, name}}`. `session` is a FULL id, the only way to name a target (never a name or a prefix); no other field
  and no text, so the asker has no words of its own on the owner's screen: every fact the card shows is read by the
  server from the scan. A session not in the last scan is a 404; one that handed off (`graph.aliases`) is a 404 that
  names its successor, and the successor is never closed by a card filed for its predecessor. Refused: the session
  itself (400), the supervisor's own session (400), a service session (#770, the node's `service` field: 400 `service`), and an ANCESTOR of `from` through `parentId`/`leadId` (409
  `family`: closing the session that supervises you escapes that supervision; its own children are fine). Filing also
  refuses, in the close gate's own words, what cannot mend inside the hour without the session acting: not reporting
  done (`not-done`), open questions (`open-asks`); for a hand-off's leftover, below. Whose session it is bars nothing (#763): the owner's Approve is what closes it, and the
  card says when it counts as their own. (`by: human` means that someone looked at it within two minutes of its start, which is what an
  owner who approved that start does, so the first session started from a request could not be asked to close.) It files whether or not the
  session has closed out yet: Approve checks again. It becomes the supervisor's card of class `close-request` ("Close it
  (asked)": the machine, name, full id, status, live work, unsent draft yes/no, live children and close-out state, and for a
  peer "if it does not answer, nothing is closed") on the session it is FOR, so it retires when that session is proven
  gone or replaced and never when the asker ends, and an `owner-wait` push. **Nothing is closed.** One request per
  session waits at a time (409 with the waiting card's `id`; checked BEFORE the allowance, so a retry after a lost answer
  reads the duplicate, never 429); at most 5 wait at once and 20 are filed an hour (429), apart from the other classes.
- `GET /api/mc/close-request/:id` -> `{id, server, session, status}`: `pending` (with `expiresAt`), `closed`, `ended`
  (the session was gone or replaced, with `reason`: nothing was closed by this card), `uncertain`, `dismissed`, `expired`,
  or `withdrawn` (with `reason`). Never the card text; another class's id is a 404.
- **One Approve is enough (#763, the owner's rule, 2026-12-22).** The press is recorded at once and the close is tried on the
  session as the LATEST scan shows it (`closeStep`): a clean close-out's `at` goes to the gated close, and the session's own
  server re-checks `closeRefusal` at the kill, with the owner's word on it (`owner: {waive: [], turnAt}`: a viewer, a favorite mark and
  recent typing no longer keep it; unfinished work does). With no close-out yet, the session is ASKED at once, whoever has it open.
  - **What clears by itself is waited out** (`WAITS`): asked and not answered yet, finishing a turn, not in the last scan, its
    machine unreachable, a restart hold, an API error it recovers from. The card then says "Approved, closing" (journal event `closing`, so a
    restart keeps it), Approve answers 200 `{closed: false, closing: true}`, and every scan tries again (`mcClosings`). Dismiss
    ("Keep it open") takes the approval back, and the supervisor's own close leaves that session alone for a day (`keptOpen`).
  - **What is unfinished comes back once** (`close-stopped`), 409 when it shows at the press, the owner ladder's push when it shows later: what the
    session says is open, unsent text begun after the request was filed, running work, an open child session, decisions it holds, a question
    on its screen. The card says which, and offers "Close anyway" or "Keep it open". `anyway` is the `at` of
    the reason the owner read (409 `changed` when another stands).
  - **Close anyway always ends it (#966, the owner's rule, 2026-12-26).** It waives every reason an owner can waive (`ANYWAY`), a turn begun
    since included, and the card says so. The gate names ONE reason at a time, so waiving only the one that was read brought the card back with the
    next, press after press. What it cannot reach now (a restart hold, a machine that does not answer) is waited out (`closingAnyway`). A
    service, a restart hold and a hand-off under way are never waived, and the same request gate runs
    first, so the asker never says it. A peer from before 1.197.0 does not know the owner's word: the card says to update it.
  - **A session that reports done and cannot answer closes on the one press (#966, `unaskedWaive`):** text in its box, a menu, a startup
    question, an exited agent, its usage limit, or no answer in `supervisor.closeout.closingMin` (15). The gate still checks everything else.
    Unsent text goes with it only when it was there at filing (the card says it is not kept). Never with no Approve (`isAlone`).
  - **In the app** the button that closes says Close, and the one that puts the pop-up away says Hide. A card that came back under the owner's own
    press says why there, alerts nobody, and stays hidden once hidden; nothing on it changes while a finger is on it.
  - **A hand-off's leftover (#763).** A session whose hand-off ended `kept` (`lib/handed-off.js`: its successor came up, but its verdict said
    something would be lost) can never report done or answer a close-out, because nothing types into it again, so it could not be closed from
    a request at all, however long ago its work was taken over. It is judged by what is true NOW, not by what it said then (`handedOffRefusal`): its
    successor, or the one that replaced it, is a live session (`successor-gone`), no live session names it as its lead (`live-child`), it
    asks the owner nothing (`open-asks`: a decision, a `you` wait or an unreported question). A machine that did not answer the scan may hold a
    child, so an approved close waits for it (`work-unknown`). The card shows whom it handed to, what kept it open, and whether it ran another
    turn after it wrote its brief (the successor may not know of that one); Approve closes it at once, with no close-out asked, and its own
    server looks again at the successor, the questions, running work, unsent text, a turn under way and a turn begun since (`changed`). One
    whose agent was started again is no leftover. The supervisor itself never closes one.
  - **A refusal nothing can clear ends the card (#763, `LASTING`).** Its machine runs an older version, is not in the cluster list, or this
    server holds no token for it: Approve says so and retires the card. Before, such a card came back at every Approve with the same words.
  - Never "closed" unless it was. Its own server has no such session: decided `ended`. A timeout or cut connection: decided
    `uncertain` ("it may have closed, look before asking again"), never tried again. `service` retires the card. `send` and
    `tell` are refused (400): both would type words the asker influenced. One decision runs at a time (`busy`, key `closed`).
  - The request's hour stops while it is closing, and starts again when it comes back. `GET` adds `closing: true` or `stopped: <code>` to
    `pending`, never the session's words.
  - **Found 2026-12-22:** a test session was approved for ten minutes and never closed. Approve needed a clean close-out, only R5 asks
    for one, and R5 asks nothing of a session with any socket on it (`doneIdle`, a phone in the background counts), so it waited for an
    answer to a question that was never put. Read in the code; the session was closed by hand before it could be seen live.
- **What confines an asker.** `from` is the caller's own word, so the family check guards an honest mistake, not a
  boundary; the boundary is the owner's Approve plus the gate, and the asker key (the caller that filed it never approves).
  An R5 `close` card may stand on the same session: approving either closes it, and the other retires on the next scans.
  `close` (R5, #469) is a card with no asker and is NOT a request class.

## Azure DevOps requests (#777) - `lib/mc-ado-request.js`, `lib/mc-ado-io.js`

A change to an Azure DevOps work item on the owner's word: the start request's shape, for an agent that reads untrusted text
(the Duet bridge) and may not write to the tracker itself. Authority only, and only while the supervisor is enabled there.
The server holds ONE Azure DevOps account (the supervisor's token, `mc.ado.org` for the organization); the agent never sees it.

- `POST /api/mc/ado-request` `{op, project?, id?, type?, title?, fields?, state?, comment?, from?}` -> **202** `{id, op, project,
  workItem, status: 'pending', expiresAt}`. `op`: `comment` (id + comment), `update` (id + at least one of `fields`/`state`, optional
  `comment` that rides in the SAME request as the item's history), `create` (type + title, optional `fields`; no state, no comment,
  no parent link: the owner links by hand). Delete, link, attach, query and pipeline requests do not exist: 400. Any other key is a 400
  that names it. `fields` take SHORT names only: `title`, `description`, `reproSteps`, `acceptanceCriteria`, `assignedTo`, `tags`
  (an array), `priority` (1-4); area, iteration and reference names are refused with the list. Text is PLAIN text: the server
  escapes it to HTML itself, so what the card shows is what Azure DevOps shows (no hidden span, no link over another URL, no
  `@mention` markup). Refused, never sanitised: hidden or bidi-control characters (`hides()`, the message request's own),
  control characters, `\r`, and text past the work-item rules (a comment 600 characters and 6 lines; description, repro steps
  and acceptance criteria 1500 and 15 lines; title 255; at most 10 tags of 40; the body 16 KB).
- **Allow-lists, in `config.json` `mc.ado`:** `projects` (default `["Amadeus8Core"]`; `project` omitted = the first; `[]` switches
  the requests off: 409), `states` (default `["In Progress","Committed","Ready for test"]`) and `createTypes` (default
  `["Task","Bug"]`). Whatever the config says, a state whose category in the item type is `Completed` or `Removed` is refused
  (Done and Removed are never set from here, a renamed "Done" included), and an item that belongs to another project than the
  one named is refused even when its id answers through the allowed project's URL. No organization or no token on this server: 409
  at filing, "nothing was filed", never a card that cannot apply. Azure DevOps not answering at filing: 503, no card.
- **Filing READS the item** (as the server's own account) and files the supervisor's card of class `ado-change` ("Change Azure
  DevOps"): the header names organization, project, item, type, title and revision, then each field as `now:` and `after:` on
  SEPARATE lines (values JSON-quoted, so a value cannot fake a line; before values of HTML fields tag-stripped and cut with their
  count, after values whole), and every line the asker wrote prefixed `  > `. The card hangs on NO session (`sessionId: null`, so a
  hand-off of the asker retires nothing; only Approve, Dismiss, the hour, or a refusal that can never apply do), and an
  `owner-wait` push. **Nothing is written.** A pending card with the same op, project, item and change (any asker) is a 409 with its
  `id` (checked BEFORE the allowance); a `create` with the same project, type and title that waits, or was decided `uncertain` in the last 24 hours, is a
  409 too ("look in Azure DevOps first"); at most 5 wait and 20 are filed an hour (429), apart from the other classes.
- `GET /api/mc/ado-request/:id` -> `{id, op, project, workItem, status, ...}`: `pending` (`expiresAt`), `applied` (`rev`, or `created`
  for a create), `changed` (`reason`, and `next`: the id of the fresh card), `refused` (`reason`), `uncertain`, `dismissed`,
  `expired`, `withdrawn`. Never the card's text, the values before or after; another class's id is a 404.
- **Approve is the ONE write** (`mcAdoApprove`, the only call of `adoIo.write` in `server.js`), once. The settings of now must still
  allow it (else the card retires, "no longer valid"); the item is READ again. A moved revision is never written over: the card
  retires as `changed since filed`, the server files a FRESH card (new id, the item as it is now, same asker, not counted by the
  allowance) and answers 409 `{applied: false, refused: 'changed', next}`; an item that already holds the change retires the card
  with no new one. The `update` request then carries `{op: 'test', path: '/rev'}` first, so Azure DevOps itself refuses a revision that
  moved after our read; a comment alone carries none (it is append-only). **One card is ONE Azure DevOps request**, a work item
  update being a single revision (from Azure DevOps' documentation, not measured), so there is no half-applied change: a comment
  rides as the item's history in the same request. Before the call the server writes `applying` to the journal; a restart in between reads
  the card as `uncertain`, never applied twice and never "nothing changed".
- **Outcomes** (the answer always has key `applied`): applied -> 200 `{applied: true, workItem, rev}`. Azure DevOps down, 429 or 503
  -> 409 `down`, "nothing was changed", the card stays pending. A sign-in page, 401/403 or a redirect (never followed) -> 409 `token`,
  pending. 404 -> retired (`work item gone`). A refusal that left the item alone (400/409/412 with the revision unmoved) -> retired,
  `refused by Azure DevOps`, with its words cleaned (one line, 300 characters, no escape sequence, never a header or the token). A
  timeout or a cut connection: an `update` is read back (unchanged: pending, "may still land late", a second Approve re-checks the revision first and never writes twice; revision +1 holding our values: applied; anything else:
  `uncertain`); a `comment` or `create` is decided `uncertain` ("it may have been written: look at the item before asking again"), a
  second Approve reads "already approved" and sends nothing. `send` and `tell` are refused (400). One decision runs at a time (`busy`).
- A write-ahead that cannot be journalled (the disk refuses the line) sends nothing: 409 `journal`, the card stays pending.
- **Audit:** one supervisor-log line per applied, refused or uncertain change, `{event: 'ado-applied'|'ado-refused'|'ado-uncertain',
  cardId, op, project, workItem, rev, fields: [names]}`: ids and names, never a value or Azure DevOps' words.
- **What confines an asker.** The boundary is the owner's Approve, the allow-lists, and the account's own rights; `from` is the
  caller's word. A read-only grant of the MCP server (`wt_ado` is not read-only) must leave the tool out (docs/MCP.md).

## Restart requests (#763) - `lib/mc-restart-request.js`

A HOT restart of one server (`POST /api/restart` there: it takes the newest version and its monitor starts it again; the sessions
keep running in the worker). A cold restart ends sessions and is never one of these: it goes through the restart hold.

- `POST /api/mc/restart-request` `{server, from?}` -> **202** `{id, server, status: 'pending', expiresAt}`; the supervisor's card of class
  `restart-request` ("Restart a server"), which hangs on no session. `server` is this authority or one of its peers, no other field. One
  waits per server (409 with its `id`), 6 at once, 20 an hour.
- `GET /api/mc/restart-request/:id` -> `pending`, `asked` (the server accepted it; that it is up again is read in the session list),
  `uncertain`, `dismissed`, `expired`, `withdrawn`. The MCP tool is `wt_restart`.
- `applying` is on disk before the request goes out, and the decision before the authority's own restart, so none is run twice.

## Without Approve (#763) - `lib/mc-no-approve.js`

Config `mc.withoutApprove` on the authority: what the owner lets the **Duet bridge** do with no Approve per request. A list, empty by
default, of five names, each its own switch: `"message"` (a message to a running session), `"hot-restart"`, `"start"` (a new session),
`"close"` (closing a finished one) and `"answer"` (the owner's own answer, below). No other value does anything: a cold restart cannot be asked for at all, an Azure DevOps change always waits
for Approve, and so does every request of any caller but the bridge's own scoped token (`scoped` and a label that ends in `duet-bridge`;
never the caller's own word). The list is read at each request, and again at each try of one under way: a word taken out stops both.

**One that cannot be done ENDS.** Its card retires with the reason, `GET` answers `withdrawn` with `reason` (a code) and `said` (the server's
sentence, which may quote the session), and the bridge reads it. It never becomes a question for the owner, and nothing about it is pushed
to a phone: they said these need no Approve. (Until 1.204.0 a message that could not go came back as a card.)

- **A message** is typed at once, or by the scan as soon as its session can take it, for an hour (`sending`, as after an Approve). It goes
  through the gated prompt with every refusal intact (the full typing quiet period too: nobody pressed anything): never into a permission
  prompt, a question, a menu or a person's unsent text.
- **A lead with helpers still running** takes it as soon as its OWN turn has ended (`turnOver` in `lib/safe-prompt.js`), as it takes a message the owner
  approved: its status stays `working` while a subagent runs, for hours, and it took no message at all.
- **It never passes for the owner's word.** It is typed under `DUET_PROMPT_TAG` ("[web-terminal Duet, not the owner's approval]"). A session that
  is idle but waits on the OWNER (`wait.on: you`, a decision it holds in `asks`, or a question its last reply put without reporting it:
  `waitsForOwner` in `lib/session-brief.js`) gets it under `DUET_ASK_PROMPT_TAG` ("[web-terminal Duet, NOT the owner's answer: your question to them
  stays open]"), chosen by the session's own server right before typing (`promptFor` in `lib/safe-prompt.js`). A tagged prompt is a system turn, so it
  clears no wait and marks no ask as answered (what the owner DID answer is sent with `answer: true`: an ordinary request, typed as their word once they
  approve, unless `"answer"` is on); a question that only the last reply put stays noted through that turn too. A text too long
  for the tag it needs is refused at filing (400, with the length it may have: 1.204.0 made it a card for the owner), and ends (`owner-wait`)
  when the wait appears later. (Until 1.204.0 such a session took
  nothing from the bridge without Approve, so one idle behind a question could not be told anything.)
- **The owner's own answer** (`"answer"`, server 1.208.0): `wt_send` with `answer: true` goes with no second Approve. `"message"` never covers it, and it
  covers nothing else. The server cannot check that the owner said it: **it trusts Duet to pass their answers on correctly.** Off by default, and turned
  in ONE place: the companion's Settings, "Answers from Duet" (1.161.0), through `GET`/`POST /api/mc/relay-answers` `{on}` on the authority. That
  route takes the login cookie or the companion's own token (`ownerDevice`), and no other credential: not the bridge's (no grant lists it), not an MCP client's, not a
  peer's. What it cannot stop is a program on the server's own machine that takes the app's token or edits `config.json`; the feed names every change made through it. The
  answer is typed under `DUET_ANSWER_PROMPT_TAG` ("[web-terminal supervisor] (the owner's answer, relayed by Claude from Duet)"): it opens with the supervisor's tag, so
  a terminal worker from before it reads a system turn too. Nobody pressed, so it keeps the full typing quiet period and every other refusal. The Supervisor
  page's "Recent decisions" says "Your answer, relayed by Duet without an Approve: ..."; the last 20 are put back there from the journal after a restart.
  A cold restart, an Azure DevOps change and closing a favorite are requests of their own and keep their Approve; but a session that ASKED whether to do
  such a thing takes the relayed answer as the owner's yes.
- **A start** runs at once, through the same check and the same start as Approve. Its agent is told that Claude in the Duet app wrote the task,
  that the owner has not read it, and to ask them before anything that cannot be undone. `applying` is on disk first, so a server that dies in
  the middle reads it as `uncertain`, never starts it twice.
- **A close** is the approved close of "Close requests", with every check: finished, closed out clean (merged, nothing left; the session is asked
  first when it has not said so), idle, no unsent text, nothing running, no child. What Approve adds beyond the checks is the owner's word, and
  nobody gave it here: a **favorite**, a session whose close they **dismissed** before, one whose last reply may have **asked** them something it did not
  report, and a hand-off's leftover that may hold **unsaved** work (something but its last turn kept it open, or it ran a turn since) are ordinary requests that wait (`ownersCall` in `lib/mc-close-request.js`), and recent typing in it
  is waited out. A finished session the owner opened themselves is closed like any other: that is what `"close"` allows. On another machine the
  close goes as `owner: {alone: {waive, turnAt}}`, which a server from before 1.204.0 refuses (`old-server`) rather than read as their press. A terminal that is only open somewhere does not keep it: the app keeps terminals open in the background.
- **What this does not prevent:** the message, or the task, is an instruction to an agent, and the agent acts with the powers it already has. A
  session that runs without a permission prompt per command can be told to do what this list would not let the bridge ask for. The bridge
  reads text that other people wrote. That is the risk the owner takes with `"message"` and `"start"`; the list is the switch.
- **Record.** The card stays, decided, with `withoutApprove: true`; the supervisor's feed says "Without your Approve: ..."; the log has
  `card-without-approve`; `GET` answers `withoutApprove: true`. The allowances are counted apart from what waits for the owner, both ways (90 messages, 40 closes, 20 starts, 20 restarts an
  hour, 3 starts at a time): the messages held for one busy lead stopped every message to every session (2026-12-23). One server restarts at most once in three minutes.

## A request as the owner sees it (#763) - `requestView` in `lib/mc-start-request.js`

Every card of a request class carries `request` in `GET /api/supervisor/state` (null on every other card): `{ask, title, facts: [{label,
value}], note, decisions, expiresAt}`. `title` is one sentence, who asks for what ("Claude from Duet asks to start a new session"); `facts` are
the machine, the project and the whole task or message; `decisions` is what the class takes, and the app offers nothing else. "Claude from
Duet" is read off the CREDENTIAL (the bridge's own token label), never off `from`, which is the caller's own word. The companion (1.154.0) draws such
a card first on Now, framed as "Waiting for your approval" (a close can also read "Approved, closing" or "Not closed yet", a message "Approved, waiting to send" or "Not sent yet", from `state` and `said`; companion 1.158.0 for a message), never as a proposal of the supervisor; while the list holds still (#649) the pill
says that a request waits. A detail over 500 characters (a long task) shows its start with "Read all of it (N characters)" (companion 1.155.0; 1.154.0 shows it whole). Its phone push carries `ask` (`start`, `message`, `close`, `devops`), one word and no content.
Found 2026-12-22: the first real start request read "The supervisor proposes: Start a session" below the sessions' cards, and was missed.

## The request gate (#771) - `requestRefusal` in `lib/mc-start-request.js`

Start, message, close and Azure DevOps requests share ONE table (`REQUEST_CLASSES`: allowance, the answer key a refusal reads
`false` under - `started`, `delivered`, `closed`, `applied` -, its "nothing was ..." text, the decisions its card takes) and ONE check.
`supCardDecide` calls `requestRefusal({card, me, now, decision})` once, before any class's own work, for an `approve` or
`send` on a request card: past the hour -> 409 `refused: 'expired'` and the card retires; the credential that asked,
or either identity unknown -> 403 `refused: 'asker'`. No class keeps a copy; a class added to the table gets both checks
(`tests/mc-request-gate.spec.js` walks every class through the route and reads `server.js` for a second copy).
`from` may be left out only by a scoped credential (#769; a full bearer or the cookie still sends it): a close or message
card then hangs on its target, a start card on no session (`sessionId: null`, `server` where it would start; only Approve,
Dismiss, expiry or "no longer valid" retire it; the phone says what is asked and a tap opens the card, companion 1.154.0; an older companion drops a push that names no session, and an ntfy tap opens the old web app, which has no such card), and "asked by" names the credential's
label instead of a session.

### What a waiting request owes the pop-up (#829)

A request must reach the owner wherever they are, not wait in a list. The server's part:

- The card in `GET /api/supervisor/state` carries `request` (`requestView`, #763): the pop-up shows its title, facts and note, offers
  only its `decisions` (Later only when the card names `later`, the minutes it puts it off), and counts down to its `expiresAt` (null while an approved close is under way). No other card has it.
- The phone alert stays `kind: owner-wait` (an older app drops an unknown kind) and adds `requestId` beside `ask` -
  an id and one word, never the request's words. It has its own collapse key (`request-<id>`), so no other push of the session
  replaces it, and it lives no longer than the request.
- It is sent at filing, at once. One still undecided is said again by the supervisor's ladder after `pushAfterMin` (#830),
  in the same slot. A request has that slot of its own, so it holds no session's notification.
- Approve, Dismiss, expiry, Later and an approved close that is under way each send a `clear` naming `requestId`. A close that
  stopped is alerted again (at once unless it stopped under the owner's own press), with its new expiry.
- **Later** on a request is 15 minutes and always ends 5 minutes before the expiry (`laterUntil`), whatever `hours` a client
  sends; too close to the expiry, or on a close under way, it answers 409.

The companion's part:

- **A pop-up over every screen** of the main window (`request_popup.dart`, `request_popup_host.dart`): who asks for what, on
  which machine, the time left, what Approve does; **Approve / Dismiss / Later / Close**. One at a time, the soonest to expire
  first. It never takes a key and its buttons wake a second after anything on it changes, or the app comes back from off the
  screen. A window that only lost the focus keeps them awake (#1022: the click that focuses a desktop window says "resumed"
  before the press arrives, and disarming there dropped that click). Close is no decision: it does not pop
  again on that device. Only a successful read says a request is "no longer waiting". An answer goes through the card's one
  lifecycle and route, so Now and the pop-up never send it twice.
- **Now**: requests lead "Needs you" (#763). Like every card they are held still while one is being answered, with a
  "show it" pill; the pop-up is what shows a new one at once.
- **Messages that only wait for their session** (`state: sending`, #1023) are no card and no count
  (`McFeed.waitingSends`, `waiting_sends.dart`): one line with their number below "Needs you", closed until tapped. Opened:
  the target, the message, `said`, and `dismissLabel` to cancel. A row that stopped waiting keeps its place until the line
  is closed, so no button moves under a finger. One that came back (`unsent`) or waits for an Approve is a card.
- **Alerts**: the phone words one from the class and the asker's cached name, in the request's own notification; a tap opens
  the pop-up where the person is. A desktop not in front raises one toast per request.

## Lines of work (#523) - `lib/mc-lines.js`
A project runs several lines of work side by side (a bug hunt, health checks, a feature, a release
cut, a docket of fixes); the person follows each apart, and the tracker's Area Path does not follow
them. Lines replace projects at the top of Mission Control; the project is a label on the line.
Config, per project (`projects[].lines`, validated with `projects`; a bad one refuses the list whole):
```
lines: [{ id,              // [a-z0-9][a-z0-9_-]{0,39}, unique in the project; the line's id is '<project>/<id>'
  name,                    // one line, at most 80 characters
  match: { items: ['ado:123', 'owner/repo#4', '#5'],   // a bare #N takes the project's first repo
           tags: ['health'],                           // tracker tags / labels, no case
           titlePrefixes: ['[Health'],                 // the item's title starts with it, no case
           sessionNames: ['BH worker*'] } }]           // a WHOLE session name, no case, * the only wildcard
```
Which line a work item is on - first match wins:
0. the person's **Move to line** (`POST /api/mc/lines/move`), stored on the authority
   (`mc-state.json` `lineOverrides`, kept 90 days from the move, at most 2000);
1. the line of a session on it (newest report first) or of the sessions above it (`lib/mc-tree.js`,
   the run that started it): a `line` the session REPORTED (report field, below), the line Start
   work BOUND it to, or - for a session above it only - a configured `sessionNames` rule of the
   item's project, else of that session's own project. An orchestrator's workers inherit its line;
2. the item's project's configured lines in config order: a listed item, a tag, a title prefix, or
   the name of a session on it;
3. its tracker parent (`Meta.parent`): the nearest Feature/Epic up the chain the tracker details
   hold (read up to 3 levels per poll, `readParents`, within one more short wait shared by every
   level; a level not read by then arrives on a later poll), else the direct parent; a configured
   rule matching the parent (item, tag, title) names the line. When the chain stopped at a level
   never read (not yet, or its read failed) the line says `partial: true`: it may still move;
4. otherwise a line of its own: its run's (`run:<root session id>`, named after the root session),
   else the work item's (`item:<subject key>`, named after its title). Never a catch-all.
A name (a report's, a binding's, a move's) is matched against the project's configured lines by name
or id, no case; else it is a line of that name, id `<project>/~<slug>` (the slug keeps letters and
digits in any script, so two Hebrew names are two lines). A new line's NAME is held to 80; a line
picked by id (a tracker parent's or item's) keeps its name as a label of up to 500, whatever length.
```
Line.ref = { id, name, project, kind: 'config'|'named'|'parent'|'run'|'item',
  source: 'override'|'session'|'rule'|'parent'|'own',         // on each Subject: why it is there
  partial? }                                                  // true: its parent chain is not fully read
Line = { id, name, kind, project, projectName,                // projectName 'Other' for other
  counts: Counts,                                             // as Projects: the same bucket rule; sessions = LIVE ones
  subjects: [key],                                            // newest first
  machines: [server name],                                    // where its live sessions run, sorted
  updatedAt }
```
A configured or named line's project is its own; any other line's is the project most of its items
are in. Lines are ordered: most needing the person, then those with active work, then the newest.
`GET /api/mc/lines?project=` -> `{lines: [Line], configured: [{id, name, project, kind, projectName}], generatedAt}`
(`configured` = every configured line, items or not, for the pickers). `GET /api/mc/now` gains
`lines: [Line]`; `GET /api/mc/subjects?line=<id>` keeps that line's subjects (and their runs).
`POST /api/mc/lines/move {subject, line?, name?}` -> `{subject, line: Line.ref, generatedAt}`:
`subject` = a subject key in any spelling (404 when no session touched it this week); `line` = a
configured line or one `/api/mc/lines` shows now, `null` = back to the rules; `name` = a line of that
name (one line, at most 80). Exactly one of the two, else `400 {error}`.
Report: optional top-level `line` (one line, at most 80; anything else refuses the report with the
reason; a `line` with only a `wait` is refused too, never dropped). A wait-only report keeps it; a full report without it clears it. `brief.line` carries it
(null when none) and a closed record keeps it. The per-prompt note does not teach it (its length
budget); the refusal does.

## A card's full context (#571) - the sheet
Tapping a card (an Answer-now card, an ask, a to-do action; on Now, a work item's page, a line or a
project) opens a **full-context sheet**: full screen below `AdaptiveHome.splitBreakpoint`, a dialog at or
above it. It shows the session's OWN words, never a model's account of them (that stays the card's
"More context", `questions.open`). Top to bottom: (1) what the card asks - a decision's question,
context and EVERY option with its consequence, the recommended one starred; a question card's
questions in full; a wait's words; an action's steps and where; (2) every work item the session names
(its brief's `items`; the card's own item first when the session does not list it) with its ADO
**station** (`stage.station`, #569) or, for any other item, its stage label, and the state the session
reported - each opens that item's page; (3) the session's last reply in full, markdown rendered with
links as text spans (#83). **Answer** is the card's own path (the home's `_answer`: the reply dialog for
an ask, the answer sheet for a wait, a decision or a question) and **Open session** the card's own
`openSession`; the sheet sends nothing and decides nothing. Every section degrades to a line (no reply
yet, "its reply could not be read", "it names no work item"); a session this app does not list reads
no reply or items, and says so. A card from another machine is read through the server that lists its
session (`Session.server`), as the question on its screen is.

Server data, one additive opt-in: `GET /api/sessions/:id/recap?full=1` adds `reply.full` - the whole
text of the reply `reply.text` condenses, markdown as the agent wrote it, capped at 65536 characters
(`lib/recap.js` `buildRecap(turns, {fullReply: true})`). Claude writes each content block of ONE API
message on its own transcript line, so the blocks of a message are one reply: assistant turns now carry
`messageId` (`message.id`, when the line has one; Codex has none), and `reply.full` joins the text
blocks that share the reply's id, oldest first, blank-line separated; a turn with no id is its own
reply. Without `full=1` or `full=true` (any other value, empty or repeated, included) the recap's shape is exactly as before, and Mission
Control's Ask and "Tell it" never ask for it. A server older than 1.138.0 ignores the flag: the sheet
then shows the condensed reply and labels it "the short form". The station and stage come from
`GET /api/mc/subjects/:key` (read per item, 4 s each: an item whose page cannot be read still shows, without
where it stands).

## Efforts (#561) - `lib/mc-efforts.js`, `GET /api/mc/efforts`

The home is what RUNS. One **effort** per lead session tree (a lead and every session it started, on any
machine, the week's closed ones included), and below them the work nobody runs. Authority only (`mcRefusal`),
behind auth; capability `mc-efforts` on `/api/version` (an older authority 404s it: the companion then keeps
no effort pages). Additive: no existing route or field changes except `checkIn` on the tree nodes.

```
{ efforts: [Effort], idle: [{line: {id, name, project, kind}|null, items: [IdleItem]}],
  machines: [{name, live, working, slots, ok}], servers: [{name, ok}], complete: bool, generatedAt }
Effort = { id /*the lead's session id*/, name, server, machines: [name], startedAt, lastActivity,
  state: 'needs-you'|'stuck'|'moving'|'waiting', doing /*newest live headline*/, verdict: Verdict|null,
  sessions: [{server, id, name, status, closed, closedAt, parentId, depth, wait: {on, what}|null, verdict|null}],
  items: [{key, ref, title, stage, station, waitsOn}], needsYou: [Card], todo: [Card], todoCount, partial: bool, missing: [server] }
Verdict = { kind: 'legit'|'suspect'|'unknown', rule: 'R1'|'R2'|'R3'|'R6'|'R7'|'R9'|'check-in', text, at,
  // #588 - an R2 (lead is gone) verdict only: the session it is about and the remedies that fix it. A legit
  // orphan ("lead closed; runs on its own") offers take-over alone; the companion renders the verbs it knows.
  sessionId?, server?, actions?: [{ verb: 'take-over' /*PATCH /api/sessions/:id/parent {parentId:null}*/
                                    | 'hand-to-lead' /*the Move-under picker: PATCH .../parent {parentId}*/, label, consequence }] }
IdleItem = { key, ref, title, stage, station, cls: 'waits-test'|'not-started'|'stranded'|'finished', updatedAt }
```

**Who owns each field (read, never re-derived):** the tree is `lib/mc-tree.js` (`parentId` across servers, a
hand-off through `replaces`); items, stage and station are the subjects' (`buildView`, `lib/mc-stage.js`);
`needsYou` are the cards Answer now SHOWS for the tree's sessions: `GET /api/mc/now` and this route read ONE `mcBuildNow`
(`lib/mc-needs.js` `buildNow`, then `mcCardFaces`), so the same ids, a question carries its face, and a card held on
My to-do or put off by Later is in neither; `todo` is the tree's actions, the same cards My to-do lists (they make it
`needs-you`; the home shows them on My to-do only, the effort's page under To do - #584) and `todoCount` their number,
which an older app reads; `machines[].slots` is
each server's own `maxSessions` (`GET /api/machine`, cached 30 s, null when unread). The dispatcher is no effort.

**A wait's validity is the supervisor's, never MC's.** `verdict` is READ from the supervisor's state
(`supervisorStateNow`, the one function `GET /api/supervisor/state` also serves) and from the row's published
check-in word (`lib/check-in.js` `outcome`): R1 `waitState` (`resolved`/`gone` -> suspect with its `fact`;
`pending` -> legit with the wait's own words; `unknown` -> unknown; read only while the session still holds the wait the
supervisor judged: the same `wait.at` on its row, since the supervisor scans each minute and a session that resumed or
re-reported is not judged by the answer about its old wait), R2 `orphan`, every open case of R3/R6/R7/R9
(title from `CASE_TITLES`), and a check-in that came back `stuck`/`lost`/`interrupted`. The supervisor off, or this
server not the lease authority: every verdict is `null`.

**State and order** (from the whole tree): any card that is a real ask, or an action on My to-do -> `needs-you` (a
possible-ask or a maybe-answered card is listed but does not decide it); else any suspect verdict -> `stuck` (the effort's
`verdict` = the oldest suspect); else any live session `working` -> `moving`; else `waiting`. Order: needs-you
(oldest ask first, over the cards that decide it), stuck (oldest verdict first), moving (newest activity first), waiting (oldest wait first);
ties by the lead's id. Two leads on one line are two efforts.

**Fail CLOSED (#562).** A server that did not answer (`servers[].ok` false) makes `complete` false. A lead that
names a parent nobody lists, while incomplete, is `partial: true, missing: [server]` ("its lead may be on X"):
never called orphaned or gone. A verdict that rests on a session's ABSENCE (R1 `gone`, R2 `orphan`, an open R2 case)
is read as the supervisor states it: the supervisor judges an id's absence from the server it was last seen on, so it
says `unknown` where that server did not answer and `gone`/`orphan` for a session on a server that did, whatever other
peer is down (it is not re-blinded here by the cluster-wide `complete`).

**Not running** = every subject no effort carries, grouped by its line, a group's items sorted by `cls`
(`idleClassOf`, the one rule): `waits-test` (station Ready for test/Committed/Merged, or stage pr-open..merged;
the station outranks a session's own "done"), `not-started` (no stage, no session beyond a start binding),
`stranded` (station In Progress, a stage triage..fixing, or a session reported: someone began, nobody is on it),
`finished` (tracker closed, station Done, stage tested, or every session said done with no PR still open). Groups
are ordered by their best class. Tests: `tests/mc-efforts.spec.js` (pure), `tests/mc-efforts-routes.spec.js`.

### The companion's effort page (#561, #829)

`ai-terminal/lib/screens/mission_control/effort_screen.dart` renders one effort of this answer (opened from the
home through its mission); `McFeed` reads it beside `GET /api/mc/now` from the server that answered Now. A 404
(an authority older than the route), or a 200 with no `efforts` list, leaves no effort to show (a 404 is not
asked again for 5 minutes from the ask that got it, so a server upgraded since is picked up; a skipped poll never
slides that window); any other failed read keeps the last efforts. The app re-derives nothing: it shows the
served order, `state` and `verdict`. There is no separate list of efforts: the companion's one list is the home
(#829 removed the Running home and the Now screen behind it). An authority without `GET /api/mc/home` shows why
there is no home.

## Home (#589) - `lib/mc-home.js`, `GET /api/mc/home`

The ONE home: what the person works on, **project > mission > item**, with every card that waits on them placed
**once**, where it belongs, so it is read and answered in place. Authority only (`mcRefusal`), behind auth;
capability `mc-home` on `/api/version`. Additive: no existing route or field changes, except that a card about no
work item now carries its session's project (below).

```
{ projects: [Project], order: [cardId], machines, servers, complete, generatedAt }
Project = { id, name, owed, running, missions: [Mission], cards: [Card], todo: [Card], notRunning: [IdleGroup] }
Mission = Effort without needsYou/todo/items, + { project, owed, cards: [Card], todo: [Card],
          items: [Effort item + { cards: [Card], todo: [Card] }] }
```

**A projection, never a second rule.** The missions are the efforts (#561, the same `mcEffortsParts` compute as
`GET /api/mc/efforts`), the cards and to-dos are the ones Answer now and My to-do show (`mcBuildNow`), the projects
are `projectsView`'s (`other` = whatever no project claims). What is its own: WHERE things are shown.
- A **mission** is in the project most of its live sessions are in (`other` only when nothing else is); a tie goes to
  the lead's project.
- A **card** sits on the item it is about (`subjectKey`) when the mission carries that item, else on its mission; a card
  no running mission carries is on its own project. Every Answer-now card appears exactly once.
- `owed` counts the real debts (`owesAnswer`: a possible ask or a maybe-answered card is shown but not counted).
  Projects order: most owed, then most missions running, then configured order; `other` last; a project with nothing
  running, no card and nothing waiting to be started is left out. A project's `owed` counts the cards PLACED in it, so
  it can differ from `GET /api/mc/projects` counts (those count a wait through its items' projects only); the
  companion shows one or the other, never both side by side. `order` is the owed cards in screen order (project's own, then
  each mission's own, then its items'), for the "Waiting on you" bar.
- **Not running** groups go under their line's project.

**A card's project (#589).** A card's project is its work item's (`subj.project`); a card about no item takes its
session's own project (`lib/mc-subjects.js` `buildView` `sessionProjects`: the same `projectOfNode` subjects are
counted by - binding, repo, folder). Measured on the live cluster 2026-11-29: 9 of 11 cards had no project; with the
fallback, 0. Tests: `tests/mc-home.spec.js` (pure), `tests/mc-home-routes.spec.js`.

### Now (#662) - `now` in `GET /api/mc/home`

The companion's home is a minimal view of the current work load: the cards first (flat, in `order`), then ONE row
per live work item, then everything else folded into one line. Additive: `now` sits beside `projects`; an older
server sends none and the companion says it is too old to list the work in progress.

```
now = { rows: [Row], counts: { owed, rows, stuck }, rest: { finished, waitsTest, notStarted, stranded, closedSessions } }
Row = { key|null, ref, title, doing, stage, station, session: { id, name, server, status, waitOn, stuck } | null,
        mission: { id, name, project }, pill }
```

- A **row** is a live item of a mission (`lib/mc-efforts.js` `itemsOf`: `live`, its `doing` line, its holder
  session). A live mission that holds no live item is ONE row of its own (`key` null; the companion titles it with
  the mission's name), so nothing running is hidden.
- **The pill** is the server's (`pillOf`, the one rule): `you` (a card owed on the item, or its holder waits on the
  person) beats `stuck` (the holder's verdict is suspect, or the item is reported blocked), which beats the item's
  stage (`triage`..`tested`); with no stage, `working` or `waiting` by the holder's status. The companion maps a
  pill to a label and colour only, and shows an unknown pill as sent.
- `counts.owed` is `order.length`; `rest` counts the not-running items by class (`idle`) and the closed sessions of
  the live missions. An item of a running mission that only its CLOSED sessions held (a child that finished and
  closed) is no row: it joins its project's `notRunning` by its line and class (`idleClassOf`), so it is counted
  and listed with the rest, never lost; an item a live session holds anywhere is never folded. The 60-item cap per
  mission keeps the live items first. Tests: `tests/mc-home.spec.js` "#662 now".

## Sessions home (#603) - `lib/mc-sessions-home.js`, `GET /api/mc/sessions`

The session list as the home, built beside the #589 home until it is finished. Every session the person started is
a **row** (a mission when it opened others, a single session when it did not); what waits for the person is listed
above, each card with the **chain** it came down. Authority only (`mcRefusal`), behind auth; capability `mc-sessions`.

```
{ waiting: [Card], waitingCount, rows: [Row], machines, servers, complete, generatedAt }
Card = Answer-now card + { mission: {id, name, server}, chain: [{id, name, depth}], owed,
       item: {key, ref, title, type, url, under: {key, ref, title, type, count} | null} | null }
Row  = { id, name, server, machines, state, single, status, doing, verdict, startedAt, lastActivity, partial,
         waitsYou: {count, depth, sessionId, sessionName, what} | null,
         item: {key, ref, title, type, url} | null, suggest: <same> | null,
         open: [{stage, count}], openTotal, finished: {total, merged, tested, done},
         kids: [{id, name, server, status, depth, parentId, wait, verdict}], closedCount }
```

**A projection, never a second rule.** The rows are the efforts (#561, the same `mcEffortsParts` compute as
`GET /api/mc/efforts`, so the order is theirs: needs you, stuck, moving, waiting); the cards are each effort's
`needsYou` and `todo`; an item's stage and tracker details are the view's subjects and `metaByKey`. What is its own:
- **Finished items are counted, not listed** (owner, 2026-12-02): stage `tested`, stage `merged` or station Merged,
  or finished by `idleClassOf` (tracker closed/Done, every session said done). The rest count under their stage
  (`OPEN_ORDER`: in review first; no stage = `to-start`). Counts cover EVERY subject a member session is on (closed
  members included), not the 60 an effort lists.
- **A card's chain** is the path from the lead down to its session through `parentId` inside the effort (lead
  excluded, each id once). `item.under` is the item's tracker parent and how many items the view knows under it.
- **`waitsYou`** names the session of the row's oldest owed card and its generation (`depth`: 0 the lead, 1 a child,
  2 a grandchild). `waitingCount` counts the real debts (`owesAnswer`); a maybe-answered card is listed after them.
- **The tracker item.** `item` is the one the person attached (`POST /api/mc/sessions/:id/attach {ref}`, `{ref: null}`
  detaches; `:id` must lead a running mission, `ref` must be `ado:N` or `owner/repo#N`; it follows the lead through hand-offs,
  `spawn.replaces`, and a detach clears the older sessions' one too, #917), kept in `lib/mc-state.js`
  `attached` for 90 days, and its tracker details are read like a reported item's. Without one, `suggest` offers the
  first tracker item the lead itself reported (one Attach click). Open counts still cover the items the mission's
  sessions report; counting every item UNDER an attached Feature/Epic (ones no session touched) needs a tracker
  children read and is a follow-up.

Tests: `tests/mc-sessions-home.spec.js` (pure, and the store), `tests/mc-sessions-home-routes.spec.js`.

## Work board (#567, step 1: read-only) - `lib/mc-board.js`, `GET /api/mc/board`

Current work in columns plus the next candidates per source: **Candidates | In progress | PR / in review | Committed / merged |
Ready for test**. Authority only (`mcRefusal`), behind auth; capability `mc-board` on `/api/version` (an older authority 404s
it: the companion then says the server has no board yet). Additive: no existing route changes. `?refresh=1` re-reads the
candidate sources (any other `refresh` value is a 400).
**Not in step 1** (the issue's step 2): the Queued column, Start buttons, any write, auto-start. Nothing here writes
anywhere - not to a tracker, not to Mission Control's state.

```
{ columns: [{id: 'in-progress'|'pr-review'|'committed-merged'|'ready-for-test', count, more, cards: [Card]}],
  candidates: [{source: Source, state: 'ok'|'stale'|'loading'|'error'|'not-wired', why, fetchedAt, total, more, hidden, cards: [Card]}],
  complete: bool, generatedAt, refreshedAt }
Source = {id, kind: 'github'|'ado'|'bug-hunter', name, project: {id, name}|null, own, dispatcher}
Card = {key, ref, title, url, source: {kind: 'ado'|'github'|'other', name}, project /*name*/, station /*ADO state, or the tracker state of a candidate*/,
  stage, since /*when it entered its column, ms, or null*/, live /*a session is on it*/,
  badge: {kind: 'you'|'suspect'|'unknown'|'legit'|'none', text, rule, at}, sessions: [{server, id, name, status}], line: {id, name}|null,
  + on a candidate: type, priority, severity, handsOff}
```

**Which column** = `columnOf` in `lib/mc-board.js`, a MAPPING over evidence others own - it adds no stage rule. Furthest evidence wins:
finished work (tracker closed, ADO Done, stage tested, every session said done: `idleClassOf`) is off the board; ADO station
Ready for test -> Ready for test, Committed -> Committed / merged (the station is the authority, as `lib/mc-stage.js` reads it);
else the stage: merged (an ADO Merged item's too) -> Committed / merged, pr-open / in-review -> PR / in review (an ADO Parked item
included: held on a feature branch); else a live session on it, or work begun with nobody on it (`idleClassOf` = stranded: ADO In
Progress, a stage triage..fixing, a session reported) -> In progress (`live: false` says nobody is on it). A start binding no
session ever reported on is no card: its tracker lists it as a candidate. The column's cards are ordered by what needs the person
(you, suspect, unknown, legit, none), then the oldest in the column; at most 100 per column (`more` says how many were left out).

**The wait badge is the efforts view's, never worked out here.** The board and `GET /api/mc/efforts` share ONE compute
(`mcEffortsFor`: one tree, one verdict set). `you` = a card that owes the person an answer on THIS item (`owesAnswer` in
`lib/mc-efforts.js`, the rule the effort's state uses: a possible-ask or a maybe-answered card is not one); otherwise the
supervisor's verdict on the item's live sessions: the oldest `suspect`, else `legit` (a valid wait), else `unknown`; else
`none` (also for an item with no live session, and everywhere the supervisor is off or this is not the lease authority).
`complete: false` (a server did not answer) is passed through: a card that shows no session may have one there.

**Age in the column** (`since`) follows what decided the column. Where the ADO **station** did (Ready for test; Committed) it is the
work item's own state change (Meta `stateAt`, `Microsoft.VSTS.Common.StateChangeDate`), then the reported step, then the first time
the tracker was seen to prove the stage. Where the **stage** did (In progress, PR / in review, a merged PR) the station's change
time says nothing about it - an item In Progress for a month whose PR opened yesterday is a day old in PR / in review - so: the time
a session reported the stage, then the first time the tracker was seen to prove it. A close time is never an age (a closed item is
off the board). A candidate: when it was filed (the bug hunter's: when it was queued). Unknown is `null` (the companion shows no age),
never a guess.

**Candidates** - a cheap tracker query, no model, per source, the next `mc.board.perSource` (10):
- the server's own GitHub repo (from its checkout's `origin`) and `mc.board.repos`: open issues (pull requests dropped);
- each configured project (`projects[]`): `match.repos` open issues; `match.adoProjects` a WIQL query for the states
  `mc.board.adoStates` (default Approved + Reopen: AM8's "go decision" and "QA sent it back") and types `mc.board.adoTypes`
  (Bug, Product Backlog Item, Task), tracker-ordered by priority, severity, oldest;
- the **bug hunter** (ONE source): its own dispatcher's queue, READ - `run.json` `queue` in its run folder (`lib/mc-bughunter.js`;
  every folder in `mc.board.bugHunter.runDirs`, plus the NEWEST run under `mc.board.bugHunter.roots`, default `C:\temp\bh-orch` on
  Windows - an orchestrator leaves one dated folder per run, and the older ones are history), in the dispatcher's order with the newest
  run first (an item queued in two runs is listed once, as the newest has it), hands-off entries marked; titles come from the item
  reader (the first 20 entries; every entry is still claimed). A folder this server cannot read (the orchestrator runs elsewhere,
  nothing configured) is **not wired yet** with why - never a guess. The folders are found and read with ASYNC `fs.promises`, inside
  the source's own cached read: an offline share stalls that one read (a poll waits at most the cold wait), never the server.
Ranking of a tracker list: priority, then severity, then oldest; ties keep the tracker's order; a dispatcher's list is never
re-ranked. **An item appears once:** one with a card in a column or a live session is not a candidate (`hidden` counts them out),
and the bug hunter's queue claims its items from the tracker lists (its dispatcher owns them).
A GitHub repo with more than 100 open issues lists the OLDEST 100 (`more: true` says so; the tracker's order, not a ranking of the rest).
All of it goes through the SAME tracker client as a work item's details (`lib/tracker-meta.js`: one fetcher, one GitHub token, one
ADO PAT and org - the list readers `listGithubIssues` / `listAdoWorkItems`; `fetchJson` gained an optional POST for WIQL). A project
or state name goes into WIQL only if it is plain (`WIQL_NAME_RE`: no quote or bracket), and run folders come from the server's
config, never a request.

**Refresh** (`lib/mc-candidates.js`): one in-memory entry per source, fresh for `mc.board.refreshMin` minutes (default 10; the
bug hunter's 1), then served stale while ONE read runs behind it; `?refresh=1` re-reads now, at most once per 20 s per source, and the REPLY carries
what it read (it waits for the read, at most the same 3 s - a slower source answers on the next poll); a
failed read keeps the last list (`state: 'stale'`, `why` in the tracker's words) and is not retried for a minute; a source that
has never answered is `loading` (a poll waits at most 3 s for it) or `error`; a read that finds nothing to read answers
`not-wired` (kept for the refresh time). `refreshedAt` is the latest successful read.

Tests: `tests/mc-board.spec.js` (the columns, the badge, the age, the order, the candidates' exclusions and ranking),
`tests/mc-candidates.spec.js` (config, sources, the cache, the run folder), `tests/mc-tracker-meta.spec.js` (the list readers,
`stateAt`), `tests/mc-board-routes.spec.js` (the real server against a fake tracker, the source gate). Each gate was mutated once.

### The companion's Board tab (#567)

`ai-terminal/lib/screens/mission_control/board_view.dart` renders this answer; `McBoardFeed`
(`lib/services/mc_board_feed.dart`) reads it from the server that answered Now (`McFeed.servedBy`, the authority)
every 30 s while the tab is on screen, and the Refresh button (and a pull on a list) asks for `?refresh=1`.
The tab is **Board**, beside Now: in the desktop side nav (Now, Board, Sessions, Machines; since #1034 Machines is Resources) and the phone's bottom bar
(Now, Board, Ask, Machines). Desktop: five columns side by side (sideways scroll under 270 px each); phone: one swipeable
page per column, its count on the tab. A card shows the ref and title, then chips: source (`Contoso · ADO`, or the repo), project, state
(the ADO station, else the stage), the age (`2 d in column`; a candidate `3 d old`; nothing when the server does not know it) and the wait
badge (`on you`, `valid wait`, `suspect wait`; none shows none), and who is on it. A tap opens the card's live session, else
the item's page over the home (Back returns to the Board); a candidate opens a sheet with its type, priority, state and an **Open in
tracker** link (http/https only). A server that answers 404 shows "This server has no board yet" and is not asked again for 5 minutes
(the window belongs to that server: a different authority is asked at once; Refresh always asks, also when it was queued behind a read);
Mission Control's feed finding its server asks for a board at most once per poll interval; a failed read keeps the last board with a note saying why it is old; another server's board is never kept.
`complete: false` is said ("a machine did not answer"). Tests: `ai-terminal/test/mc_board_test.dart`.
