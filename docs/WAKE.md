# Wake a coordinating routine (#1046)

The server tells one [Claude Code routine](https://code.claude.com/docs/en/routines) per project when a session
finishes with a result, gets stuck, or has a question for the owner. Plain code on state the server already holds; no
model decides anything. **Off by default, and dry until you say otherwise.** Every fire is a paid run.

## What wakes

| class | what | told once per |
|---|---|---|
| result | an item of a top-level session newly has a pull request, is committed / ready for test, or is merged / done; a session given its task by a start or message request reports `done` | item and stage; the request |
| stuck | past its own `checkBy`, hung turn, dead agent, lead gone, quiet for hours with unfinished work | session, until it does something |
| question | a reported `you` wait, a standing question, a question or permission prompt on screen; only after it stood 5 minutes | folder and wording, again a day after it went |

Never: a plain idle turn, a wait on a build, tests or a child, a hand-off, a service session (a coordinator must not
wake itself), a probe, the supervisor's own session. A child with a live lead reports no result and is not reported as
stuck; its question for the owner is sent, because it is put to the owner and not to the lead.

## Delivery

- Grouped: the first event of a project opens a 10 minute window, then one POST with everything.
- At most 8 a day per project (Israel days). What is over the cap rides the next one.
- Held 22:00-08:00 Israel time, from Friday 14:00 to Saturday 20:00, and whenever the server's quiet hours hold.
- With `account` set and that account over `maxWeekPct` of its week: questions only; the rest waits. The figure comes
  from the status line of any machine running on that account. With no such machine there is no figure and the rule is
  off.
- Held or capped events are dropped after 3 days, and so is an answered question or a stuck session that moved on.
- A POST that surely started nothing (no connection, 429, 503, 529) is tried twice more, then kept for a later group
  after a pause of 30 minutes, growing to 6 hours; a refusal (another 4xx) is kept the same way without the two tries.
  An unknown outcome (a timeout, any other 5xx) is **not** sent again: the endpoint has no idempotency key, so a retry
  could start a second paid run.
- The message is under 1500 characters: per session its name, short id, machine, model, state, what happened, items,
  headline and TL;DR, then `wt_sessions since=...`. Credential shapes are removed. No transcript.

## Where it runs

On the cluster's lease authority only, after each supervisor scan (so `supervisor.enabled` must not be `false`, and
servers in `supervisor.exclude` are not watched). It reads; it types into nothing and changes no session. A usage freeze
stops it. State: `handoffs/wake-state.json`. Log: `handoffs/wake-log.jsonl` (`fire` / `dry-fire`).

When watching starts (or after more than 3 days without it) the results and stuck sessions already there count as
history; open questions are sent.

## Switching it on for one project

On the authority server:

1. In claude.ai, create the routine and add an **API** trigger. Its prompt must say to act on the fired text: a routine
   receives it as untrusted data otherwise. Note the trigger id (`trig_...`) and copy the token (shown once).
2. Store the token outside the repo, readable by your user only. The token goes on standard input:

   ```powershell
   Get-Clipboard | node scripts/wake-token.js web-terminal
   ```

3. In `config.json` (re-read every few seconds, no restart):

   ```json
   "wake": {
     "enabled": true,
     "dryRun": true,
     "account": "<part of the billed account's email>",
     "projects": { "web-terminal": { "trigger": "trig_...", "tokenFile": "web-terminal" } }
   }
   ```

   A project key is a `projects[].id`, `other`, or a folder path (which wins over the id).
4. Read `handoffs/wake-log.jsonl` for a day. Then set `"dryRun": false` (or `"dryRun": false` inside that one project).

| key | default | |
|---|---|---|
| `enabled` | `false` | |
| `dryRun` | `true` | a project's own `dryRun` overrides it |
| `groupMin` | 10 | |
| `perDay` | 8 | per project |
| `questionMin` | 5 | |
| `account`, `maxWeekPct` | none, 80 | |

## What would it have sent

```
node scripts/wake-replay.js --days 7 [--also <folder with another machine's logs>] [--without a]
```

## `wt_sessions since`

`GET /api/cluster/sessions?since=<cursor or ISO time>` adds `since: {cursor, changed: [ids], gone: [{id, server}]}`;
the agent tool `wt_sessions` takes `since` and lists only those rows. Start with `since: "0"`. "State" is the status,
the wait, the items, the headline, the questions, the reason and a hand-off, not output or tokens. The server that
answers keeps this in memory: after its restart the next look answers everything once.
