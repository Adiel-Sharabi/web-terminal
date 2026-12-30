# Weekly retrospective (#612)

Every Monday the owner gets a review of the week before: what it cost, how good the work was, how fast it
went, how much of the owner's time it took, and how reliable the machines were. It compares the week with
the four before it, names the three biggest losses with a proposed change for each, checks whether last
week's proposals moved their numbers, and previews the coming week.

Scripts produce the numbers, and `lib/usage-*.js` owns them. A Sonnet session writes only the judgement and
the proposals. Nothing in this pipeline stores prompt text, answer text, paths or tokens.

## Step 1: the operations recorders

Five things were not recorded anywhere before December 2026, so every week that passed without them was
lost. `lib/usage-ops.js` owns what each line holds. `lib/usage-log.js` `appendRecord` owns how a line is
written: in the background, never throwing, at most 20 MB plus one rolled-over copy.

| log (per machine, `logs/`) | written by | one line per | fields |
|---|---|---|---|
| `test-runs.jsonl` | `scripts/playwright-run-log.js`, a Playwright reporter | test run, in the **production checkout's** `logs/` even when the run is in a worktree (`WT_TEST_RUNS_FILE`) | machine, branch, commit, ci, status, duration, test and file counts, passed/failed/flaky/skipped, up to 20 failing specs (`file:line title`), the 10 slowest spec files |
| `lease-log.jsonl` | `server.js`, on the **lease authority** only, from `lib/lease-broker.js`'s one save | lease that ended: released, expired, holder ended, or left the queue | resource, holder server, role, why it ended, granted, wait ms (asked to granted), hold ms (granted to end) |
| `delivery.jsonl` | `server.js` | input not delivered or not confirmed | `submit-unconfirmed` (no hook after a CR, #179); `input-dropped` with `over-cap`, `buffer-full` or `peer-unreachable` and the wire's size figure (UTF-16 units for over-cap; `peer-unreachable` is the whole outage's loss, so it includes an earlier `buffer-full` write - never add the two); `prompt-refused` at `typePrompt` (`draft`, `worker-down`) |
| `health.jsonl` | `server.js` | server start (once it listens), then one sample an hour (the first after 2 min) | start: version, commit, pid, node. Sample: uptime, host uptime, worker pid (a new one means a cold restart), the monitor's restarts and crash counts, error lines since the last sample, rss and heap, free memory and commit, free disk per drive, CPU, sessions |
| `reviews.jsonl` | `scripts/review-log.js`, run after the final review (CLAUDE.md gate 6) | recorded review | ref, PR, repo, reviewer, round, must/should/nit counts, fixed, verdict |
| `reviews.jsonl` | `scripts/review-log.js --outcome ...`, called by an automated reviewer after each run (#631) | review run (`review-run`) | work item (or none), PR, repo, reviewer, outcome, diff hash, blocking and nit counts, passes, chunks, weighted units (null when the run reported no token count). Calls whose output is plain text (a read-only fix checker) report none and are not in the units. `passes` counts the runs whose answer stands; units count every run |
| `fix-events.jsonl` (#632) | `scripts/fix-log.js`, run by whoever replaced an attempt or filed a follow-up | take-over or "caused by" link | kind, item key, the causing item, or the thrown-away session id and the two models |

Some refusals already have a log of their own, so they are not recorded again here: check-in and
hand-off skips (`handoffs/check-in-skips.jsonl`, `handoff-skips.jsonl`) and gated-prompt refusals
(`supervisor-log.jsonl`).

### Derived later, no recorder

| question | from |
|---|---|
| Which version each machine ran, and from when | `health.jsonl` start lines. Before December, the production checkout's `git reflog` (pulls, kept 90 days) |
| CI duration and first-try pass | the GitHub Actions API (runs and jobs per PR) |
| Lead time per item (start, PR, merge, deploy) | `work-items.jsonl`, GitHub PR times, the `health.jsonl` start line that first ran the merge |
| Rework (follow-up fixes) | not derived yet (#634 removed reverts and reopens: near zero by construction) |
| Overhead against real work, active hours, night work | the fleet usage ledger and the #611 week records |
| The weekly limit curve and its projected run-out | the usage alert monitor's readings (`~/.claude/usage-ledger.jsonl`) |

### Test redirects

A test run and a review are logged on every machine that runs this version, so a machine with no such file while
its health log runs counts as zero (#629), as delivery does; the lease log lives on the authority alone, so no file
there stays "not recorded".

Under the suite, `WT_DELIVERY_LOG_FILE`, `WT_HEALTH_LOG_FILE` and `WT_LEASE_LOG_FILE` point to
`*.test.jsonl` files in the checkout. `tests/usage-ops.spec.js` pins the line shapes and each writer.

## Step 2: the report

`lib/usage-retro.js` owns it: the metric table, the loss list, the model's prompt and answer, the preview and
the page. Numbers come from `lib/usage-report.js` (the same `buildReport` the usage routes run, once per week
for the reviewed week and the four before it) and from GitHub. The model writes a judgement and at most three
proposed changes; it writes no number, and it is given labels and numbers only, never a title, a session name
or a path.

**Where to read it:** `/usage/retro` on the server that builds it (the latest week), `/usage/retro/<Monday>`
for an older one. Both need a login.

**When it runs:** the server builds the previous week after Monday 07:00 local time, if its file
(`logs/retro/<Monday>.json`) is not there yet, so a machine that was off catches up. Turn it on in one
machine's `config.json`:

```json
"retro": { "enabled": true, "model": "sonnet", "ntfy": { "topic": "<your ntfy topic>" } }
```

`model` is optional (default `sonnet`); `ntfy` is optional, and the push says only that the week is ready.

**By hand:** `POST /api/usage/retro/run?week=<Monday>` (also sends the push), or
`node scripts/weekly-retro.js [--week <Monday>] [--no-model] [--json] [--ledger <dir>] [--out <dir>]`.

**Not recorded is not zero.** A figure with no data for a week says so, and is left out of the average. The
operations figures exist only from the week each recorder first wrote a line. Lease waits come from the lease
authority alone. Operations figures from a peer appear once it runs this version.

An operations figure is averaged only over earlier weeks recorded whole (recording began no more than a day
late) by the same machines, so a rollout week never reads as "worse".

A week whose model or GitHub call failed is built again an hour later, at most three times; the push goes out
once. Only a week that is over can be built from the route.

**Last week's proposals** are saved with the figure they were meant to move; the next report prints that figure
for both weeks.

**Stuck work items (#629)** are the items first reported over 7 days ago, touched in the last 14, whose dashboard
state is still planning, in progress or blocked. Each one's title and state are then read from its tracker through
the one tracker client (`lib/tracker-meta.js`, the same as Mission Control's): an item its tracker calls closed,
merged, committed, ready for test or not reproducible leaves the list and is counted as "closed in the tracker, never
reported". The first check found 29 of 56 "in progress" items in that state. Titles appear on the page only; the
model never sees them.

**What a landed fix took, by model (#632)** is a table on the page, counted from 2026-12-08 up to the end of the
reviewed week (one week holds too few fixes). Terms and limits: `docs/USAGE-LEDGER.md`. It prints n and "too
few" until there is enough, never a verdict, and the model that writes the judgement is not given it.

**By effort level (#998) and cloud sessions (#997)** are sections of the page, not scorecard metrics, and the model is given neither. The first
has the week's units, share, calls and sessions by level and by model and level, the bug hunter's first pass by level, and what a landed fix took by
level, over the same days as the table above. The second has the units of the cloud sessions, which are inside the week's total, how many of them are
incomplete, and what is never counted. Terms and limits: `docs/USAGE-LEDGER.md`. A week saved before has neither.

**Not measured:** rework (the table above counts only the follow-up fixes someone recorded). Which tool outputs fill the context is measured since #630 (below).

**Where the week went (#675).** The saved week carries a `summary` and the page prints it first, in plain
sentences ("Out of every 100 units: ...", never a million, a token kind or the word cache). `lib/usage-report.js`
owns the numbers: `buildReport(...).where` splits the window's units into disjoint groups, tested in this order,
with the predicates that file already owns: the bug hunter (`bh-worker`, `bh-orchestrator`; its orchestrator's part),
pull request reviews (`pr-review`), automated checks and watchers (`isAutomation`), work handed to child and
scripted sessions (`isRoutine`), cloud sessions (#997; who drove one is not known) and the sessions you drive (the rest; the part that ran after a hand-off). Each
group has its share, sessions and top projects (and, #679, its top three families, each with its top three projects: the
a group that spent its units in several projects of one organisation is named by the organisation, with its biggest parts, and one that used a single project is named by that project); beside them the share with no project and the shares spent in
sessions whose peak context passed 200k and 300k. `lib/usage-retro.js` adds what the week produced (items finished,
bug hunter bugs taken and fixed, usage per finished item against the earlier weeks), the level-of-work line and each
proposed loss as a share of the week's units (hours stay hours) with its change. The model is given the group
labels and shares only. A week saved before this has no `summary` and renders without the section.

**Automatic wake-ups (#680).** A session that sat idle for over an hour has lost its cached context, so whatever wakes it makes it read
the whole context in again. `lib/usage-wake.js` owns the cause, the "changed nothing" test and the idle bands (`docs/USAGE-LEDGER.md`,
"Wake-ups by cause"); `lib/usage-retro.js` `wakeOf` turns the report's `wake` into the saved week's `summary.wake` and the summary prints one
plain fact line: how many times automation woke an idle session, their share of the week's units, how many of those whose cause was
recorded changed nothing (the session only looked and reported), and each cause's share of those units, in words ("check-ins 56, finished
background tasks 27, ..."), never a million or a token kind. It is left out in a week with no automatic wake-up. The model is given the same
counts and shares in an "AUTOMATIC WAKE-UPS" section, with a note that "changed nothing" only counts looks and reports, and that a
check-in which finds nothing to do is the plainest waste. This change adjusts no check-in, supervisor or hand-off setting: the first full
week of data decides whether one should wait longer or look earlier. A saved week from before this has no `summary.wake` and prints without the line.

## Step 3: the owner's page (#629)

`lib/retro-artifact.js` turns a saved week into one short page with charts: five weeks of units by model family
and by kind of token (re-reading, writing and output), the problems with their fixes and verdicts, the stuck items
grouped by what they wait on, and what is not recorded yet; the saved week's "Where the week went" section opens
it (#675, the same sentences as `/usage/retro`). It computes no figure of its own: the series come from
`buildReport` and `weekValues`. An optional notes file, `logs/retro/notes-<Monday>.json` (never in the repo), holds
what a person or a review wrote about the week; without it the page says what the saved week says.

`node scripts/retro-artifact.js [--week <Monday>] [--publish]` writes `logs/retro/artifact/index.html`. The artifact
tools exist only in an interactive Claude session, not in `claude -p`, so `--publish` writes a short brief beside
the page, starts a Haiku session on this server through its API to publish it, waits for the version it records,
and closes that session. With `"retro": { "artifact": { "slug": "<the artifact's slug>" } }` the server runs it after
every build, detached, logging to `logs/retro/artifact/publish.log`.

**The page belongs to one Claude account (#996).** A publisher session started under another account is answered
"not found", and account switching moves a machine between accounts. So name the owner, as
`node scripts/claude-account.js status` shows it (`organization` is optional; give it when the same email has two):

```json
"retro": { "artifact": { "slug": "<slug>", "account": { "email": "<email>", "organization": "<org>" } } }
```

(`lib/retro-publish.js` owns the rule.) The machine's login is read before anything starts:

- **the owning account:** published here;
- **another:** the page's data goes to the first cluster machine that is signed in to the owning one
  (`POST /api/usage/retro/artifact`, behind auth like every route). It checks its own login again, renders the
  page itself and publishes it; the sender asks for the result by id and logs it;
- **none:** no session is started, the log says so, and it is tried again hourly while this is the newest week.

No login is ever switched for this. A publisher session whose artifact call fails writes the tool's error to
`published.json`, so `publish.log` names the cause; at most 3 sessions are tried per week (the count and the last
result are in `logs/retro/artifact/state.json`). The receiving machine's files and log lines are under
`logs/retro/artifact/remote/` and its own `publish.log`.

## Step 4: the change log (#638)

A change made to move a usage or quality figure **records itself when it lands**, so a later week can tell its
effect from ordinary variation (CLAUDE.md gate 7). One command, from any repo:

```bash
node C:/dev/web-terminal/scripts/change-log.js add --ref '#630' --kind behaviour   --title 'Child sessions hand off at 200k' --metric child_peak_ctx=366 --metric compactions --baseline-week 2026-11-30
node C:/dev/web-terminal/scripts/change-log.js live --ref '#630' --pr 641 --machines all     # when it is deployed
node C:/dev/web-terminal/scripts/change-log.js review --ref '#630' --verdict worked --metric child_peak_ctx=205
node C:/dev/web-terminal/scripts/change-log.js list                                          # and the figure ids
```

`revert` undoes `live`. `--metric` names a figure the report computes (a scorecard metric below, or one of the
list after this paragraph); `--figure 'name=value'` names one it does not, and its value is written down at the
review. A metric with no value gets the baseline week's. `--at` gives the time it took effect (default: now),
`--review-after` the day to judge it (default: three weeks after it went live), `--part` tells apart two changes
under one issue. Titles and figure names are plain words: a path, an address or a credential is refused.
A bare `#N` given to `live`, `revert` or `review` means the current checkout's repo; for another repo's, add `--repo`.

Figures only a change names: `review_sessions` (sessions whose job is a pull request review),
`cache_read_units`, `cache_write_units`, `child_compactions`, `child_peak_ctx` (the peak context 9 in 10 child
sessions stay under).

**Two kinds.**
- `behaviour`: the figure should move. The report shows the value before and in each **whole week** that began
  after the change went live, with how many cases it rests on, and says **too early** until one has passed.
- `definition`: what a figure means changed. Weeks on the two sides are not comparable: the scorecard leaves them
  out of its average and says why, last week's proposal about that figure is not judged, and no change's trend
  crosses it.

**How it travels.** `logs/changes.jsonl` on the machine that ran the command (`lib/usage-ops.js` owns a line);
the usage collector puts each week's events into that machine's `week` record, so the ledger's own sync brings
them to the machine that builds the report. `lib/usage-changes.js` folds them. A server older than this carries
the records but does not show them.

### Metrics

| area | id | metric | better | kind | source |
|---|---|---|---|---|---|
| Cost | `units` | Units spent (M) | down | amount | fleet usage ledger and week records |
| Cost | `units_per_item` | Units spent per work item finished (M) | down | ratio | fleet usage ledger and week records |
| Cost | `units_per_ready` | Units spent per work item with a pull request ready (M) | down | ratio | pull requests (`lib/usage-pr-facts.js`) |
| Cost | `units_per_prompt` | Units spent per message you sent (M) | down | ratio | fleet usage ledger and week records |
| Cost | `opus_share` | Share of units on Opus (%) | down | share | fleet usage ledger and week records |
| Cost | `routine_opus` | Opus as main model in child and scripted sessions (M) | down | amount | fleet usage ledger and week records |
| Cost | `wake_units` | Re-reading after a pause over 1 h (M) | down | amount | fleet usage ledger and week records |
| Cost | `automation_units` | Automated checks and watchers (M) | down | amount | fleet usage ledger and week records |
| Cost | `management_share` | Share of units spent by managing sessions (estimate) (%) | down | share | fleet usage ledger and week records |
| Cost | `review_units` | Pull request review sessions (M) | down | amount | fleet usage ledger and week records |
| Cost | `peak_ctx` | Median peak context of a session given a prompt (k) | down | median | fleet usage ledger and week records |
| Cost | `compactions` | Compactions | down | count | fleet usage ledger and week records |
| Cost | `big_ctx_units` | Cache cost of calls over 200k context (M) | down | amount | fleet usage ledger and week records |
| Cost | `big_ctx_share` | Share of cache cost spent over 200k context (%) | down | share | fleet usage ledger and week records |
| Cost | `cold_units` | Cold starts (first call of a session or subagent) (M) | down | amount | fleet usage ledger and week records |
| Quality | `corrections` | Prompts that read as a correction | down | count | fleet usage ledger and week records |
| Quality | `ci_first_try` | Pull requests green on the first CI run (this repository) (%) | up | share | GitHub, through `gh` |
| Quality | `red_runs_pct` | Local test runs that failed (%) | down | share | operations recorders (step 1) |
| Quality | `flaky` | Flaky tests seen | down | count | operations recorders (step 1) |
| Quality | `review_findings` | Must and should findings per review | down | ratio | operations recorders (step 1) |
| Quality | `bh_first_pass` | Bug hunter first-pass yield (%) | up | share | fleet usage ledger and week records |
| Speed | `items_done` | Work items finished (done, committed or ready for test) | up | count | fleet usage ledger and week records |
| Speed | `items_ready` | Work items with a pull request ready | up | count | pull requests (`lib/usage-pr-facts.js`) |
| Speed | `items_merged` | Work items merged | up | count | pull requests (`lib/usage-pr-facts.js`) |
| Speed | `items_waiting` | Work items waiting for a merge at the week's end | down | count | pull requests (`lib/usage-pr-facts.js`) |
| Speed | `hours_to_done` | Hours from first report to finished (median) (h) | down | median | fleet usage ledger and week records |
| Speed | `pr_merge_h` | Hours from pull request to merge (median) (this repository) (h) | down | median | GitHub, through `gh` |
| Speed | `ci_median_min` | CI wall time per commit (median) (this repository) (min) | down | median | GitHub, through `gh` |
| Speed | `ci_failed_h` | Hours of failed CI runs (this repository) (h) | down | amount | GitHub, through `gh` |
| Speed | `test_hours` | Hours of local test runs (h) | down | amount | operations recorders (step 1) |
| Speed | `red_test_h` | Hours of failed test runs (h) | down | amount | operations recorders (step 1) |
| Speed | `lease_wait_h` | Hours queued for a shared resource (h) | down | amount | operations recorders (step 1) |
| Your time | `prompts` | Messages you sent from your devices | down | count | fleet usage ledger and week records |
| Your time | `asked` | Questions put to you | down | count | fleet usage ledger and week records |
| Your time | `wait_you_h` | Session hours waiting for a reply (h) | down | amount | fleet usage ledger and week records |
| Your time | `wait_you_median` | Median wait for a reply (min) | down | median | fleet usage ledger and week records |
| Reliability | `server_starts` | Server starts | down | count | operations recorders (step 1) |
| Reliability | `server_errors` | Server error lines | down | count | operations recorders (step 1) |
| Reliability | `web_crashes` | Web server crashes | down | count | operations recorders (step 1) |
| Reliability | `cold_restarts` | Terminal worker restarts | down | count | operations recorders (step 1) |
| Reliability | `undelivered` | Input not delivered or not confirmed | down | count | operations recorders (step 1) |
| Reliability | `stuck_unseen` | Stuck sessions nobody saw | down | count | operations recorders (step 1) |
| Reliability | `handoffs_failed` | Automatic hand-offs that failed | down | count | fleet usage ledger and week records |
| Reliability | `min_disk` | Lowest free disk on any machine (GB) | up | low | operations recorders (step 1) |
| Reliability | `min_mem` | Lowest free memory on any machine (GB) | up | low | operations recorders (step 1) |

The pull request figures count work items of the ledger, from the owner's own pull requests on GitHub and Azure
DevOps (a repository that never had one: the owner's commits on its default branch). An item is ready when its
first pull request that is not a draft was opened, and a batch pull request counts each item it carries. One
source that cannot be read leaves every one of them without a figure, never a part count. Azure DevOps needs
`ADO_PAT` on the machine that builds the report.

**Claude accounts:** the machine with `retro.enabled` records each account's weekly percent hour by hour
(`logs/account-week.jsonl`, `lib/account-usage.js`), from the readings #1034 already collects, and the report
shows the points of its week each account spent. A week whose start is not recorded has no figure.

`management_share` is an **estimate**: the units managing sessions spent themselves (the bug hunter's
orchestrator, a session named as a lead, supervisor, dispatcher, watcher or manager, a session that opened
another, and their hand-off successors), without their subagents. The work done inside managers and their search
subagents cancel out; the reviews and builds they start are not in it.

`stuck_unseen` (`lib/stuck-watch.js`, on the lease authority) counts sessions with unfinished work and nothing
running under them that were silent for 3 h of watched time with no supervisor case opened. A week watched under
half of it has no figure.

### How the figures are compared (#634)

- **n** is how many cases a figure rests on. It is printed beside every figure that is not itself a count.
- **Earlier weeks that compare.** An operations figure only against weeks the same machines recorded in full. A
  figure that rests on a record type which did not always exist (child and hand-off sessions, work items, what
  your devices sent) only against weeks after the one that first wrote it. The page says how many weeks were used.
- **Ratios and shares are pooled:** all the cases of those weeks together, never a mean of weekly percentages.
  Other figures are the mean of the weekly figures.
- **Verdict.** "Same" is within 5%, widened to the chance spread of a count or a share. A share, ratio or median
  resting on fewer than 10 cases gets no verdict.
- **Totals at the week's level of work (#675).** A total grows with the work done: against a plain average, a week
  with half the messages read "better" on every cost row though each message cost the same. A figure that
  declares `per: 'message'` in `lib/usage-retro.js` (`units`, `routine_opus`, `wake_units`, `automation_units`,
  `review_units`, `compactions`, `big_ctx_units`, `cold_units`, `items_done`) is judged as a RATE: this week's figure
  against what the earlier weeks' pooled rate (all their figures over all their messages) gives at this week's
  messages, its `expected` value, with the verdict of a ratio. The row keeps its plain `mean`. Messages are a
  week's device submits (the figure `units_per_prompt` divides by), taken from earlier weeks by the `needs: 'devices'`
  rule, not from the `prompts` row, whose label was redefined by #634. With no messages this week, or in any earlier
  week, the plain comparison stands and the page says "not adjusted". `basisOf` owns this basis: the scorecard, last
  week's proposals (`moved`) and the model's prompt read it, and the page prints, above the scorecard, how full the
  week was (messages against the earlier weeks' average). A count keeps its chance spread (one more item or
  compaction is no verdict) and is judged against the whole number shown as `expected`. A recorded change's figure
  (#638) is read the same way when the change names its baseline week: that week's rate at this week's messages;
  without one the plain comparison stands. The owner's page reads its key figures against `expected` too. Shares,
  ratios, medians, `prompts`, the waiting figures and every operations or GitHub figure are not scaled.

### What each definition counts (#634)

- **Messages you sent** are the submits the server took from your devices (`logs/device-ops.jsonl`): a prompt,
  or Enter on a question. Prompts that agents or scripts typed are not in it.
- **Finished** is the first time a work item was reported done, committed or ready for test, inside the week.
  **Units per item** is all of the week's units over the items finished in it; no session is split between items.
- Prompts, corrections and peak context count in the week they happened, not the week the session began. A
  session read before that was counted is split by where its units fell. Corrections are a local reading of
  how a prompt opens, in any session.
- **Opus as main model in child and scripted sessions**, **automated checks and watchers** (pipeline checks, and web-terminal
  prompted sessions that replaced no other) and **review sessions** do not overlap. A hand-off successor is work
  and is in none of them, except a child's successor, which is still a child's. The Opus figure counts the
  session's own model, not its subagents (the gate reviewer is meant to be Opus).
- **CI and merge figures cover this repository only.** Reverts and reopened issues are not shown: merges are
  squashed and follow-ups are filed as new issues, so both read near zero by construction. Rework is not measured.

### Losses the model may name

| id | loss | checked by |
|---|---|---|
| `big_context` | Reading and writing contexts over 200k tokens | `big_ctx_units` |
| `cold_starts` | Cold starts of new sessions and subagents | `cold_units` |
| `wake` | Re-reading context after a pause over an hour | `wake_units` |
| `routine_opus` | Opus as main model in child and scripted sessions | `routine_opus` |
| `automation` | Units spent on automated checks and watchers | `automation_units` |
| `reviews` | Units spent in pull request review sessions | `review_units` |
| `waiting` | Sessions waiting for a reply | `wait_you_h` |
| `red_tests` | Failed local test runs | `red_test_h` |
| `queue` | Queueing for a shared resource | `lease_wait_h` |
| `failed_ci` | Failed CI runs (this repository) | `ci_failed_h` |

Last week's proposals are checked with both numbers read by today's definitions, so a changed definition is
never compared with an old one.

### Context cost (#630)

The page also has a table of cache reads and writes by the context each call sent (under 100k, 100-200k, over
200k), the cold starts, and the tools whose results put the most text into the context. The share over 200k shows
a figure only when the records that carry these counts are at least 90% of the week's units, and the two totals
(cost over 200k, cold starts) only at 99% or more: a total on part of a week would read as an improvement. Below
that they read "not recorded" (a machine on an older version, or a transcript that was gone before it could be
re-read).

### The week records

`lib/usage-week.js` rolls the five operations logs into each machine's `week` record as counts: `testRuns`,
`leases`, `delivery`, `health`, `reviews`. A `work-item` record also carries the item's state, so the
preview can list the items still planning, in progress or blocked. The state is not the last word said: a
delivered item stays delivered unless a report reopened it, across every machine's record (#633,
`lib/work-items.js` `mergeStates`). A `#0` placeholder is no item, and probe sessions write no record.
