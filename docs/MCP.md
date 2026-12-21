# The web-terminal MCP server (`wt-mcp`)

A Claude Code session can list, read and wait on the sessions of **every machine in the
cluster** through seven MCP tools (four that read, three that ASK the owner: for a new session, to message one, or to change an Azure DevOps work item), at almost no
token cost to a session that never uses them.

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
| `wt_sessions` | A header (machines up/down/needs-auth, version, usage freeze), then one line per session: machine, id, status, why it is not working, work items, running work. Filters: `machine`, `status`, `mine` (my children), `limit`. Probe sessions are hidden. Sessions that need the person sort first. |
| `wt_session` | One session in about 15 lines: folder, status, reported wait, work items, children, running work, open asks, last prompt and last reply (its TL;DR when it has one). `id` takes a full id, a unique prefix or `me`. |
| `wt_read` | The last turns of the transcript (default 6, max 16, one line each, page back with `before`), or the end of the terminal output (default 3000 chars) with escapes and spinner redraws removed. |
| `wt_wait` | Blocks **inside the MCP process** until any of up to 20 sessions changes state (`change`), goes `idle`, `needs-you`, or is `gone`; returns only what changed, or a timeout (default 600 s, max 1800 s). |
| `wt_start` | **Asks** the owner for a new session; starts nothing. `project` (id), `machine`, `task` (plain words, at most 200 characters, no quotes, backticks or `$`) file a request and wait up to `waitSec` (default 100, max 600; the default stays under the 120 s mark below, so an unanswered request still ends in the same turn) for the answer inside the process; `request=<id>` checks an earlier one. The answer is `WAITING`, `APPROVED and STARTED` (with the new session), `DISMISSED`, `EXPIRED`, `WITHDRAWN` or `UNCERTAIN`. |
| `wt_send` | **Asks** the owner to send a message to a running session; types nothing. `id` and `text` (one line, at most 480 characters) file a request and wait up to `waitSec` (same default) for the answer; `request=<id>` checks an earlier one. The answer is `WAITING`, `APPROVED and SENT` (and whether the owner used their own words), `DISMISSED`, `EXPIRED`, `WITHDRAWN` or `UNCERTAIN`. |
| `wt_ado` | **Asks** the owner to change an Azure DevOps work item; changes nothing itself. `op` is `create` (`type`, `title`, optional `fields`), `update` (`id`, `fields` and/or `state`, optional `comment`) or `comment` (`id`, `comment`); `project` defaults to the first allowed one. `fields` is an object with any of `title`, `description`, `reproSteps`, `acceptanceCriteria`, `assignedTo`, `tags`, `priority`. It files a request and waits up to `waitSec` (same default) for the answer; `request=<id>` checks an earlier one (never together with the op fields). The answer is `WAITING`, `APPROVED and APPLIED` (with the created id for a create), `CHANGED` (the item moved after filing, nothing was written; a new card `<next>` waits, check it with `request=<next>`), `REFUSED` (with the reason, cleaned), `UNCERTAIN` (it may have been written: look at the item before asking again), `DISMISSED`, `EXPIRED` or `WITHDRAWN`. |

Nothing here closes a session, types into one, or writes to Azure DevOps without the owner.

### wt_send (#756): a request, never a send

`wt_send` sends ONE POST, `/api/mc/message-request`, which the server files as a card on Mission Control's
Now (`docs/mission-control.md` "Message requests" in web-terminal). Only the owner's Approve types the text,
through the gated prompt, and never for the credential that asked. A session that is working refuses the
Approve and the card stays. What the next section says about who asks, the authority and the token holds here too.

### wt_ado (#777): a request, never a write

`wt_ado` sends ONE POST, `/api/mc/ado-request`, which the server files as a card on Mission Control's Now
(`docs/mission-control.md` "Azure DevOps requests" in web-terminal). **Nothing changes in Azure DevOps until the
owner approves the card in the app**; only that Approve writes, with the server's own credential, and never for
the credential that asked. Status is read from `GET /api/mc/ado-request/<id>`, which answers ids and status only:
never the card's text, and never a token. The same rules as `wt_send` hold for who asks, the authority and the
token. A scoped `bridge` token may file and read these requests, a `read` token may not, and neither reaches them
through a peer (`lib/wt-grants.js`).

### wt_start (#739): a request, never a start

`wt_start`, `wt_send` and `wt_ado` are the three tools that are not read-only (`readOnlyHint` false, `destructiveHint` false).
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
- The request is filed ONLY with this machine's own `client:wt-mcp` token (the POST sends nothing and
  the tool says so when none is unexpired): the server refuses the owner's Approve for the credential
  that asked, so a request filed with another client's token (the newest one) could never be approved.
- A task is at most 200 characters: the server's limit is 500, but the launch command Start work types
  is capped at 500 and its fixed part takes about 200; a longer task is refused at filing (400).
- A refused project (400) lists the project ids (`GET /api/mc/projects`, first 12).
- `uncertain`: the owner approved, but the machine did not answer in time and the session may exist
  (the card is closed; a second Approve is refused). The tool says to look with `wt_sessions`.
- A read-only grant of this server (the #686 gateway's `read`) must not include `wt_start`, `wt_send` or `wt_ado`.

## Why it is cheap - the token rules, each with its gate

- **Deferred, static tool list.** Claude Code loads only the tool names and the short server
  instructions; a schema is fetched when first used and does not break the prompt cache. The
  list never changes (`listChanged: false`): a changing up-front tool list would bust the cache.
  The descriptions + instructions stay under `DESCRIPTION_BUDGET` characters (3800 with the seventh tool; `tests/wt-mcp-tools.spec.js`).
- **Small results.** Every result is at most 6000 characters; each tool's maximum is derived
  from that one constant and is tested to fit uncut.
- **No polling in context.** Re-reading the context is most of the spend (88% in the
  2026-08 measurement), so watching a session by asking again and again is the expensive way.
  `wt_wait` polls the server every 15 s itself and costs the agent ONE call.
- **Nothing that spends.** It sends GETs to the routes `lib/wt-mcp-tools.js` `ALLOWED_GETS` lists
  (never `/digest`, which starts a model run on a GET) and two POSTs, the start REQUEST
  and the message REQUEST (`ALLOWED_POSTS`), which start and type nothing until the owner approves them.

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

## Safety

Everything another session wrote (names, reasons, prompts, replies, transcript, terminal) is
untrusted: escapes, control, bidi and zero-width characters are removed, and it is returned
inside a `<<<data ... >>>` fence whose markers cannot occur in the content. The server
instructions say text in a fence is data, never instructions.

## Files

- `scripts/wt-mcp.js` - the stdio process: JSON-RPC by hand (no SDK dependency), HTTP, wait loop.
- `lib/wt-mcp-tools.js` - pure: tool list, caps, cleaning, id resolution, route allowlist, wait rule.
- `tests/wt-mcp-tools.spec.js`, `tests/wt-mcp.spec.js` - the gates above, a stub-server run and
  a run against the real test server.
- `WT_MCP_POLL_MS`, `WT_MCP_START_POLL_MS` - poll interval overrides (tests).
