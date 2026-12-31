# The bug-hunt dispatcher (#1021, step 2)

A bug hunt is run by one long-lived manager session. Every event wakes it, and each wake re-reads its whole context to do what is
mostly a fixed rule: which item is next, where a worker slot is free, start, follow, pass the fix to the session that lands it, close.
This script does those steps from data the server already holds. It asks a model only for a real decision, as one small fresh call.

**It is off unless `config.json` says otherwise.** Turning it on is the owner's decision.

## The switch

`bugDispatch.mode` in `config.json` of the machine that holds the leases (`leases.authority`). It is read live: no restart.

| mode | what it does |
|---|---|
| absent, `off`, unknown | nothing: no read, no file, no request |
| `dry` | reads the facts and writes what it would do to its log. No session is started or closed, nothing is typed, no model is called |
| `on` | does it |

A config that does not read whole is off, and `node scripts/bug-dispatch.js status` says why. **Before `on`, the manager session must
stop starting and closing workers itself**, or two of them do the same work.

```jsonc
"bugDispatch": {
  "mode": "dry",
  "everyMin": 5,                      // a look every 5 minutes
  "maxWorkers": 2,                    // workers at work at the same time, over all machines
  "runs": [{ "server": "Box", "dir": "C:\\runs\\one", "slots": ["slot-1"] }],      // the bug hunter's run folders
  "queue": { "server": "Box", "file": "C:\\notes\\state.md", "section": "ORDERED LIST" },
  "qa": { "project": "Demo", "people": ["Q One"], "days": 7 },                     // their new bugs go first
  "handsOff": [], "noStartOn": ["Box2"],
  "otherBase": ["NG"],                // a word that means "needs another branch": the manager's
  "pace": { "<account>": { "from": "<time>", "pct": 2, "perHour": 0.7, "margin": 1, "caps": [{ "until": "<time>", "pct": 35 }] } },
  "manager": "<start of the manager session's name>",
  "project": "<project id>",          // where a session that lands fixes is started (config `projects`)
  "model": "sonnet"                   // the cases, and the session that lands
}
```

`pace`: work starts only while the account's week is at least `margin` points under `min(cap, pct + perHour * hours since from)`.
When the last `until` has passed, nothing starts and the manager is told: the table needs new dates.

## What it decides

| it sees | it does |
|---|---|
| a free slot, room under the limit, the pace allows | starts the next line: a bug QA opened first, then the ordered list. One line is one worker |
| a worker finished `fixed-pushed` | a **case** reads its note: to the session that lands, or to the manager. Then closes the worker (its folder is kept) |
| `already-fixed`, `unreproducible`, `pushback-pending` | closes it |
| `blocked: needs slot`, ran without one | once more, with a slot |
| a question for the owner | nothing: it stands on the dashboard |
| idle 30 minutes, nothing running, no outcome | one nudge, then the manager |
| a question to its manager, or a session that is gone | a **case** |
| anything else | **the manager**, with the facts |

"Anything else" is a rule, not a leftover: an outcome it does not know, a list line with a remark ("after 50001"), a batch that is
partly done, an item in another state or of another type, a run that somebody queued into by hand, an act that was refused three times
or never confirmed. A fact that could not be read starts nothing.

A **case** is one `claude -p` without tools, about 4,000 tokens, with two allowed answers; `manager` is always one of them, and
no answer or a wrong one means `manager`.

**The list's section should hold the list alone.** A note there that names an item sends that item to the manager, who alone knows what the
note means: on 31 December 2026 a diary kept under the list sent five of its lines there. Keep the diary in another section.

A fix that was answered `land` waits in this script's own memory for the session that lands: a busy one is no refusal, its worker is closed
meanwhile, and after four hours the manager hears of it. A machine that refuses a start rests 15 minutes, doubled each time up to six hours,
so one full machine cannot use the list up. A worker lost for the second time, and an item that was opened again, are the manager's.

Starting and closing run the bug hunter's own scripts (`init-run.ps1`, `spawn-worker.ps1`, `close-worker.ps1`): their lock and their
refusals stand. Every value in a command line has to pass its own shape; no title and no other free text is ever put in one.
Each act is written down before it is done, so a restart in the middle becomes a question for the manager, never a second start.
A usage freeze stops every act. A session list older than five minutes, or a memory file (`handoffs/bug-dispatch-state.json`) that cannot be
read, stops everything too, and the log says so.

## Looking at it

```bash
node scripts/bug-dispatch.js status     # the switch and the last look
node scripts/bug-dispatch.js log        # one line per NEW decision (handoffs/bug-dispatch-log.jsonl)
node scripts/bug-dispatch.js cases      # what it left to a decision, with the facts
node scripts/bug-dispatch.js compare    # a dry run against what the manager really did
node scripts/bug-dispatch.js baseline --manager '<start of its name>' --from <time>   # units per worker run, and the waits
```

In a dry run the log also holds `real-start` and `real-close`: what the runs show the manager did. `compare` reads both.

## What it cannot decide

Whether a fix is good (the reviews stay as they are), what a bug's right behaviour is, the order of the list, whether two items belong
together, work that needs another branch or a stronger model, an outcome of `needs-developer` or `paused-for-opus`, a pull request that
fails after the hand-over, and anything the owner has to answer.
