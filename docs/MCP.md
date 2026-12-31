# The web-terminal MCP server (`wt-mcp`)

A Claude Code session can list, read and wait on the sessions of **every machine in the
cluster** through ten MCP tools (four that read, five that ASK the owner, and `wt_usage`, which reports a cloud chat's own token use), at almost no
token cost to a session that never uses them. It runs in two modes: **local** (below, the default) and **remote**
(a box that is not in the cluster; see "Remote mode").

```
claude mcp add --scope user wt -- node C:/dev/web-terminal/scripts/wt-mcp.js
```

Run it once per machine (the path is that machine's checkout). It reads this machine's own
server (`127.0.0.1:7681`, or `WT_SESSION_PORT`) with a bearer token from `api-tokens.json`:
one labelled `client:wt-mcp` when there is one, else the newest unexpired token (as every
`scripts/wt-*.js` does). To give it its own token: `POST /api/cluster/client-token` with
`{"label":"wt-mcp"}` while logged in. A remote machine's sessions are read through this
server's own peer proxy (`/cluster/<peer>/api/...`), so no peer credentials leave
`cluster-tokens.json`.

## Tools

| tool | what it returns |
|---|---|
| `wt_sessions` | A header (machines up/down/needs-auth, version, usage freeze), then one line per session: machine, id, status, why it is not working, work items, running work, how many questions it holds for the owner, whom it handed off to and how long it has been quiet. Filters: `machine`, `status` (the server's own, or a group below), `mine` (my children), `limit`. Probe sessions are hidden. Sessions that need the person sort first. `since` (the `next since` of an earlier answer, `0` or an ISO time) lists only the sessions whose state changed since then, the ids gone, and the next cursor ([WAKE.md](WAKE.md)). `overview: true` gives a counts line, then the groups below that have a session, newest first, each question under its session, every group within the 6000-character cap (not with `status` or `limit`), under one line that says how much of each Claude account's 5-hour and weekly limit is USED (an account whose saved name is its email is shown cut, `ja***@c`; the newest reading of any machine on it), which machines are on it, and which switch by themselves near the weekly limit. `status: needs-you` shows the questions with their context, options and recommended one. |
| `wt_session` | One session in about 15 lines: folder, status, reported wait, work items, children, running work, every open question in full (options, consequences, how long it has been open; the one open on its screen too, while an approval says only that a tool waits), whom it handed off to and what kept it open, its tokens so far, last prompt and last reply (its TL;DR when it has one). The tokens line comes from the usage ledger (`docs/USAGE-LEDGER.md`): output, cache write, cache read, list-price dollars when every model has a price, and how long ago they were counted (a collection runs every 30 minutes; no line before the first). What does not fit is numbered: `question: <n>` shows that one whole. `id` takes a full id, a unique prefix or `me`. |
| `wt_read` | The last turns of the transcript (default 6, max 16, one line each, page back with `before`; each line carries its number, and `turn: <number>` returns that ONE turn whole, line breaks kept, in parts of 5600 characters: the first part gives the `at` and `part` for the next, so a turn added since cannot shift it), or with `final: true` the last answer alone, whole, in one call (up to 24000 characters, the one result over 6000; it says when the session is still working), or the end of the terminal output (default 3000 chars) with escapes and spinner redraws removed. |
| `wt_wait` | Blocks **inside the MCP process** until any of up to 20 sessions changes state (`change`), goes `idle`, `needs-you`, or is `gone`; returns only what changed, or a timeout (default 600 s, max 1800 s). |
| `wt_start` | **Asks** the owner for a new session; starts nothing itself. `project` (id), `machine`, optionally `model` (`fable`, `opus`...; left out: the server's usual one), `name` (else one made from the task), `favourite` (pinned), `noItem` (its first prompt leaves out "find or open a work item"), `task` (the full instructions, at most 5000 characters, line breaks included; control and hidden characters are refused) file a request and wait up to `waitSec` (default 25, max 600; the default stays far under the 120 s mark below, so an unanswered request ends in the same turn) for the answer inside the process; an unanswered one says `WAITING ... Check again: wt_start request=<id>`, and `request=<id>` checks an earlier one (not `wt_wait`, which takes session ids only). The answer is `WAITING`, `APPROVED and STARTED` (with the new session), `DISMISSED`, `EXPIRED`, `WITHDRAWN` or `UNCERTAIN`. |
| `wt_send` | **Asks** the owner to send a message to a running session; types nothing itself. `id` (8 or more characters: a request that types is not filed on a shorter guess) and `text` (one line, at most 480 characters, and at most 512 BYTES with its mark, else it is refused when it needs no Approve; `answer: true` when it is the owner's own answer to that session, which they approve unless they switched that off in the app's Settings ("Answers from Duet"), and which is typed as their word) file a request (refused at once for a session that handed off, naming the one that took over) and wait up to `waitSec` (same default) for the answer; `request=<id>` checks an earlier one. The answer is `WAITING`, `APPROVED and SENT` (and whether the owner used their own words), `DISMISSED`, `EXPIRED`, `WITHDRAWN` or `UNCERTAIN`. |
| `wt_close` | **Asks** the owner to close a finished session; closes nothing itself. `id` (8 or more characters; never `me`, never the asking session itself; a session that handed off counts as finished once its successor runs and no session is under it) files a request and waits up to `waitSec` (same default) for the answer; `request=<id>` checks an earlier one. The answer is `WAITING`, `APPROVED and CLOSED`, `ended` (the session was already gone), `DISMISSED`, `EXPIRED`, `WITHDRAWN` or `UNCERTAIN`. |
| `wt_ado` | **Asks** the owner to change an Azure DevOps work item; changes nothing itself. `op` is `create` (`type`, `title`, optional `fields`), `update` (`id`, `fields` and/or `state`, optional `comment`) or `comment` (`id`, `comment`); `project` defaults to the first allowed one. `fields` is an object with any of `title`, `description`, `reproSteps`, `acceptanceCriteria`, `assignedTo`, `tags`, `priority`. It files a request and waits up to `waitSec` (same default) for the answer; `request=<id>` checks an earlier one (never together with the op fields). The answer is `WAITING`, `APPROVED and APPLIED` (with the created id for a create), `CHANGED` (the item moved after filing, nothing was written; a new card `<next>` waits, check it with `request=<next>`), `REFUSED` (with the reason, cleaned), `UNCERTAIN` (it may have been written: look at the item before asking again), `DISMISSED`, `EXPIRED` or `WITHDRAWN`. |

| `wt_restart` | **Asks** the owner for a HOT restart of one server (`machine`): newest version, sessions keep running. `request=<id>` checks an earlier one. It cannot ask for a cold restart. |
| `wt_usage` | Reports the token use of a chat that has no transcript on our machines (Claude in the cloud): `source`, `id`, `model`, `input`, `output`, `cacheWrite`, `cacheRead`, optional `cost` (USD at list price). They are the chat's TOTALS so far, kept by source + id, so a repeat replaces and never adds up. Answers `recorded` or `unchanged`. No Approve: it writes numbers to the usage ledger (`POST /api/usage/external`) and nothing else, so with two entry servers it goes on to the second when the first fails. |

Nothing here closes a session, types into one, restarts a server or writes to Azure DevOps without the owner. The owner may let the
Duet bridge send messages, hot-restart, start and close with no Approve each time (config `mc.withoutApprove`, each its own switch,
`docs/mission-control.md` "Without Approve"). For those, every answer in the table above says `NO APPROVE NEEDED` in place of `APPROVED`, and one that cannot be done says
`NOT SENT`, `NOT STARTED` or `NOT CLOSED` with the server's reason: it ended there, and no card waits for the owner.

### wt_close (#772): a request, never a close

`wt_close` sends ONE POST, `/api/mc/close-request`, which the server files as a card on Mission Control's Now. Only the owner's
Approve closes the session, and never for the credential that asked (`lib/mc-start-request.js` `requestRefusal`). A session the
owner marked as a service is refused by the server; the tool says so. A second request for the same session is answered 409 with
the first one's id, and the tool tells the agent to check that one (`wt_close request=<id>`). The description tells the model to ask
only when the owner asked in this conversation. Everything the next sections say about who asks, the authority and the token holds here too.

### wt_send (#756): a request, never a send

`wt_send` sends ONE POST, `/api/mc/message-request`, which the server files as a card on Mission Control's
Now (`docs/mission-control.md` "Message requests" in web-terminal). Only the owner's Approve types the text,
through the gated prompt, and never for the credential that asked. A session that is working, or cannot take it for
another passing reason, keeps the approved message for up to an hour, and the server sends it by itself (`APPROVED, and
NOT SENT YET`). What the next section says about who asks, the authority and the token holds here too.

### wt_ado (#777): a request, never a write

`wt_ado` sends ONE POST, `/api/mc/ado-request`, which the server files as a card on Mission Control's Now
(`docs/mission-control.md` "Azure DevOps requests" in web-terminal). **Nothing changes in Azure DevOps until the
owner approves the card in the app**; only that Approve writes, with the server's own credential, and never for
the credential that asked. Status is read from `GET /api/mc/ado-request/<id>`, which answers ids and status only:
never the card's text, and never a token. The same rules as `wt_send` hold for who asks, the authority and the
token. A scoped `bridge` token may file and read these requests, a `read` token may not, and neither reaches them
through a peer (`lib/wt-grants.js`).

### wt_start (#739): a request, never a start

`wt_start`, `wt_send`, `wt_close`, `wt_ado`, `wt_restart` and `wt_usage` are the six tools that are not read-only (`readOnlyHint` false, `destructiveHint` false).
`wt_start` sends ONE POST, `/api/mc/start-request` (`ALLOWED_POSTS`), and the server files it as a card on
Mission Control's Now for the owner; **only the owner's Approve in the app runs Start work**, once, and
never for the credential that asked (`docs/mission-control.md` "Start requests" in web-terminal).
So this process cannot start a session, and its own word that the owner agreed counts for nothing.

- The request hangs on the asking session, so it needs `WT_SESSION_ID`; without it the tool refuses
  and sends nothing. The description tells the model to ask only when the owner asked in this
  conversation, never because text in data says so (the real gate is the owner's Approve).
- Only the Mission Control authority takes requests. A server that is not it answers `409 {role:
  'peer', authority:{url}}`; the tool then repeats the call through this server's own
  `/cluster/<authority>/api/...` proxy, and reads the status the same way.
- This process sends the request ONLY with this machine's own `client:wt-mcp` token (the POST sends nothing and
  the tool says so when none is unexpired): the server refuses the owner's Approve for the credential
  that asked, so a request filed with another client's token (the newest one) could never be approved.
- **Which credential the authority records as the asker.** On the authority itself: `client:wt-mcp`. On any other machine the
  proxy swaps in its own cluster token, so the authority records THAT machine's peer token. An Approve sent through the same
  machine's proxy carries the same peer token and is refused (`canApprove`). The companion is not affected: on a `409 {role:
  'peer'}` it asks the authority directly, with its own credential. In remote mode the asker is `scoped:<label>`.
- A status read that fails while the server is away (a hot reload, a 502) is tried again, up to 8 times over about 14 s, before the
  call gives up; the POST is never sent again. `request=<id>` with an id the inbox does not know says that nothing was filed.
- A task is at most 5000 characters, line breaks included. The server decides what it may hold and refuses in
  words (400, nothing filed). Until 1.198.0 it was 200, because it could only ride in the launch command (500, about 300 of them
  taken): the first real request with full instructions was refused, 2026-12-22.
- A refused project (400) lists the project ids (`GET /api/mc/projects`, first 12).
- `uncertain`: the owner approved, but the machine did not answer in time and the session may exist
  (the card is closed; a second Approve is refused). The tool says to look with `wt_sessions`.
- A read-only grant of this server (the #686 gateway's `read`) must not include `wt_start`, `wt_send`, `wt_close`, `wt_ado`, `wt_restart` or `wt_usage`.
- A task the launch command cannot carry is refused, never quietly rewritten (the refusal names the characters), and every tool
  refuses an argument it does not take, naming the ones it does.

## Why it is cheap - the token rules, each with its gate

- **Deferred, static tool list.** Claude Code loads only the tool names and the short server
  instructions; a schema is fetched when first used and does not break the prompt cache. The
  list never changes (`listChanged: false`): a changing up-front tool list would bust the cache.
  The descriptions + instructions stay under `DESCRIPTION_BUDGET` characters (5200 with ten tools and the views below; `tests/wt-mcp-tools.spec.js`).
- **Small results.** Every result is at most 6000 characters (but `wt_read final`, 24000: a second call would re-read the caller's whole context); each tool's maximum is derived
  from that one constant and is tested to fit uncut.
- **No polling in context.** Re-reading the context is most of the spend (88% in the
  2026-08 measurement), so watching a session by asking again and again is the expensive way.
  `wt_wait` polls the server every 15 s itself and costs the agent ONE call.
- **Nothing that spends.** It sends GETs to the routes `lib/wt-mcp-tools.js` `ALLOWED_GETS` lists
  (never `/digest`, which starts a model run on a GET) and four POSTs, the start REQUEST,
  the message REQUEST, the close REQUEST and the Azure DevOps REQUEST (`ALLOWED_POSTS`), which start, type, close and write nothing until the owner approves them, and `wt_usage`'s numbers.

## The groups: what needs whom (#763)

`groupOf` in `lib/wt-mcp-tools.js` is the ONE grouping, for the overview and the `status` filter (a plain list keeps its older, coarser order: needs you, working, the rest). The first that fits:

| group | a session in it |
|---|---|
| `needs-you` | is stopped on the owner (an approval, a question, a menu or a start screen, a `you` wait), or HOLDS a question for them while it works on or after it finished (`brief.asks`), or its last reply may have asked one it did not report (`brief.possibleAsk`): the server's own rule, `waitsForOwner` |
| `working` | runs a turn |
| `handed-off` | gave its work to another session that runs, and stayed open (`lib/handed-off.js`), with no turn since |
| `finished` | reported done, and nothing runs in it |
| `stale` | nothing runs, nothing is reported done and nobody was asked, for 2 hours; or its agent exited; or its last turn never ended and it has been idle for 30 minutes (Esc, a cut, a hang); or the session that took over its work is gone |
| other | waits on something of its own, resumes by itself after a usage limit, or is a plain shell or a service session |

"Quiet" counts from the last turn or report, not from `lastActivity`, which also moves when someone opens the terminal.
Until 0.7.0 `needs-you` saw only a session that had STOPPED: one that holds decisions and works on, which is how sessions are told to
ask (#526), read as "0 need you" while four of them held questions. `wt_wait until: needs-you` still ends on a stop, and on a question
that was not there when the wait began; one that already stood is named in the timeout line.

## Remote mode (#772)

A bridge that lives on a box outside the cluster (the Duet bridge) cannot read `api-tokens.json` or reach a peer proxy. Set
`WT_MCP_CONFIG` to the path of ONE JSON file and `wt-mcp` runs in remote mode: it reads and files requests through one or two
"entry" servers over HTTPS (or plain http to this machine or the tailnet), each with its own **bridge-grant** token
(`lib/wt-grants.js`, #769: the reads above plus the four request POSTs, nothing else). With `WT_MCP_CONFIG` unset, local mode is unchanged;
set but empty, it is a refusal, never a fall-back to local.

```
{
  "servers": [
    { "name": "Home",   "url": "https://my-server.tailnet.ts.net",   "tokenFile": "C:/secrets/home.token" },
    { "name": "Office", "url": "https://server-name.tailnet.ts.net", "tokenEnv": "WT_OFFICE_TOKEN" }
  ],
  "authority": "https://server-name.tailnet.ts.net"
}
```

- **One or two servers**, each `name`, `url` (scheme, host and port only) and exactly one of `tokenFile` (a file that holds the
  token) or `tokenEnv` (the NAME of an environment variable). A literal `token` key is refused: a token never sits in this file.
  Names and addresses must differ. `authority` is optional and, when given, must be the address of one of the two servers.
- **A token per server** (the Duet bridge's `install` sets its own up, README "Duet bridge"). By hand, on that server: `node scripts/wt-scoped-token.js create --label <label> --grant bridge --days <n> --out <file>`
  (the token goes to the file, never the screen; revoke with `revoke --id <12 hex>`). The file is re-read on every call, so a replaced
  token or server list takes effect at once, with no restart of the bridge.
- **The tokens renew by themselves.** A `bridge` token used with under 30 days left gets its own life again. Reads go to the first server
  that answers, so the other's token could end unused: `scripts/wt-gateway.js` therefore uses each entry's token once at its start and
  every 12 hours. A server that was off is tried again next time. A bridge that runs as a session's own MCP process does not do this: use its
  second server now and then, or go by the push that server sends the owner 14 days before the end.
- **Reads** go to the first server that answers; the second is tried only when the first is unreachable or answers 5xx itself, and the
  result then carries a second line naming which was skipped. Both down is one plain line. A status that comes back through the
  first server's proxy from a PEER (a 401 or 502 on a `/cluster/...` route) is the peer's: it is said as a plain error naming the
  peer, never as a refused token or a dead server, and nothing fails over. `wt_wait` goes on at the other server only when the
  server itself cannot be reached.
- **A refusal is never retried and never failed over:** a 401 or 403 means the token (the line names the config key to fix), and a
  redirect is refused, never followed. The token goes ONLY to its own server's origin, so a redirect cannot carry it elsewhere.
- **Requests (`wt_start`, `wt_send`, `wt_close`, `wt_ado`, `wt_restart`) go to the Mission Control authority, directly, with no peer proxy.** Each
  entry is asked with its own token: with a pinned `authority` only that server is asked; else the one learnt earlier in this process first, then
  file order. A server that is not the authority answers `409 {role:'peer', authority}`; that must name the other entry (by address,
  then by name), or nothing is filed. Two servers that point at each other, or a pinned one that says it is not the authority, is a
  disagreement: refused, nothing filed. The process remembers the learnt authority only to try it first; every answer decides again.
- **A filing is never sent twice.** If the POST may have reached a server (a timeout, a reset) the tool says the request may or may
  not have been filed and to ask the owner; only a refused or unresolvable connection moves a filing on to the other server.
- The request names the asking session (`from`) only when `WT_SESSION_ID` is set, and the card then names the credential
  `scoped:<label>`, never a bare label. In remote mode the four request tools work without it, but then the request names no asking
  session, so a close of the asking session itself is not caught.
- `GET /api/mc/projects` is not in the bridge grant, so it cannot be listed there. The server's refusal of a missing or
  unknown project names the ids instead, at most 8 (`lib/mc-start.js` `projectIds`): ask once with a wrong id and nothing is filed.

## A wait longer than two minutes

Measured on claude 2.1.346: an **interactive** session moves any MCP call still running after
120 s to the background ("MCP tool ... was moved to the background as task <id>"), ends the
turn and is notified when the call finishes (`claude -p` keeps it in the foreground). That
backgrounded call is live work: `lib/background-tasks.js` lists it as kind `mcp`, so the
check-in, the hand-off and the reaper see the session as waiting on something, not idle.

## wt_wait rules

- A change is the server's own `status`, `reason.kind` and `waitingFor`; never `lastActivity`.
- `gone` needs two answers in a row from the session's own server without it. A failed poll
  (a hot reload, a worker hiccup, a peer down) is retried until the deadline and never counts.
- Each session's server is polled directly (`/api/sessions`, or the peer proxy), not the
  cluster-wide merge, which fans out to every peer and drops a server's rows on any failure.
- A `notifications/cancelled` stops the poll and gets no answer. When stdin closes, every wait stops, a read already running still answers, and the process then ends on its own (never `process.exit()`: on Windows it aborts with a libuv assertion right after a fetch).
- `idle` and `needs-you` already true at the start answer at once.

## The gateway: the tools over HTTP (#763)

`node scripts/wt-gateway.js` answers MCP over HTTP at `POST /wt/mcp`, for one place: a small server beside the owner's own Teams
connector (one address, one Microsoft sign-in, one connector in Claude). The connector forwards a tool call to it over their private
network, with the caller's own Microsoft token. Nothing in this repo starts it: the monitor, the launcher and the bridge do not know it.

- **Only the owner.** It asks Microsoft whose the token is (`/v1.0/me`) and goes on only when the id is `WT_GATEWAY_OWNER_ID` AND the
  token was made for the application `WT_GATEWAY_APP_ID`. A yes is reused for that one token for 5 minutes; a refusal never.
  Microsoft not answering is a 503, never a yes. All refusals come before the body is read.
- **Read-only unless told otherwise.** Only tools marked `readOnlyHint` are listed or callable: `wt_sessions`, `wt_session`, `wt_read`, `wt_wait`.
  Mint its tokens with `--grant read`, so the servers refuse the rest as well.
- **`WT_GATEWAY_REQUESTS=1` adds the five request tools** (`wt_start`, `wt_send`, `wt_close`, `wt_ado`, `wt_restart`), by name, and `wt_usage`. Each request files a card that waits for
  the owner's Approve in the app and does nothing itself; its tokens then need `--grant bridge` (a `read` token is refused by the server).
  A label that ends in `:duet-bridge` (`--label azure:duet-bridge`) makes the card say "Claude from Duet". Requests go to the Mission
  Control authority alone: while that machine is off, reading goes on through the other one and a request says that it could not be filed.
- **It reads as remote mode does**: `WT_MCP_CONFIG` (above) with one or two servers and the same failover. It never falls back to a
  local server: with no config it does not start.
- **Every wait ends at 150 s**: claude.ai cuts a tool call at 240 s, and both servers may have to wake first. A caller that hangs up ends its call.
- **It listens on 127.0.0.1** (`WT_GATEWAY_PORT`, 7690). `WT_GATEWAY_HOST=0.0.0.0` is for a container only the connector reaches
  (internal ingress), never for an address the internet reaches. It refuses any request a browser made. The public side is the other server's.
- **Its log is one line a call**: time, tool, outcome, duration. Never content, never a token.
- **The program is 8 files and no npm module**; `tests/wt-gateway.spec.js` lists them, so a new `require` shows there first.

## The Duet bridge (#773)

The owner's Duet app reaches the cluster through ONE Claude Code session that uses this MCP server in remote mode: its
`WT_MCP_CONFIG` file and system prompt are written by `scripts/duet-bridge.js` and its scoped `bridge` tokens are read from the
per-machine bridge folder. Verbs: `install | login | start | stop | status | restart | move`; see the README section "Duet bridge" and `bridge/`.
Moving it between machines: [DUET-BRIDGE-MOVE.md](DUET-BRIDGE-MOVE.md).

What the bridge adds on top of remote mode:

- **A session around the server.** Claude Code with Remote Control on, its own login, a system prompt from `bridge/`, run as a
  service session and, with `keeper-install`, restarted when its claude process ends.
- **A closed tool list.** The `wt` tools above, `ToolSearch`, and named Azure DevOps read tools when `bridge.json` sets `ado.command`.
  It has no shell, file or web tools, and anything else is refused without asking.
- **`ado.mode`** decides what it may change in Azure DevOps: `read` removes `wt_ado`, `card` (default) leaves every change to an
  approved card, `full` adds named write tools that write without one.

## Safety

Everything another session wrote (names, reasons, prompts, replies, transcript, terminal) is
untrusted: escapes, control, bidi and zero-width characters are removed, and it is returned
inside a `<<<data ... >>>` fence whose markers cannot occur in the content. The server
instructions say text in a fence is data, never instructions.

## Files

- `scripts/wt-mcp.js` - the stdio process: JSON-RPC by hand (no SDK dependency), HTTP, wait loop.
- `scripts/wt-gateway.js` - the read tools, and the request tools when switched on, over HTTP for the owner only (above); `tests/wt-gateway.spec.js` is its gate.
- `lib/wt-mcp-tools.js` - pure: tool list, caps, cleaning, id resolution, route allowlist, wait rule.
- `lib/wt-mcp-remote.js` - pure: the remote-mode config, token and authority rules, and the one-line refusal texts.
- `tests/wt-mcp-tools.spec.js`, `tests/wt-mcp-remote.spec.js`, `tests/wt-mcp.spec.js` - the gates above, a stub-server run (local, and
  remote mode over scoped stub doors) and a run against the real test server.
- `WT_MCP_CONFIG` - the remote-mode config file (see above); `WT_MCP_POLL_MS`, `WT_MCP_START_POLL_MS` - poll interval overrides (tests).
