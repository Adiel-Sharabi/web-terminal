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

Some refusals already have a log of their own, so they are not recorded again here: check-in and
hand-off skips (`handoffs/check-in-skips.jsonl`, `handoff-skips.jsonl`) and gated-prompt refusals
(`supervisor-log.jsonl`).

### Derived later, no recorder

| question | from |
|---|---|
| Which version each machine ran, and from when | `health.jsonl` start lines. Before December, the production checkout's `git reflog` (pulls, kept 90 days) |
| CI duration and first-try pass | the GitHub Actions API (runs and jobs per PR) |
| Lead time per item (start, PR, merge, deploy) | `work-items.jsonl`, GitHub PR times, the `health.jsonl` start line that first ran the merge |
| Rework (follow-up fixes, reverts, reopened items) | git log and GitHub issue events |
| Overhead against real work, active hours, night work | the fleet usage ledger and the #611 week records |
| The weekly limit curve and its projected run-out | the usage alert monitor's readings (`~/.claude/usage-ledger.jsonl`) |

### Test redirects

Under the suite, `WT_DELIVERY_LOG_FILE`, `WT_HEALTH_LOG_FILE` and `WT_LEASE_LOG_FILE` point to
`*.test.jsonl` files in the checkout. `tests/usage-ops.spec.js` pins the line shapes and each writer.

## Step 2: the report

This step is built on #611's week records and #608's screen and answer events, once both are merged. The
week records gain these five logs as counts. `scripts/weekly-retro.js` builds the scorecard from
`lib/usage-*`, and a Sonnet one-shot writes the losses and the proposals. A scheduled task on one machine
runs it every Monday morning with no window on the desktop. It publishes a private page that keeps one
address and sends a phone notification.
