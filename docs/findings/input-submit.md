# Input & Submit — measurements and history

> **Findings archive.** Moved verbatim out of `CLAUDE.md` on 2026-09-15, when that
> file passed the 150k-char context limit. Nothing was rewritten or summarised.
>
> `CLAUDE.md` carries the **rules**; this file carries the **evidence** — measurements,
> probe recipes, refuted hypotheses and review post-mortems. Read it before reopening
> any issue it covers, and add new measurements here rather than to `CLAUDE.md`.

---

## Input & Submit Contract (issue #55) — this is law, not guidance

**Law, as `CLAUDE.md` stated it until 2026-10-26** — moved here verbatim when `CLAUDE.md` became a one-line-per-rule digest. Frozen history: the digest line in `CLAUDE.md` is the only current law.

The sentence *"Enter doesn't run it"* has described at least four **different** bugs in
different layers. A change to input or submit is correct only if it satisfies the rules
below, and each has a test that fails without it. Evidence:
`docs/findings/input-submit.md`.

**Compose bar = the app's text box**, not the agent's own TUI prompt. **Submit = the
agent actually starts a turn** — text appearing in its prompt box is *not* submit, which
is why the only valid detector anywhere in this area is *"did a turn start"*. The
PTY/rollout is ground truth; the screen lies.

*(End of the moved law text. The evidence below was written earlier; where the two disagree, re-measure rather than pick one.)*

The sentence *"Enter doesn't run it"* has described at least four **different** bugs in different layers. A change to input or submit is correct only if it satisfies the rules below, and each rule has a test that fails without it. Full spec: issue #55.

**Compose bar = the app's text box.** Not the agent's own TUI prompt. **Submit = the agent actually starts a turn** — text appearing in its prompt box is *not* submit.

### The keyboard contract — chosen by PLATFORM, never by lens

**Law, as `CLAUDE.md` stated it until 2026-10-26** — moved here verbatim when `CLAUDE.md` became a one-line-per-rule digest. Frozen history: the digest line in `CLAUDE.md` is the only current law.

Mobile is Send-only because the **Android IME commits Enter as literal `"\n"` text, not
a key event** — a submit bound to an Enter keydown is unreliable there by construction.
The gate is `composeUsesSoftKeyboard()` (companion `compose_bar.dart`; `app.html` mirrors
it off the UA). In `app.html` the bar's **visibility** keys on `isMobile`, which ORs in
`innerWidth < 600`, so a narrow *desktop* window shows the bar and must still submit on
Enter. **Visibility is not platform — do not collapse them.** The bar is multi-line
(`minLines:1, maxLines:5`) and a soft-wrapped line contains no `\n`.

*(End of the moved law text. The evidence below was written earlier; where the two disagree, re-measure rather than pick one.)*

Chat and terminal lenses share one compose bar with one set of keys.

| Platform | Enter | Ctrl+Enter | Send button |
|---|---|---|---|
| **Desktop** (hardware kbd) | **Submit** | Newline | Submit |
| **Mobile** (soft kbd) | **Newline** | (n/a) | **Submit** |

Mobile is Send-only because the **Android IME commits Enter as literal `"\n"` *text*, not a key event** — a submit bound to an Enter *keydown* is unreliable by construction there. The gate is `composeUsesSoftKeyboard()` (companion `compose_bar.dart`; `app.html` mirrors it off the UA). In `app.html`, **visibility** of the bar is keyed on `isMobile`, which ORs in `innerWidth < 600` — so a narrow *desktop* window shows the bar and must still submit on Enter. Visibility ≠ platform; do not collapse them.

The bar is **multi-line** (`minLines:1, maxLines:5`), soft-wraps, and a wrapped line contains **no** `\n`.

**A widget test cannot prove any of this.** Synthetic key events never traverse the OS text-input path, so a widget test passes while the shipped app is broken. Desktop Enter needs real injected OS keystrokes (`scripts/rig/probe-drive-windows.ps1` + `tool/compose_probe.dart`); mobile needs a real device.

### Client-side encoding — `buildComposeSubmission` (one function per client)

**Law, as `CLAUDE.md` stated it until 2026-10-26** — moved here verbatim when `CLAUDE.md` became a one-line-per-rule digest. Frozen history: the digest line in `CLAUDE.md` is the only current law.

1. Strip a **trailing** newline. 2. If a `\n` **remains** -> `ESC[200~` + text +
`ESC[201~` + `\r`. 3. Else -> text + `\r`. 4. Send as **ONE** frame (#44: a client that
dies mid-submit must not lose half of it).

*(End of the moved law text. The evidence below was written earlier; where the two disagree, re-measure rather than pick one.)*

1. Strip a **trailing** newline. 2. If a `\n` **remains** → `ESC[200~` + text + `ESC[201~` + `\r`. 3. Else → text + `\r`. 4. Send as **ONE** frame (#44: a client that dies mid-submit must not lose half of it).

A live `/`-line streams to the PTY as you type so the agent's slash menu narrows. That prompt is **one line**, so `composeLiveProjection()` **drops newlines** — mirroring one as `\r` would *submit*, which is exactly how Enter came to fire a `/`-line on mobile while merely newlining everywhere else.

### The wire cap and the offline-buffer ceiling are ONE number (#201)

**Law, as `CLAUDE.md` stated it until 2026-10-26** — moved here verbatim when `CLAUDE.md` became a one-line-per-rule digest. Frozen history: the digest line in `CLAUDE.md` is the only current law.

`WS_INPUT_MAX` (`server.js`, per frame) and the companion's `_inputBufferHardCap`
(`api_client.dart`, total) are both **256 KB in UTF-16 code units** and are equal by
construction: **nothing the offline buffer can hold within its ceiling may be refused at
the wire.** The bound that bounds memory is **`WS_MAX_PAYLOAD` (4 MiB) in `wsOptions`** —
`ws` assembles a whole message before `handleMessage` runs. It is deliberately ~5.3x the
app cap's worst-case byte width, not snug, because `ws` answers an oversize frame by
**closing the socket** rather than letting the app send its notice; the zone between the
two caps is where an accidental oversend is still reported honestly.

**Every refusal must SAY SO** — #193's principle, which three paths once broke:

- **The companion refuses at the APP cap itself** (`sendInput`, before the live/buffered
  branch), on the `inputDropped` stream, which makes `WS_MAX_PAYLOAD` unreachable from
  that client. *A refusal by the APP keeps the socket and the session; a refusal by the
  TRANSPORT costs the connection.* The comparison is `>`, matching the server's
  `msg.length > WS_INPUT_MAX` exactly — a write **at** the cap is legal on both sides.
- **`app.html` funnels every input write through `sendPtyInput`** wrapping `ws.send`.
  A funnel's whole value is that nothing goes round it, and no behavioural test can see
  that, so `tests/app-input-path.spec.js` asserts it against the **source** with an
  allowlist of the frames that are not input (`resize`, `mode`, `heartbeat`, notify ping).
  The cap is tested **before** the socket state — the refusal is a fact about the data.
  **Every caller's FRAMING is untouched:** #55/#44 make a submit one frame on purpose and
  #87's images-only submit needs its paste close and bare CR a measured gap apart, so this
  wraps a send and re-coalesces nobody.
- **`terminal.html` is NO LONGER SERVED** (#218). `/s/:id` returns a **302** to `/app/:id`
  (a 301 is cached indefinitely and would make a revert a support problem). The page keeps
  four ungated sends and cannot render an `inputDropped` notice at all; what makes that
  safe is that nothing routes to it. `tests/legacy-route-redirect.spec.js` asserts
  **against the source** that no route serves the file, because a route added next year
  would leave every behavioural test green. The redirect *adds* capability: `app.html`
  resolves a bare `/app/:id` against `/api/cluster/sessions`, so an `/s/` link reaches a
  peer session for the first time.
- **The cluster proxy reports its own refusals, once per outage, not once per keystroke.**
  The reconnect buffer **latches**, so everything after the first refusal is refused for
  the same reason; the reporting rule therefore lives with the latch in
  `lib/reconnect-buffer.js` (`decide`, `giveUp`) rather than as an `if` beside it. Two
  distinct reasons: **`buffer-full`** (no room left) and **`peer-unreachable`** (#209 —
  every write was *accepted* and the whole buffer then discarded when the peer never came
  back, ~37s of silence before `1001`). `giveUp` must tally what was **lost**, not what was
  **held** (once latched, `count` is pinned and later refusals land in no array), sets
  `latched` **unconditionally** (`close()` leaves `readyState` at CLOSING and `ws` keeps
  delivering `message`), and clears the buffer **before** the close.
- **A BACKGROUND SOCKET IS STILL A SOCKET THE SERVER REPORTS ON.** `app.html`'s background
  `onmessage` handlers stash `inputDropped` on the session's cache entry and drain it once
  on return — a notice belongs to the session it was raised on (#179). Survivable while
  every refusal fired as you typed; not survivable for one arriving 37s later.

`WS_INPUT_MAX` is a **three-copy** constant gated by `scripts/check-shared-constants.js`.
An ungated copy would decide whether the browser refuses a write itself or lets the
transport refuse it by closing the socket.

**`WT_CLUSTER_TOKENS_FILE`** exists so a regression test can write a cluster entry pointing
at a dead port. `cluster-tokens.json` holds a live bearer token for **every peer**, and a
backup/restore around the test is not enough — a suite run SIGTERM'd part-way never reaches
its restore. Redirect the path and the real file is never opened.

*(End of the moved law text. The evidence below was written earlier; where the two disagree, re-measure rather than pick one.)*

`WS_INPUT_MAX` (`server.js`, per frame) and the companion's `_inputBufferHardCap`
(`api_client.dart`, total) are both **256 KB in UTF-16 code units** and are equal by
construction: **nothing the offline buffer can hold within its ceiling may be refused at
the wire.** The `65536` that stood there until #201 was an inherited default (commit
`a96e7ba`, 2026-03-23) which also bounded no memory — `ws` assembles a whole message
before `handleMessage` runs, so the bound that bounds is **`WS_MAX_PAYLOAD` (4 MiB), now
set in `wsOptions`**. It is **16x the app cap** — about 5.3x the app cap's worst-case
byte width (256 KB x 3 = 786,432; three is the most UTF-8 bytes one BMP code unit can
take). The gap is wide rather than snug because `ws` answers an oversize frame by
**closing the socket**, not by letting the app send its `inputDropped` notice, so the
zone between the two caps is where an accidental oversend is still reported honestly.
`scripts/check-shared-constants.js` fails the build if the pair drifts.

**#204 — and every refusal now SAYS SO, which is the rule that was actually being
broken.** #193's principle is that dropped input must be visible; two paths never
honoured it, and #201 made one of them reachable.

- **The companion refuses at the APP cap itself** (`sendInput`, before the
  live/buffered branch), reporting on the same `inputDropped` stream. That makes
  `WS_MAX_PAYLOAD` **unreachable from that client** — strictly better than defending
  against it, because *a refusal by the APP keeps the socket and the session; a refusal
  by the TRANSPORT costs the connection.* The comparison is `>`, matching the server's
  `msg.length > WS_INPUT_MAX` exactly: a write **at** the cap is legal on both sides,
  and over-refusing would be the same silent loss in the other direction. One number
  serves both roles (per-frame wire cap, whole-buffer total) because the #201 invariant
  makes them one number; a second Dart constant would be a third copy of the value whose
  whole problem was that its copies looked independent.
- **`app.html` is gated too now (#206)** — and the reason it was not is worth keeping,
  because **half the premise was stale.**
  - **But "both clients" was wrong, and briefly stood in this file as a claim.** There
    was a THIRD page, and it was the worst off of the three: **`terminal.html`**, the
    legacy terminal-only view served at `/s/:id` and linked from `lobby.html`. (That link
    still exists and still points at `/s/`; it simply lands on the redirect now.) Four
    ungated input sends (a Ctrl+V paste among them) **and** it discarded the server's own
    `inputDropped` frame — there is no notice UI in that file to render one in. So there:
    a >256 KB paste was refused by the server and reported to nobody, and a >4 MiB paste
    closed the socket with nobody told why. The value of a record like this one is that it
    is accurate, and the previous sentence here was the second comment in two PRs to claim
    a convenient thing nobody had checked.
  - **#218 closed it by UNSERVING the page, not by gating it.** `/s/:id` now redirects to
    `/app/:id` (302 — a 301 is cached indefinitely and would make a revert a support
    problem). The page keeps its four ungated sends; what makes that safe is that nothing
    routes to it, which is why `check-shared-constants.js` still gates **three** copies of
    `WS_INPUT_MAX` and not four, and why `tests/legacy-route-redirect.spec.js` asserts
    **against the source** that no route serves the file — a route added next year would
    leave every behavioural test in the repo green.
  - **And the issue's own caveat was BACKWARDS, which is why it was worth checking rather
    than believing.** #218 warned that a redirect might drop the CLUSTER case, since
    `terminal.html` "builds its own WebSocket URL". It has **no cluster code at all** —
    its socket is always `location.host` + `/ws/<id>` — and the old route gated on a
    `getSession` RPC answered by the **local** worker only, so a peer-hosted id threw and
    bounced the user to `/`. `app.html` resolves the same bare `/app/:id` against
    `/api/cluster/sessions` and opens the peer through the `/cluster/:serverUrl/ws/:id`
    proxy. So the redirect **adds** capability: an `/s/` link reaches a peer session for
    the first time. *A caveat is a hypothesis; this one cost one grep to falsify.*
  This bullet used to say the file had "no single input path"; in fact `sendInput` had
  been the coalescing path for typing and for the compose bar all along, and exactly
  **four** sites wrote past it to `ws.send` — the image-path paste, the mobile toolbar
  key, the long-press Paste action, the tap-to-move arrow repeat. So the fix is a
  **funnel** (`sendPtyInput` wrapping `ws.send`), not the new mechanism the issue
  budgeted for. *Check the claim before you cost the work.*
  - The cap is tested **before** the socket state: the refusal is a fact about the data,
    and a notice that appeared only when a socket happened to be open would be the
    flakiest possible affordance.
  - **Every caller's FRAMING is untouched.** #55/#44 make a submit one frame on purpose,
    and #87's images-only submit needs its paste close and its bare CR to reach the wire
    as separate writes a measured gap apart. This wraps a send; it re-coalesces nobody.
  - **A funnel's whole value is that nothing goes round it**, and no behavioural test can
    see that — a `ws.send` added next year would leave every other test in the repo
    green. `tests/app-input-path.spec.js` therefore asserts it against the **source**,
    with an allowlist of the frames that are not input (`resize`, `mode`, `heartbeat`,
    the notify ping), as well as driving the cap end to end.
  - `WS_INPUT_MAX` is now a **third** site in `scripts/check-shared-constants.js`. An
    ungated copy would decide whether the browser refuses a write itself or lets the
    **transport** refuse it — and the transport refuses by closing the socket.
- **The cluster proxy tells the browser when its reconnect buffer refuses a write** —
  the remote link is what is down, `localWs` is open throughout. **Once per outage, not
  once per keystroke:** the buffer LATCHES (#201), so everything after the first refusal
  is refused for the same reason, and a banner per character is noise that teaches you to
  ignore the one that mattered. The reporting rule therefore lives with the latch in
  `lib/reconnect-buffer.js` (`decide`) rather than as an `if` beside it.
- **And #209 is the OPPOSITE case on that same path, which was silent for longer.**
  There the buffer is full and says no; here every write is *accepted* and the whole
  buffer is then discarded because the peer never came back — so nothing was ever
  refused and there was no signal at all, just `1001 Remote unreachable` about **37s**
  (500ms/1s/2s/4s/5s-capped x 10) after typing into a session that looked merely laggy.
  `attemptReconnect` now sends one notice naming the total before the close, under a
  third `reason` — **`'peer-unreachable'`, not `'buffer-full'`**, which means *there was
  no room left* and is exactly what did not happen. The buffer is cleared **before** the
  close, which makes a second report impossible by construction — defensively: nothing
  re-enters that branch today, and saying otherwise would be a comment claiming a
  measured path. The send-then-close ordering, by contrast, IS asserted, from inside the
  close handler rather than assumed of `ws`.
- **Three things review caught in that fix, each a rule rather than a patch — and all
  three of the give-up's decisions ended up in `lib/reconnect-buffer.js` as `giveUp`,
  beside `decide`, for the reason stated one bullet up.** Left at the call site they had
  already become two loose counters and an assignment: exactly the `if` this module was
  extracted to prevent. `giveUp` also makes them testable with no socket and no 37
  seconds.
  (1) **"What was lost" is not "what was held."** Once the buffer latches, `count` is
  pinned at 100 and every later refusal lands in no array — so the give-up must add a
  tally kept beside the latch, or it tells someone who typed 105 things that it lost
  100, *with a precise figure*. The earlier `buffer-full` notice does **not** cover the
  remainder: both render into the same element, so the second **replaces** the first.
  (2) **`next.latched` is true unconditionally**, because `close()` leaves `readyState`
  at CLOSING and `ws` keeps delivering `message` — otherwise a write in that gap is
  admitted to a buffer that can never be flushed. An empty buffer has the same window,
  so the latch cannot hang off "something was lost". **This is the half no integration
  test can reach** — it guards a window inside a closing socket, where by construction
  no notice could be sent to observe it — which is the argument for the rule living in
  a pure module at all: *the rule is testable even where the race is not.*
  (3) **A BACKGROUND SOCKET IS STILL A SOCKET THE SERVER REPORTS ON.** `app.html`'s two
  background `onmessage` handlers listed `inputDropped` in their *ignore* set. That was
  survivable while every refusal fired *as you typed* — you are still on that session
  when it lands — and is not survivable for a notice that arrives **37s later**, by
  which time you have very likely switched away. They now stash it on the session's
  cache entry, drained once on return (a notice belongs to the session it was raised on,
  #179's rule). With `keepSessionsOpen` off there is no background socket at all, so
  there is nothing to stash.

**`WT_CLUSTER_TOKENS_FILE`** exists so that regression test can write a cluster entry
pointing at a dead port. `cluster-tokens.json` holds a live bearer token for **every peer
in the cluster**, and a backup/restore around the test is not enough — a suite run that is
SIGTERM'd part-way (what happens when the full suite outlives a 10-minute tool ceiling)
never reaches its restore. Redirect the path and the real file is never opened.

### Server-side delivery — the SSOT, and where the real bug lived

**Law, as `CLAUDE.md` stated it until 2026-10-26** — moved here verbatim when `CLAUDE.md` became a one-line-per-rule digest. Frozen history: the digest line in `CLAUDE.md` is the only current law.

**Every agent TUI folds one read into a paste and swallows a trailing CR.** Codex does it
at any length (`paste_burst.rs`); **Claude does it too**, it just needs a bigger read —
measured against the real TUI, atomic `text\r` in ONE write submits at 20/40/60 chars and
**does NOT submit at 80/120**. That single fact explains the whole "sometimes Enter works"
class of report: a short test prompt submitted, and a real one was typed into the prompt
box and never sent. Claude looked exempt for months because every quick test was short.

- The **worker** owns submit timing. Clients stay unaware and unchanged.
- A frame that is **text ending in `\r`** is split: write the text now, write the lone `\r`
  after `submit.gapMs`. Input arriving in the gap **queues behind** it (order preserved).
- A **bare `\r` on a cold PTY is never split** — nothing was just written, so nothing can
  absorb it. Ordinary char-by-char shell typing is never rewritten and never delayed.
- **The gap is measured against the wire, not against the frame.** A bare `\r` written
  within `submit.gapMs` of a frame that **closed a bracketed paste** IS withheld and goes
  out alone. The burst detector reads bytes; our frame boundaries are invisible to it. This
  is the images-only submit (#87): each staged image is its own `ESC[200~<path>ESC[201~`
  frame and with no prompt text the submit behind it is a bare CR. Keep it **narrow — only
  a paste close shades a CR**; widening it to "any recent write" would delay every shell
  Enter.
- Bracketed paste does **not** exempt the CR (<=30 ms is still absorbed, >=60 ms submits).
  **Only a real temporal gap works — never "fix" a submit problem by changing the bytes.**

*(End of the moved law text. The evidence below was written earlier; where the two disagree, re-measure rather than pick one.)*

**Every agent TUI folds one read into a paste and swallows a trailing CR.** Codex does it at any length (`paste_burst.rs`); **Claude does it too** — it just needs a bigger read to trip it. Measured against the real Claude TUI, atomic `text\r` in ONE write:

| chars | atomic `text\r` | CR split off |
|---|---|---|
| 20 / 40 / 60 | submitted | submitted |
| **80 / 120** | **NOT submitted** | submitted |

That single fact explains the whole "sometimes Enter works, sometimes it doesn't" class of report: **a short test prompt submitted, and a real one was typed into the prompt box and never sent.** Claude looked exempt for months because every quick test was short.

- The **worker** owns submit timing. Clients stay unaware and unchanged.
- A frame that is **text ending in `\r`** is split: write the text now, write the lone `\r` after `submit.gapMs`. Input arriving in the gap **queues behind** it (order preserved).
- A **bare `\r` on a cold PTY is never split** — nothing was just written, so nothing can absorb it. So ordinary char-by-char shell typing is never rewritten and never delayed.
- **The gap is measured against the wire, not against the frame.** A bare `\r` written within `submit.gapMs` of a frame that **closed a bracketed paste** IS withheld, and goes out alone after the gap. The burst detector reads bytes; our frame boundaries are invisible to it, so two frames microseconds apart are one read and fold together. This is not a hypothetical — it is the images-only submit: the compose bar sends each staged image as its own `ESC[200~<path>ESC[201~` frame, and with no prompt text the submit behind it is a bare CR. With text it was always fine (`text\r` splits), which is exactly why "attach an image and press Send" typed the image and sent no Enter while every other prompt worked. Keep it **narrow — only a paste close shades a CR**; widening it to "any recent write" would delay every shell Enter, and short non-paste reads are measured to submit fine.
- Bracketed paste does **not** exempt the CR. Measured: ≤30 ms is still absorbed, ≥60 ms submits. **Only a real temporal gap works — never "fix" a submit problem by changing the bytes.**


### A DICTATED prompt has no newline, so nothing ever bracketed it (#213)

**Law, as `CLAUDE.md` stated it until 2026-10-26** — moved here verbatim when `CLAUDE.md` became a one-line-per-rule digest. Frozen history: the digest line in `CLAUDE.md` is the only current law.

The rule above rescues the **CR** and leaves the **BODY** to the TUI's own paste inference.
`buildComposeSubmission` picks its byte shape on exactly one predicate — **does the buffer
contain a newline** — so a pasted paragraph goes bracketed and **a dictated one does not**.
Dictation emits no line breaks. That is why the long prompts that break are always the
spoken ones: unbracketed, Claude's TUI loses the **HEAD**, cutting exactly **1024 bytes** (a
buffer boundary, reproducible), and at ~1088 loses the prompt entirely.

**The fix is `submit.bracketAbove` in the registry, applied in the worker** — one owner,
every client fixed with no client release, and it hot-reloads. Claude declares **512
BYTES** (not characters — dictated Hebrew is two bytes per character, so 512 of them land
on the cliff exactly); **Codex and plain shells declare none, and undeclared means never.**
That asymmetry is deliberate: splitting a CR is invisible to a reader that does not need
it, while `ESC[200~` is only correct for one that understands the sequence, and a shell
with bracketed paste off would take the markers as literal text.

**Refused, never sanitised.** A body carrying ESC, CR or LF is left exactly as it is — it
may already be a bracketed paste, an arrow key, or a live `/`-line's backspaces. Stripping
markers out of a body is no defence (deleting the inner `ESC[200~` from
`a ESC[2 ESC[200~ 01~ b` reconstitutes a close), and refusing costs nothing because every
such body already has a working shape.

> **This does NOT contradict "never fix a submit problem by changing the bytes."** That
> rule is about the **CR** — making Enter be Enter, where only a temporal gap works, and
> that gap is untouched here. This changes the **BODY**, and does not disguise it as
> something else: a compose submit *is* a block insert. `contains('\n')` was a proxy for
> "is this a paste", and the proxy is what was wrong.

*(End of the moved law text. The evidence below was written earlier; where the two disagree, re-measure rather than pick one.)*

The rule above rescues the **CR**. It leaves the **BODY** to the TUI's own paste inference,
and for one shape of prompt that inference loses the text. `buildComposeSubmission` picks
its byte shape on exactly one predicate — **does the buffer contain a newline** — so a
pasted paragraph goes bracketed and **a dictated one does not**. Dictation emits no line
breaks at all. That is the whole mechanism, and it is why the long prompts that break are
always the spoken ones.

**Measured** (`scripts/rig/probe-paste-single-line.js`, claude 2.1.251, verdict from the
**transcript** — a composer scrolls, so its screen shows a tail whether or not the head
arrived, which is exactly why this survived so long):

| chars | unbracketed (what a dictated prompt sends) | bracketed |
|---|---|---|
| 288 / 488 / 988 | whole | — |
| 588 | whole once, **NOT SUBMITTED** once | whole |
| 1088 | **no turn** — nothing survived to start one | — |
| 1588 | **HEAD CUT of exactly 1024**, twice | whole |
| 2588 | — | whole |

**1024 is a buffer boundary, not a timing artifact**: at 1588 the survivor is the last 564
characters and begins **mid-token at offset 1024**, reproducibly. And it is the **HEAD**
that goes — the shape of #89 (1582 sent, the last 666 received), whose root cause was
never pinned and now is.

**Three probes existed and each covered a different cell.** `verify-long-prompt.js`:
unbracketed 1582 → a plain **shell**, intact. `probe-paste-truncation.js`: bracketed → a
shell, intact to 32 KB. `probe-paste-claude.js`: bracketed → **real Claude**, intact to
41,899. Nobody had put **unbracketed into a real agent**. The first of those matters
twice: it already carries this exact shape at this exact size through the whole
HTTP → WS → server → worker → PTY path intact, so **the transport is exonerated by
measurement, not by argument** — and that is why #193's fleet-wide hunt found nothing. It
measured a *pasted paragraph*, which has newlines.

**The fix is `submit.bracketAbove` in the registry, applied in the worker** — one owner,
every client fixed with no client release, `app.html` included. Claude declares **512 BYTES** (not characters — dictated
Hebrew is two bytes a character, so 512 of them land on the cliff exactly):
under the 1024 cliff *and* under 588, where the submit was lost on one run of two, so the
threshold sits below the flakiness rather than below the cliff. Codex and plain shells
declare **none**, and undeclared means never — today's bytes exactly. That asymmetry is
deliberate: splitting a CR is invisible to a reader that does not need it, while
`ESC[200~` is only correct for one that understands the sequence, and a shell with
bracketed paste off would take the markers as literal text.

> **This does NOT contradict "never fix a submit problem by changing the bytes."** That
> rule is about the **CR** — about making Enter be Enter, where only a temporal gap works,
> and the gap is kept here untouched. This changes the **BODY**, and it does not disguise
> it as something else: a compose submit *is* a block insert, so the frame is being
> labelled as what it already was. `contains('\n')` was a proxy for "is this a paste", and
> the proxy is what was wrong.

**Refused, never sanitised.** A body carrying ESC, CR or LF is left exactly as it is —
it may already be a bracketed paste, an arrow key, or a live `/`-line's backspaces.
`_pasteInner`'s lesson is that stripping markers out of a body is no defence (deleting the
inner `ESC[200~` from `a ESC[2 ESC[200~ 01~ b` reconstitutes a close), and refusing costs
nothing because every such body already has a working shape.

**Codex is deliberately unmeasured**, the same convention `readiness` follows: its
paste-burst handling is its own (`paste_burst.rs`), so Claude's cliff is not evidence
about it in either direction. And the threshold is measured against **one claude version**
— a release that changes its paste inference needs a rig re-probe, which no unit test can
catch.

### Interrupt (Esc) — status must go idle promptly

**Law, as `CLAUDE.md` stated it until 2026-10-26** — moved here verbatim when `CLAUDE.md` became a one-line-per-rule digest. Frozen history: the digest line in `CLAUDE.md` is the only current law.

Claude fires **no hook** on a user interrupt (`Stop` does not run), so an interrupted
session sat on "working" until `correctStaleStatus` rescued it 5 minutes later. The
**worker writes the Esc byte itself**, so it is the one component that can know: a **lone
`0x1b`** (`isEscapeKey` — length 1, so an arrow's `ESC [ A` never counts) sent to a
**`working`** session flips it to idle at once. Gated on `working` on purpose — Esc at a
permission prompt (`waiting`) *rejects the tool* and Claude carries on. No push fires; the
user is the one who pressed Esc. A **plain shell declares `onEscape: false`**, so Esc in
vim or less is never read as "the agent stopped".

*(End of the moved law text. The evidence below was written earlier; where the two disagree, re-measure rather than pick one.)*

Claude fires **no hook** on a user interrupt (`Stop` does not run), and worker status is otherwise hook-driven — so an interrupted session sat on "Claude is working" until `correctStaleStatus` rescued it **5 minutes** later. But the **worker writes the Esc byte itself**, so it is the one component that can know: a **lone `0x1b`** (`isEscapeKey` — length 1, so an arrow's `ESC [ A` never counts) sent to a **`working`** session flips it to idle at once. Gated on `working` on purpose: Esc at a permission prompt (`waiting`) *rejects the tool* and Claude carries on. No push fires — the user is the one who pressed Esc.

### Where it lives (no branching, ever)

**Law, as `CLAUDE.md` stated it until 2026-10-26** — moved here verbatim when `CLAUDE.md` became a one-line-per-rule digest. Frozen history: the digest line in `CLAUDE.md` is the only current law.

`lib/agents.js` — the registry: each provider declares `submit: { gapMs, crBurstsAsPaste,
bracketAbove }`, `interrupt: { onEscape }`, `readiness`, `submitConfirm`.
`lib/submit-frames.js` / `lib/submit-confirm.js` / `lib/agent-ready.js` — the pure rules.
`pty-worker.js` — applies them where bytes meet the PTY. **An `if (agent === 'codex')` in
`server.js`, `pty-worker.js`, `app.html` or the companion means the change is in the wrong
file — add a registry field instead.**

*(End of the moved law text. The evidence below was written earlier; where the two disagree, re-measure rather than pick one.)*

`lib/agents.js` — the registry: each provider declares `submit: { gapMs, crBurstsAsPaste }` and `interrupt: { onEscape }`. A **plain shell declares `onEscape: false`**, so Esc in vim/less is never read as "the agent stopped". `lib/submit-frames.js` — the pure byte rules (`splitTrailingCr`, `isEscapeKey`). `pty-worker.js` — applies them where bytes meet the PTY. **An `if (agent === 'codex')` in `server.js`, `pty-worker.js`, `app.html` or the companion means the change is in the wrong file — add a registry field instead.**

### How to verify (no production cold-restart to test a hypothesis)

**Law, as `CLAUDE.md` stated it until 2026-10-26** — moved here verbatim when `CLAUDE.md` became a one-line-per-rule digest. Frozen history: the digest line in `CLAUDE.md` is the only current law.

`node scripts/rig/rig.js up` runs a complete, **isolated** web-terminal (port 7999, own
worker pipe, own data dir, own config) from the working tree — it cannot touch production.
`node scripts/rig/verify-submit.js` proves a LONG prompt actually submits, end to end.
Claude echoes a submitted prompt back into its transcript, so "is the text still visible"
cannot distinguish *typed* from *submitted*.

*(End of the moved law text. The evidence below was written earlier; where the two disagree, re-measure rather than pick one.)*

`node scripts/rig/rig.js up` runs a complete, **isolated** web-terminal (port 7999, own worker pipe, own data dir, own config) from the working tree — it cannot touch production. `node scripts/rig/verify-submit.js` proves a LONG prompt actually submits, end to end. **The PTY/rollout is ground truth; the screen lies** — Claude echoes a submitted prompt back into its transcript, so "is the text still visible" cannot distinguish *typed* from *submitted*. The only valid detector is **"did a turn start"**.

### A spawned agent is NOT ready when its session is (#147)

**Law, as `CLAUDE.md` stated it until 2026-10-26** — moved here verbatim when `CLAUDE.md` became a one-line-per-rule digest. Frozen history: the digest line in `CLAUDE.md` is the only current law.

Submit has a precondition the contract above assumed: **the agent has to exist.** A new
session drops the user into the chat lens seconds before `claude` boots, so a prompt sent
in that window is handed to **bash** and is gone with no error anywhere. Measured boot to
composer: **5.0s and 6.1s on the same machine** — that spread is the whole argument for a
**marker over a timer**, since a timer tuned to the fast boot eats prompts on the slow one.

The marker is a registry field (`readiness.composer`), the rule is pure
(`lib/agent-ready.js`), and `pty-worker.js` applies it. **Codex deliberately declares
none** — an unmeasured marker is what #143 shipped — and undeclared means *ready
immediately*.

- **The scan does not start until the launch command has been written.** Before that the
  PTY shows the *shell*, and `❯` is the default prompt glyph of starship, pure and several
  oh-my-posh themes.
- **A session with no `autoCommand` is never gated at all** — it is a shell until you type
  something, and gating it would block the very submit that types `claude`.
- **It can never wedge:** any hook forces it ready; a **45s fallback**
  (`WT_READY_FALLBACK_MS`) covers `command not found` or a crash on launch; a plain shell
  and every unknown agent are ready from birth; `server.js`, `POST /api/sessions` and the
  companion all read a **missing** field as ready, so an older worker never refuses a
  submit. The fallback is a **ceiling, not a detector**.
- **A restored session is NOT seeded from its scrollback.** Restore spawns a fresh shell
  and re-runs `claude --resume <id>`, which boots *slower* than a cold start; seeding from
  the old scrollback (which still holds the previous life's marker) marked every restored
  session ready at t=0 and killed the gate after every cold restart.
- **The live `/`-line is gated too**, not just submit — it writes bytes as you type, so a
  `/co` typed in the first seconds landed on bash's command line and the worker then typed
  `claude --resume …` onto the same line, running `/coclaude --resume …`.
- The client gates **submit only** — typing is untouched, the text stays in the box, and it
  is **not** auto-sent on ready, because firing a prompt somebody was still editing is its
  own way to lose their words.
- **`app.html` is gated too (#263)**, from two sources: the pushed
  `{type:'agentReady', id}` notify event (a Set — readiness only goes false -> true) and
  the sidebar row for peers, since `connectNotify` opens one socket to this host only.
  **The refusal re-reads the sidebar**, so the press that was refused is what corrects a
  stale answer, and the **Send button is deliberately NOT disabled** — a disabled button
  cannot ask for fresh data.
- **Known gap:** the latch is one-way and does not reset when the agent **exits** back to
  its shell (`/exit`, Ctrl-D, a crashed TUI). That session keeps reporting ready, so a
  later submit reaches bash. The client's Set mirrors the worker's latch, so it is wrong in
  exactly the same cases and no others; fixing it belongs in the worker, the only component
  that sees the bytes.

*(End of the moved law text. The evidence below was written earlier; where the two disagree, re-measure rather than pick one.)*

Submit has a precondition the contract above assumed: **the agent has to exist.**
A new session drops the user into the chat lens seconds before `claude` boots, and
until its composer is up the PTY is still sitting at the **shell** — so a prompt
sent in that window is handed to bash, runs as a command or does nothing, and is
gone with no error anywhere. Reported 2026-08-20 on the phone, the tablet and the
Windows desktop *at once*, which is what located it as a missing **server** signal
rather than three client bugs.

Measured with `scripts/rig/probe-claude-ready.js` against claude 2.1.237, verdict
taken from **"did a turn start"** (the screen cannot tell a typed line from a
submitted one — that is why this survived):

| | run 1 | run 2 |
|---|---|---|
| bash prompt | 3.3s | 3.3s |
| `claude` typed | 3.7s | 3.7s |
| **composer caret** | **5.0s** | **6.1s** |

`submit before the caret -> NO turn started, bash printed "command not found"`
`submit after  the caret -> a turn started`

**That 1.1s spread on ONE machine is the whole argument for a marker over a
timer.** A timer tuned to the fast boot eats prompts on the slow one; one tuned to
the slow boot makes every session feel broken.

The marker is a **registry field** (`lib/agents.js` → `readiness.composer`), the
rule is pure (`lib/agent-ready.js`), and `pty-worker.js` applies it where bytes
meet the PTY — the same shape as submit and interrupt. **Codex deliberately
declares none**: its candidate has not been measured against a real boot, and an
unmeasured marker is exactly what #143 shipped. Undeclared means *ready
immediately* — today's behaviour, unchanged.

**The scan does not start until the launch command has been written.** Before
that the PTY is showing the *shell*, and `❯` is the default prompt glyph of
starship, pure and several oh-my-posh themes — on such a box the latch would flip
before the agent was even launched and the gate would silently no-op. A session
with **no** `autoCommand` is never gated at all: it is a shell until you type
something, and gating it would block the very submit that types `claude`.

**It can never wedge**, because a session stuck on "starting" would be worse than
the bug: any hook forces it ready; a **45s fallback** (`WT_READY_FALLBACK_MS`)
forces it if no marker ever arrives, which is the only thing that covers `claude:
command not found` or a crash on launch; a plain shell and every unknown agent are
ready from birth; and `server.js`, `POST /api/sessions` and the companion all read
a missing field as **ready**, so an older worker or an older server never refuses a
submit. The fallback is a **ceiling, not a detector** — the marker is still the
signal, and 45s sits far above the measured 5–6s boot so it cannot race a
slow-but-working start.

> **A restored session is NOT seeded from its scrollback**, and the first cut of
> this got it backwards. Restore does not reattach anything: it spawns a **fresh
> shell** and re-runs `claude --resume <id>`, which boots *slower* than a cold
> start. Seeding from the old scrollback — which still holds the previous life's
> marker — marked every restored session ready at t=0, so the gate was dead after
> every cold restart, including the one this change itself needs to deploy.

> **Two known gaps, both recorded rather than guessed at.**
>
> 1. The latch is one-way and does not reset when the agent **exits** back to its
>    shell (`/exit`, Ctrl-D, a crashed TUI). That session keeps reporting ready, so
>    a later submit reaches bash — #147 again, further along.
> 2. `❯` is also the default PS1 of starship, pure and some oh-my-posh themes.
>    Arming after the launch write stops the shell's *first* prompt from counting,
>    but not one printed straight after a launch that **failed** — there the latch
>    flips in milliseconds and never reaches the 45s fallback. **Measured
>    2026-08-20: not live on this fleet** — Git Bash's PS1 ends in `$` and a failed
>    launch prints `bash: …: command not found`.
>
> Gap 2 is **narrowed by #190** — those themes print `❯` + an ordinary U+0020,
> which the new marker rejects. **Inferred, NOT measured:** no such theme was run,
> because none is installed on this fleet. By this repo's own standard that is a
> reasoned expectation, not a captured fact. Gap 1 stands unchanged.

### The composer is NOT the end of startup: a CR before Claude's next query is lost (#404)

**Seen in production (2026-10-29/30, claude 2.1.314):** two automatic hand-offs — one on Office-Tests, one on Office — typed their first prompt
into the successor; the words appeared in the composer and **no turn started** (`successor-not-up`
after 3 min; the prompt sat there until a person pressed Enter hours later). The other 26
hand-offs in the same ten days worked. In the Office successor's PTY bytes the prompt
arrived at byte 1345, ~3.3 s after the composer marker, and Claude's **second** terminal
query (`ESC[>0q`, then `ESC[?u`, OSC 7501) at byte 2170, its status line at 2217. A
successful successor had both **before** the prompt. Nothing in the prompt mattered: 343
and 363 bytes, the same as the ones that worked, below `bracketAbove`.

**Reproduced on the rig** (`scripts/rig/probe-startup-cr.js`: prompt + CR as one frame at a
fixed delay after the first composer draw; verdict from the `UserPromptSubmit` hook, sent to
the rig through `rig-http.js` `writeProjectHooks`):

| delay after composer | 0 ms | 100 ms | 200 ms | 250+ ms |
|---|---|---|---|---|
| turn started | 0/5 | 2/7 | 3/3 | 17/17 |

The predictor is the **CR**, not the text: "the CR (text + `submit.gapMs`) arrived after the
post-composer query" matched the verdict in 22 of 23 trials, and the miss was within the
probe's few-ms clock error. Composer → query was 200–460 ms on Home; on the loaded Office box
it was past 3.3 s. `--continue` and `--resume <id>` (what a restore types) send the same query after their composer. Claude
**also** sends it once before its banner, so only an occurrence *after* the composer counts.

**Fix:** `readiness.settled` (`lib/agents.js`) — ready means the composer, THEN that query
(`lib/agent-ready.js`, two-stage; an agent that declares none is unchanged). The worker clears
a #190 selector report at the composer (nothing is in front of it any more) and bounds the
settle wait with `WT_READY_SETTLE_MS` (10 s) — a **ceiling**, logged loudly, so a release
that stops sending the query costs seconds, not the 45 s fallback. **After the fix, on the
rig:** sent as soon as the worker said ready, 5/5 started a turn (the bare-composer control
stayed 0/5); ready lagged the composer by 286–333 ms; `verify-handoff.js` PASS.
`SessionStart` never reached the worker in these runs (0 lines in the rig's log), so the
"any hook forces ready" net did not reopen the window; if it ever starts arriving before the
query, it will.

### The CR gap is on the writing side: a busy reader keeps the Enter as a newline (#626)

**Seen in production (2026-12-06, Home, claude 2.1.337):** a hand-off successor passed both #404
stages (composer, then the query 196 ms later), the prompt (under `bracketAbove`) was typed about
a second or two after that, and no turn started. Its PTY bytes show the words in the composer
**with an empty line under them**, drawn in one frame: the CR had become a newline. So readiness
was not early in the #404 sense. Claude was still busy starting and had not read the text when
the CR was written. What kept it busy was not measured (an update check was on screen later).

**Reproduced** (`scripts/rig/probe-stalled-cr.js`, 2.1.337, an idle settled Claude suspended while
text, `submit.gapMs`, CR are written, then resumed; verdict from the transcript):

| | reading | stalled | stalled, bracketed paste |
|---|---|---|---|
| turn started | 3/3 | 0/3 (and 0/2 more) | 3/3 |

In the two extra stalled trials a typed `Z` then Enter recorded `... \nZ`: the lost CR is a newline.

**Re-measured on 2.1.358 (2026-12-24), before shipping:** reading 3/3; stalled 0/3; stalled, bracketed 7/7 (99, 345
and 473 bytes, none recorded inside `<pasted_content>`). With the text typed the moment the session read as ready
(`startup-*`, what a hand-off does): stalled 0/3, stalled and bracketed 4/4. By then the fleet had about 20
`successor-not-up` failures since 2026-12-08; the two still on screen both showed the whole prompt with an empty line
under it. Reports that a bare Enter did not wake some of them were not reproduced: in the probe the next Enter
submits.

**Fix:** every prompt the SERVER types goes as a bracketed paste at any length, for an agent that
declares `bracketAbove` (`typedPromptFrame`, `lib/submit-frames.js`). The recorded turn is the
same text, with no paste wrapper (checked at 336, 500, 512 and 700 bytes; a 1500-byte paste IS
recorded inside `<pasted_content>` tags, and anything over `bracketAbove` was bracketed before
this change too). A line starting with `/` stays plain. `server.js` only: a hot reload.
**Still exposed:** a person's submit and the worker's own writes (`continue`, `/compact`) under
`bracketAbove`; keys such as `y`, `1` and slash commands must not be bracketed unmeasured, and a
person's lost submit is reported by #179.

### The marker is `❯` + U+00A0, and the bare caret was a real bug (#190)

**Law, as `CLAUDE.md` stated it until 2026-10-26** — moved here verbatim when `CLAUDE.md` became a one-line-per-rule digest. Frozen history: the digest line in `CLAUDE.md` is the only current law.

Measured on claude 2.1.251, the composer writes the caret followed by **U+00A0 NO-BREAK
SPACE** — a 5-byte marker, well inside `lib/agent-ready.js`'s `CARRY_BYTES`. It was not a
tidy-up: **Claude's folder-trust dialog draws the same `❯` as its selection cursor**, so
the latch flipped on a session parked at a *selector*, published it ready, and cleared the
client to submit into it. Every alternative candidate died in measurement — `⏵⏵` is
mode-dependent, the `───` rule is drawn by the trust dialog too, `Try` is a rotating
placeholder, and `agents` is truncated away at 52 columns (a phone-only regression of
exactly the #146 shape).

> **Write it as escapes; keep the source ASCII-only.** A literal U+00A0 is invisible in a
> diff and is normalised to an ordinary space in transit. **And the NEGATIVE test is the
> load-bearing one:** if normalisation hits the rule and the test together, the positive
> assertion still passes — only *"must NOT match `❯` + U+0020"* goes red.
> `tests/composer-marker.spec.js` builds both characters with `String.fromCodePoint` for
> exactly this reason. A claude release that changes the glyph or the spacing needs a rig
> re-probe; no unit test can catch that.

*(End of the moved law text. The evidence below was written earlier; where the two disagree, re-measure rather than pick one.)*

> **It is a dialog FAMILY, not one dialog.** Review of PR #202 measured a THIRD
> sibling while checking the marker: opening a fresh cwd under a checkout that has
> a `CLAUDE.md` parks on **"Allow external CLAUDE.md file imports?"** — the same
> shape exactly (unnumbered, `❯` then CHA, no spaces anywhere, `Enter to confirm`,
> and a **refusing default row**: "No, disable external imports"). The new marker
> correctly does not match it; **the old bare caret did**, so #202 fixes this one
> too, un-asked.
>
> **This breaks the "trust is inherited" reassurance.** Folder trust really is
> inherited — nothing under a trusted `C:/dev` raises the TRUST prompt — but that
> is trust-specific. A descendant of a trusted directory can still park on the
> imports selector. So "the tree is trusted" is **not** the same as "no selector
> will block a new session", and any test that relies on the first to mean the
> second is wrong. When #194 Part 1 builds the surfacing, target the family by
> shape (`❯` + CHA, no spaces, `Enter to confirm`), not the trust prompt alone.


The measurement the block above deferred is done (`scripts/rig/probe-trust-prompt.js`,
claude **2.1.251**). **The composer writes the caret followed by U+00A0 NO-BREAK SPACE.**
That is a 5-byte marker, well inside `lib/agent-ready.js`'s `CARRY_BYTES`, so nothing
there changes.

It was not a tidy-up. **Claude's folder-trust dialog draws the same `❯` as its selection
cursor**, so the latch flipped on a session parked at a *selector*, published it ready,
and cleared the client to submit into it.

| case | `❯` | `❯`+NBSP | `⏵⏵` | `───` | `Try` | `agents` |
|---|---|---|---|---|---|---|
| composer, 120 cols | yes | **YES** | yes | yes | yes | yes |
| composer, 52 cols | yes | **YES** | yes | yes | yes | **no** |
| composer, `--permission-mode default` / `plan` | yes | **YES** | **no** | yes | yes | yes |
| trust dialog, 120 / 52 | yes | **no** | no | yes | no | no |
| bare shell | no | **no** | no | no | no | no |

Every alternative died in that table, which is why none is declared: `⏵⏵` is
**mode-dependent** (absent in default mode; plan mode prints `⏸`), the `───` rule is
drawn by the trust dialog too, `Try` is the rotating empty-composer placeholder, and
`agents` is **truncated away at 52 columns** — a phone-only regression of exactly the
#146 shape. `effort` matched only via this fleet's own statusLine script.

**A restored session still latches**, measured rather than assumed, because the opposite
answer would have been worse than the bug: `claude --resume <id>` prints the marker
~1.1s after the launch write at both widths, confirmed through a real cold restart. A
resume against a **missing** conversation prints `No conversation found with session ID:
…` and returns to the shell with **no caret at all**, so the 45s fallback still owns
that case — unchanged in width, since the bare caret did not match there either.

> **Write it as escapes; keep the source ASCII-only.** A literal U+00A0 is invisible in
> a diff and is normalised to an ordinary space in transit — four attempts to write the
> escape form into the probe silently came back as a literal, and the marker line itself
> landed as a literal on the first edit. Nothing non-ASCII means nothing to normalise.
>
> **And the NEGATIVE test is the load-bearing one.** If normalisation hits the rule and
> a literal in the test together, the positive assertion still passes — both sides became
> ordinary spaces. Only *"must NOT match `❯` + U+0020"* goes red. Demonstrated, not
> reasoned: `tests/composer-marker.spec.js` builds both characters with
> `String.fromCodePoint` for exactly this reason. **Version drift is uncatchable by any
> unit test** — a claude release that changes the glyph or the spacing needs a rig
> re-probe.

### Claude's folder-trust dialog is a THIRD layout, and a submit there KILLS the agent (#190)

**Law, as `CLAUDE.md` stated it until 2026-10-26** — moved here verbatim when `CLAUDE.md` became a one-line-per-rule digest. Frozen history: the digest line in `CLAUDE.md` is the only current law.

Neither #19's compact (digits) nor its side-by-side (a preview box). It is an
**unnumbered, arrow-driven list whose default row is the destructive one** (`❯ No, exit`),
so `↓` then Enter answers it. Driven, every other candidate **exited to bash** — a digit, a
bare Enter, and the reported case: **a real prompt followed by its submit CR**, where the
trailing CR confirms `No, exit` and **the agent is gone**, so the *next* prompt goes to the
shell. `--dangerously-skip-permissions` does not suppress it.

**The dialog emits NO SPACES.** Every word is positioned with CHA
(`\e[2GQuick\e[8Gsafety\e[15Gcheck:…`), so an ANSI-stripped stream reads
`Quicksafetycheck:Isthis…` and **any matcher must reconstruct columns first**. The longest
contiguous literal in the whole dialog is one word. No alt-screen and no distinguishing DEC
mode accompanies it.

**It is a dialog FAMILY, not one dialog.** A fresh cwd under a checkout that has a
`CLAUDE.md` parks on *"Allow external CLAUDE.md file imports?"* — same shape exactly
(unnumbered, `❯` then CHA, no spaces, `Enter to confirm`, a refusing default row). So
**"the tree is trusted" is NOT "no selector will block a new session"**: folder trust is
inherited by descendants, but that is trust-specific. Target the family by **shape** (`❯` +
CHA, no spaces, `Enter to confirm`), never the trust prompt alone.

> **Trust is INHERITED, which is a hard constraint on ever testing this:** an ancestor of
> the scratch parent is already trusted, so **nothing `scripts/scratch-dirs.js` creates can
> ever show the prompt** — the rig's own cwd included. A reproduction needs a cwd with no
> trusted ancestor. And `hasTrustDialogAccepted: false` does **not** mean untrusted.

*(End of the moved law text. The evidence below was written earlier; where the two disagree, re-measure rather than pick one.)*

Neither #19's compact (digits) nor its side-by-side (a preview box). It is an
**unnumbered, arrow-driven list**, and **the default row is the destructive one**:

```
 Quick safety check: Is this a project you created or one you trust? …
 ❯ No, exit
   Yes, I trust this folder
 Enter to confirm · Esc to cancel
```

So `↓` then Enter answers it — verdict from `hasTrustDialogAccepted` on disk plus "did a
turn start", never the screen. Driven, every other candidate **exited to bash**: a digit
(there are none to press), a bare Enter, and — the reported case — **a real prompt
followed by its submit CR**. That last one is why this is worse than #190's own premise:
the words are not merely eaten, the trailing CR confirms `No, exit` and **the agent is
gone**, so the *next* prompt goes to the shell. `--dangerously-skip-permissions` does not
suppress it.

**The dialog emits NO SPACES.** Every word is positioned with CHA — the bytes are
`\e[2GQuick\e[8Gsafety\e[15Gcheck:\e[22GIs\e[25Gthis…` — so an ANSI-stripped stream reads
`Quicksafetycheck:Isthis…` and **any matcher must reconstruct columns first**. The
longest contiguous literal in the whole dialog is one word. No alt-screen and no
distinguishing DEC mode accompany it, so #179's finding holds: there is nothing to key on
but the text.

> **Trust is INHERITED by descendants**, which is a hard constraint on ever testing this:
> an ancestor of the scratch parent is already trusted, so **nothing `scripts/scratch-dirs.js`
> creates can ever show the prompt** — the rig's own cwd included. A reproduction needs a
> cwd with no trusted ancestor. And `hasTrustDialogAccepted: false` does **not** mean
> untrusted: 18 of 87 entries were false, including directories in daily use.

**Deliberately NOT fixed here:** detecting the dialog, withholding the 45s fallback,
surfacing it in the chat lens, auto-answering. #190 and #194 Part 1 both want the
surfacing built once. The right design is **refuse-and-explain** rather than delay — a
false refusal costs a message, a false permit costs the agent.

The client gates **submit only** — typing is untouched and the text stays in the
box. It is **not** auto-sent on ready, on purpose: firing a prompt somebody was
still editing is its own way to lose their words.

The **live `/`-line is gated too**, not just submit. That path writes bytes *as
you type*, so a `/co` typed in the first seconds landed on bash's command line and
the worker then typed `claude --resume …` onto the same line — running
`/coclaude --resume …`, which starts no agent at all. Gating submit alone left a
failure worse than the one being fixed.

> **DONE (#263) — and the deferral's stated reason was false by the time it was
> written.** This read *"`app.html` is ungated. It keeps no session-state map to hang
> `agentReady` on"*; `renderComposeCommands` had been doing exactly that lookup since
> #188, cluster-safe (matching on server as well as id, #180), to grey out the quick-
> commands button. So the web client correctly refused to fire a *slash command* into a
> booting agent and cheerfully submitted a *prompt* into one. **Check the claim before
> you cost the work** — the same lesson as #206's "no single input path", which was also
> a budget written from a premise nobody had re-read.
>
> **Two sources, because the sidebar payload alone would WEDGE.** Nothing refreshes it
> on a timer — it is event-driven — so `agentReady:false` could outlive the boot it
> describes. The server already PUSHES `{type:'agentReady', id}` on the notify socket
> (that push exists because "a poll interval here is a submit that stays refused for no
> reason"), and readiness only ever goes false → true, so the live half is a Set. The
> push reaches **local sessions only** — `connectNotify` opens one socket, to this host,
> and a peer's worker events never cross the cluster proxy — so a peer falls back to the
> row, and **the refusal re-reads the sidebar**: the press that was refused is what
> corrects a stale answer, which is this repo's *verify, don't predict* rule (#179)
> arriving on the client.
>
> **The Send button is deliberately NOT disabled**, which is where this parts company
> with the companion's `_canSend`. The companion holds a live per-session state stream;
> here the negative can come from a payload with nothing scheduled to refresh it, and a
> **disabled button cannot ask for fresh data** — the press is what triggers the re-read.
> Disabling it would turn a stale `false` into a compose bar that is permanently dead,
> which is worse than the bug being fixed.
>
> **The client's latch inherits gap 1 above and cannot be worse than it.** The worker's
> latch is one-way and does not reset when an agent exits back to its shell, so a client
> Set that mirrors it is wrong in exactly the same cases and no others — an agent that
> `/exit`s leaves both believing it is up. Fixing that belongs in the worker, which is the
> only component that sees the bytes; nothing here should try to guess it independently.

### The auto-answer KILLED the agent: a key inside Claude's startup window is undone (#430)

**Catalogue, 2026-10-22 .. 2026-11-05, worker logs on all four servers** (`blocking-prompt:` and
`ready: ... fallback` lines): every session parked at a startup selector was **folder trust** —
Home 7, XPS 3, Office 2, Office-Tests 0. No other member appeared. The sessions that hit the 45 s
fallback with no selector reported (Home: a worker restart's 7 resumed sessions, one `--model`
launch; Office: two) all went on to take prompts, so none of them was a security prompt.
`autoAnswerBlockingPrompt` was turned on fleet-wide on 2026-11-05; Office's two parked sessions
after that are the only auto-answer attempts, and **both ended with the agent gone**: the worker
logged "auto-answering ... (row 0 -> 1)", 40 s later the selector was still reported (the report
is never cleared on exit), and ten minutes later the stale carry re-matched and the worker typed
Down + CR into the bash prompt the agent had exited to.

**Reproduced on the rig, claude 2.1.318** (fresh cwd under `C:\`, outside every trusted tree):
3/3 exited to bash through the real worker. Timed bytes: dialog drawn at t, Claude's query
round (`ESC[>0q ESC[?u OSC 7501 ESC[c`) at t+1 ms, the worker's Down at once, a redraw with the
highlight on `Yes` at t+5 ms — then **at t+153 ms a redraw with the highlight back on `No, exit`**,
and the CR scheduled for t+600 ms confirmed it. With no key pressed there is no such redraw.
Driven by hand (auto-answer off), the Down's delay after the dialog decides it:

| Down after the dialog | 0–5 ms | 100 ms | 250 ms | 500 ms | 1000 ms |
|---|---|---|---|---|---|
| answered (trusted on disk, composer ready) | 0/4 | 0/3 | 3/3 | 3/3 | 2/2 |

The same window #404 measured for a prompt sent just after the composer.

**Fix (`lib/blocking-prompt.js`, worker loop in `pty-worker.js`):** the answer is ONE key at a
time, never a plan. The worker presses only after the screen has been quiet for `answerGapMs`
(600 ms; every chunk in which the dialog is still matched restarts the wait), waits for each key's
own redraw (a chunk carrying the caret) before deciding the next, and re-matches the carry when it
fires: an arrow while the highlight is elsewhere, the CR **only** when the latest redraw shows the
highlight on the accepted row. A caret drawn after that redraw any other way (no CHA after it) makes
the highlight unreadable, so nothing is pressed; so does a footer line with anything after it. The highlight is read from the LAST caret drawn (Claude moves it by rewriting two rows on one
line with relative cursor moves, not a repaint), and the LAST dialog in the carry is the one on
screen. `live` refuses any key once something prints after the dialog (the shell, after an exit)
or it is erased (Claude erases it after the CR, before the next screen). At most 8 keys per
session. **After the fix, on the rig:** 5/5 trusted and ready, and the trust → external-imports
chain 3/3 (`hasTrustDialogAccepted` and `hasClaudeMdExternalIncludesApproved` both true).

**The external-imports member, measured (2.1.318):** a project `CLAUDE.md` importing a file
outside the project, in a just-trusted folder, shows `Allow external CLAUDE.md file imports?` with
`❯ No, disable external imports` (default) / `Yes, allow external imports`; caret at column 3,
labels at 5. An import of a file under an already-approved tree (`C:/dev/...`) does not show it.

**Known gap, not fixed here:** a session whose agent exits at the selector keeps its stale
`blockedPrompt` and its readiness latch (the same gap #147 records); with `live` the worker no
longer types into it.

### A CLIENT gate does not cover a WORKER-originated write (#137/#138 × #147)

**Law, as `CLAUDE.md` stated it until 2026-10-26** — moved here verbatim when `CLAUDE.md` became a one-line-per-rule digest. Frozen history: the digest line in `CLAUDE.md` is the only current law.

The gate above lives in the client, which is right for a *prompt* — a person typed it. But
the worker writes into a PTY on its own account too. `fireAutoResume` ends in
`submitLine(s, 'continue')`, and `armAutoResumeTimer` runs on the **restore** path with
`Math.max(0, fireAt - Date.now())` — **zero** for a window that turned over while the
worker was down. So a cold restart of a capped session fired while `claude --resume <id>`
was still booting and `continue` landed on **bash**: #147 again, produced by the feature
meant to rescue the session, and the `status === 'working'` guard cannot see it because **a
booting session is not `working`.**

**Any new worker-originated write must check `session._ready`** and **defer, never skip** —
the session still needs its nudge. Check it *before* the one-shot
(`autoResumeFiredForResetAt`) is consumed, and let the retry ride `session._autoResumeTimer`
so a dead PTY or a returning user cancels it like any other armed resume.

*(End of the moved law text. The evidence below was written earlier; where the two disagree, re-measure rather than pick one.)*

The gate above lives in the client, which is right for a *prompt* — a person typed
it. But the worker writes into a PTY on its own account too, and none of those
sites consulted readiness. `fireAutoResume` (the 5h auto-resume, #137/#138) ends in
`submitLine(s, 'continue')`, and `armAutoResumeTimer` runs on the **restore** path
with `Math.max(0, fireAt - Date.now())` — **zero** for a window that turned over
while the worker was down. So a cold restart of a capped session re-armed and fired
while `claude --resume <id>` was still booting, which boots *slower* than a cold
start: `continue` landed on **bash**. That is #147 again, produced by the feature
meant to rescue the session, and the `status === 'working'` guard cannot see it —
**a booting session is not `working`.**

Neither change has this defect alone; the merge of the two creates it. **Any new
worker-originated write must check `session._ready`** and **defer**, never skip: the
window is real and the session still needs its nudge. Check it *before* the one-shot
(`autoResumeFiredForResetAt`) is consumed — `armAutoResumeTimer` refuses to re-arm on
a consumed one — and let the retry ride `session._autoResumeTimer` so a dead PTY or a
returning user cancels it like any other armed resume. The wait needs no ceiling of
its own: #147's 45s fallback is armed for **every** session at spawn.

### A detector's phrase must not be in our own source (#138)

**Law, as `CLAUDE.md` stated it until 2026-10-26** — moved here verbatim when `CLAUDE.md` became a one-line-per-rule digest. Frozen history: the digest line in `CLAUDE.md` is the only current law.

The cap-prompt detector scans **all** agent-session PTY output and answers by **writing a
keystroke**. Its phrase was once captured verbatim into a `lib/agents.js` comment and
assembled in a test, so a Claude session that `cat`'d, grepped or diffed either file
matched, typed a stray `1` into its composer and recorded a cap block that never happened.
**A match that causes an action is not a reading; treat "our own repo prints this" as a
live input.** The rule is now structural and pure (`lib/usage-limit.js`
`matchUsageLimitPrompt`): the sentence must **start** its line as a numbered option and
have a sibling option **above or below** it. The registry declares only the sentence.

*(End of the moved law text. The evidence below was written earlier; where the two disagree, re-measure rather than pick one.)*

The cap-prompt detector scans **all** agent-session PTY output and answers by
**writing a keystroke**. Its phrase was captured verbatim into a `lib/agents.js`
comment and assembled in `tests/reset-resume.spec.js` — so a Claude session working
in this checkout that `cat`'d, grepped or diffed either file matched, typed a stray
`1` into its composer and recorded a cap block that never happened. **A match that
causes an action is not a reading; treat "our own repo prints this" as a live input.**
The rule is now structural and pure (`lib/usage-limit.js` `matchUsageLimitPrompt`):
the sentence must **start** its line as a numbered option and have a sibling option
**above or below** it — above *or* below, because "stop and wait" is the last option
in a reordered render. The registry declares only the sentence.

### A submit is VERIFIED, never predicted (#179) — and alt-screen is not the signal

**Law, as `CLAUDE.md` stated it until 2026-10-26** — moved here verbatim when `CLAUDE.md` became a one-line-per-rule digest. Frozen history: the digest line in `CLAUDE.md` is the only current law.

`/usage`, a slash menu, a permission prompt, a crashed TUI back at bash: each swallows a
prompt as navigation, so the compose bar submits, nothing appears, and **the words are gone
with no error anywhere.** It is #147's failure class arriving later — *the agent is not at
its composer ANY MORE*.

**#179 proposed alt-screen (`ESC[?1049h`) as the general blocked marker. Measured, it is
WRONG: not one blocking state emits it**, Agent View included. Nothing else lines up
either — cursor-hide catches `/usage` but not the slash menu and toggles during ordinary
repaints. **So no marker is declared, deliberately.**

**The rule is inverted instead, and it is one #55 already made law: submit means a turn
actually starts.** Do not predict whether the PTY can accept a prompt — write it, then
check that it landed. `lib/submit-confirm.js` holds the pure rules, `lib/agents.js`
declares `submitConfirm: { timeoutMs }`, `pty-worker.js` arms the clock **when the submit
CR goes out** (not when the frame arrives — the CR is withheld for `submit.gapMs`) and
stops it on the first hook. **Any** hook: what is being separated is *the agent is doing
something* from *the TUI ate the keystrokes*, and that must not depend on which event a
given prompt shape happens to produce. A timeout publishes `submitUnconfirmed`, pushed and
never persisted — a one-shot fact addressed to whoever just typed.

**Every gate fails CLOSED, because a false alarm is worse than the silence it replaces** —
it would teach you to distrust the notice on the one occasion it is true. Not armed when:
the provider declares nothing (Codex, plain shells); the session has never delivered a hook
(`hookStatus`, the same proof `isClaudeSession()` uses, so a box without hooks installed is
untouched); the write came from the worker itself (no draft to give back); the session is
already **`working`** (the composer queues behind a running turn); the session is
**mid-compaction** (#129 — Claude reports *idle* part-way through a `/compact`); **Esc
arrives inside the window** (no hook fires on an interrupt and the session is still idle);
or the line **starts with `/`** (`/usage` legitimately starts no turn).

That last gate is why the line is accumulated from the **bytes written** rather than read
off the submit frame: a live `/`-line is streamed as you type, so its submit frame is a
**bare CR** carrying no text. Two details are load-bearing: **the cap keeps the HEAD**
(slicing the tail threw the leading `/` away, so a long slash command read as a prompt and
got watched), and **a paste is not typing** — its body is dropped, because #87's
images-only submit pastes a file PATH and a POSIX `/home/...` read as a slash command while
a Windows `C:\Users\...` did not.

**The clients hold the words, and they EXPIRE.** The event carries no text, so recovery is
each client's own copy — restored only into an **empty** compose bar, only for a report
stamped at or after that client's own last submit, and only inside a grace window, because
**silence is success**: the worker reports inside 8s or never, so a prompt still pending
long after that provably landed. Without the last two, a report stranded from before a
screen was open replayed against a fresh, successful prompt — banner up, words back in the
box, and the obvious next move is to send them a second time.

*(End of the moved law text. The evidence below was written earlier; where the two disagree, re-measure rather than pick one.)*

`/usage`, a slash menu, a permission prompt, a crashed TUI back at bash: each swallows
a prompt as navigation, so the compose bar submits, nothing appears, and **the words are
gone with no error anywhere**. It is #147's failure class arriving later — #147 solved
*"the agent is not up YET"*, this is *"the agent is not at its composer ANY MORE"*, which
`lib/agent-ready.js` already recorded as its own one-way-latch limitation.

**#179 proposed alt-screen (`ESC[?1049h`/`l`) as the general blocked marker and said, in
bold, to measure it first. Measured, it is WRONG.** Two probes on claude **2.1.250**
(`scripts/rig/probe-altscreen-block.js`, `scripts/rig/probe-blocked-markers.js`),
verdicts taken from *did a turn start* because the screen cannot tell typed from
submitted:

| state | DEC modes on entering | a submit here |
|---|---|---|
| ordinary turn (control) | none | **starts a turn** |
| `/usage` | `?25l ?25h ?25l` — cursor only | **no turn** |
| slash menu open | `?25l ?25h` | **no turn** |
| Agent View (`←`) | mouse off, `?2004l`, `?1004`, `?2031`, `?9001` | dispatches a **NEW session** |

**Not one blocking state emitted `ESC[?1049h`** — including Agent View, which the docs
and our own notes called always-fullscreen (see #146 below). Nothing else lines up
either: cursor-hide catches `/usage` but not the slash menu, and it toggles during
ordinary repaints, so keying on it would refuse legitimate submits. **So no marker is
declared, deliberately** — an unmeasured marker is what #143 shipped.

**The rule is inverted instead, and it is one #55 already made law: submit means a turn
actually starts.** Do not predict whether the PTY can accept a prompt — write it, then
check that it landed. `lib/submit-confirm.js` holds the pure rules, `lib/agents.js`
declares `submitConfirm: { timeoutMs }`, `pty-worker.js` arms the clock **when the
submit CR goes out** (not when the frame arrives — the CR is withheld for `submit.gapMs`)
and stops it on the first hook. **Any** hook: what is being separated is *the agent is
doing something* from *the TUI ate the keystrokes*, and that must not depend on which
event a given prompt shape happens to produce. A timeout publishes `submitUnconfirmed`,
pushed and never persisted — it is a one-shot fact addressed to whoever just typed.

**Every gate fails CLOSED, because a false alarm is worse than the silence it replaces**
— it would teach you to distrust the notice on the one occasion it is true. Not armed
when: the provider declares nothing (Codex, plain shells — today's behaviour exactly);
the session has never delivered a hook (`hookStatus`, the same proof `isClaudeSession()`
uses — so a box without hooks installed is untouched); the write came from the worker
itself (auto-resume's `continue`, the API-error ladder — no draft to give back); the
session is **already `working`** (the composer QUEUES behind a running turn and need not
report it for minutes); the session is **mid-compaction** (#129 measured that Claude
reports *idle* part-way through a `/compact`, so the status gate cannot see it and no
hook fires until it finishes); **Esc arrives inside the window** (Claude fires no hook on
an interrupt, and the session is still `idle` there, so the interrupt gate could not see
it either); or the line **starts with `/`** — `/usage` legitimately starts no turn, and
flagging it would fire on exactly the views the user opened on purpose.

That last one is why the line is accumulated from the bytes written rather than read off
the submit frame: a live `/`-line is streamed as you type (#55), so its submit frame is a
**bare CR** carrying no text at all. Two details of that accumulation are load-bearing,
and both were review findings: **the cap keeps the HEAD** (slicing the tail threw the
leading `/` away, so a long slash command read as a prompt and got watched), and **a
paste is not typing** — its body is dropped, because the images-only submit (#87) pastes
a file PATH, and a POSIX `/home/...` was reading as a slash command while a Windows
`C:\\Users\\...` was not. The same action, two answers, decided by the platform.

**The clients hold the words, and they EXPIRE.** The event carries no text, so recovery is
each client's own copy — restored only into an empty compose bar, only for a report
stamped at or after that client's own last submit, and only inside a grace window,
because **silence is success**: the worker reports inside 8s or never, so a prompt still
pending long after that provably landed. Without those last two, a report stranded from
before a screen was open replayed against a fresh, successful prompt — banner up, words
back in the box, and the obvious next move is to send them a second time.

### Agent View (`←`) is NOT alt-screen, and it REDIRECTS your next prompt (#146)

**Law, as `CLAUDE.md` stated it until 2026-10-26** — moved here verbatim when `CLAUDE.md` became a one-line-per-rule digest. Frozen history: the digest line in `CLAUDE.md` is the only current law.

Anthropic's fullscreen doc says agent view always renders on the alternate screen
"regardless of the `tui` setting". **On claude 2.1.250 it does not** — measured twice,
independently: entering it emits **zero** `?1049` toggles, no DECSTBM and no ED. It is an
ordinary inline render into the normal buffer, so none of the #81-class scroll-region
machinery is involved and there is no fullscreen fragment problem to fix.

**The real hazard is behavioural.** `←` on an empty prompt line backgrounds your
conversation, and the composer you then face is Agent View's **dispatch** box: a prompt
typed there starts a **new background session** instead of reaching the conversation you
were in. Worse than swallowed — the words run somewhere you did not choose, and it is
exactly what #179's verifier catches, since the dispatched session's hooks are not this
session's. The way back **is** on screen (`esc returns`), which is the part the original
report could not see at phone width.

**The rendering fault was WIDTH, and it was ours.** Claude renders perfectly for the width
it is told about (at 52 columns it truncates every row itself; nothing wraps). A viewer
NARROWER than the PTY then wraps every long line — rows clipped, sections overprinting, a
dead region below. Agent View is simply the densest full-width screen Claude draws, so it
shows the fault first; nothing about it is special.

**The PTY size was LAST-WRITER-WINS**, so a desktop relaying out stole the columns back
seconds after a phone attached. The rule is now **the smallest ACTIVE viewer wins**
(`lib/terminal-size.js`, applied in `server.js`, which owns the sockets — so it
**hot-reloads**, and the worker only ever sees a count): a terminal smaller than its viewer
only wastes space, while one larger is unreadable, and only the second loses information. A
**background socket has no vote**, so a phone in a pocket cannot hold a desktop at phone
width — that is what makes it self-healing. Two review findings worth carrying: the
negotiated size is cached **only once the worker has accepted it** (writing it
optimistically left the server believing a size a rejected resize never applied, and every
identical relayout was then swallowed by the dedupe — #146's own symptom, reintroduced by
#146's fix), and a viewer that arrives without changing the answer still gets a **nudge**
(`rows-1`, then `rows`), because `app.html`'s `nudgeRedraw` cannot work through a `min()`
that collapses both halves of its flick to the same value. `tests/terminal-size.spec.js`
asks the PTY itself with `stty size` rather than trusting the message it sent.

**Agent View captures are deliberately NOT checked in:** `claude agents` lists every Claude
session on the machine by name and one-line summary, and this repo is public. Keep the
numbers, not the bytes.

*(End of the moved law text. The evidence below was written earlier; where the two disagree, re-measure rather than pick one.)*

Anthropic's fullscreen doc says agent view always renders on the alternate screen
"regardless of the `tui` setting". **On claude 2.1.250 it does not** — measured twice,
independently: entering it emits **zero** `?1049` toggles, no DECSTBM and no ED. It is
an ordinary inline render into the normal buffer (5602 bytes at 120 columns, 3992 at 52).
So none of the #81-class scroll-region machinery is involved, and there is no fullscreen
fragment problem to fix.

**The captures are deliberately NOT checked in.** `claude agents` lists every Claude
session on the machine by name and one-line summary, so an Agent View frame from this
fleet carries real client and project names into a PUBLIC repo. Re-capture with
`scripts/rig/probe-altscreen-block.js` when it is needed; keep the numbers, not the bytes.

**The real hazard is behavioural, not visual.** `←` on an empty prompt line backgrounds
your conversation, and the composer you then face is Agent View's **dispatch** box:
measured, a prompt typed there starts a **new background session** instead of reaching
the conversation you were in. That is worse than swallowed — the words run somewhere you
did not choose. It is also exactly what #179's verifier catches, since the dispatched
session's hooks are not this session's.

The way back **is** on screen (`Your conversation moved to the background — enter opens
it · esc returns`), which is the part the original report could not see at phone width.

**The rendering fault was WIDTH, and it was ours.** Two captures settle it:

| PTY width when Agent View was entered | result |
|---|---|
| 120 cols (the worker default) | 74 lines, up to ~120 columns wide |
| 52 cols (a phone), set by a real resize first | **max line exactly 52** — Claude truncates every row itself; nothing wraps |

Claude renders perfectly for the width it is told about. A viewer NARROWER than the PTY
then wraps every long line — rows clipped at the right edge, sections overprinting, a dead
region below, which is the reported screenshot exactly. Agent View is simply the densest
full-width screen Claude draws, so it shows the fault first; nothing about it is special.

**Why the phone had the wrong width: the PTY size was LAST-WRITER-WINS.** `server.js`
applied every resize message immediately and neither it nor the worker tracked per-viewer
sizes, so a desktop relaying out (window resize, sidebar toggle, compose bar growing)
stole the columns back seconds after a phone attached. The rule is now **the smallest
ACTIVE viewer wins** (`lib/terminal-size.js`, applied in `server.js`): a terminal smaller
than its viewer only wastes space, while one larger is unreadable, and only the second
loses information. A background socket has no vote, so a phone in a pocket cannot hold a
desktop at phone width — and that is what makes it self-healing. **Server-side only, so it
hot-reloads**; the worker's `resizeSession` is unchanged.

Two review findings worth carrying. The negotiated size is cached **only once the worker
has accepted it**: writing it optimistically left the server believing a size a rejected
resize never applied, and every identical relayout afterwards was then swallowed by the
dedupe — #146's own symptom, reintroduced by #146's fix. And a viewer that arrives
without changing the answer still gets a **nudge** (`rows-1`, then `rows`), because
`app.html`'s own `nudgeRedraw` cannot work through a `min()` that collapses both halves of
its flick to the same value. `tests/terminal-size.spec.js`
asks the PTY itself with `stty size` rather than trusting the message it sent.

**Chat lens: nothing to render, and that is a structural answer, not a deferral.** Agent
View is TUI paint and writes nothing to the transcript — the same finding as #131. The
only honest route is `claude agents --json`, which is a separate feature, not a rendering
fix.

### `app.html` is ONE CLASSIC SCRIPT: `window.f = () => f()` is infinite recursion

**Law, as `CLAUDE.md` stated it until 2026-10-26** — moved here verbatim when `CLAUDE.md` became a one-line-per-rule digest. Frozen history: the digest line in `CLAUDE.md` is the only current law.

overwrites the global binding with the arrow, whose body then resolves to **itself**. The
first call blows the stack, the script dies where it stands, and the whole app is inert —
empty sidebar, `(no session)`, every click timing out. Write `window.f = f;`, or rely on
the declaration already being global. (A wrapper is only safe when it names something
ELSE: `window.__setAutoScroll = (v) => { autoScroll = v; }` is fine.)

**The methodology lesson is the bigger one.** This shipped past a LOCAL full-suite run
reporting *1346 passed, 0 failed*, and was caught by CI failing **73** UI specs — then
reproduced in ten seconds by loading the page in a real browser and reading `pageerror`. A
green suite is evidence, not proof: **when a change touches `app.html`, load the page and
check the console** before believing the run. `node scripts/rig/rig.js up`, then drive
`http://127.0.0.1:7999` with a standalone Playwright script on a port the suite is not
using.

*(End of the moved law text. The evidence below was written earlier; where the two disagree, re-measure rather than pick one.)*

A top-level `function f(){}` in a classic script **is already `window.f`**. So the
innocent-looking line that exposes it for a test:

```js
window.showSubmitUnconfirmed = () => showSubmitUnconfirmed();   // NO
```

overwrites the global binding with the arrow, and the arrow's body then resolves to
**itself**. The first call blows the stack, the script dies where it stands, and the
whole app is inert — empty sidebar, `(no session)`, every click timing out. Write
`window.f = f;`, or just rely on the declaration already being global. (A wrapper is
only safe when it names something ELSE: `window.__setAutoScroll = (v) => { autoScroll = v; }`
is fine.)

**The methodology lesson is the bigger one.** This shipped past a LOCAL full-suite run
that reported *1346 passed, 0 failed*, and was caught by CI failing **73** UI specs —
then reproduced in ten seconds by loading the page in a real browser and reading
`pageerror`. A green suite is evidence, not proof: when a change touches `app.html`,
**load the page and check the console** before believing the run. The rig makes that
cheap and safe — `node scripts/rig/rig.js up`, then drive `http://127.0.0.1:7999`
with a standalone Playwright script on a port the suite is not using.



## ConPTY startup DA1: every new shell waited ~3 s (2026-11-03)

node-pty 1.1.0 (installed 2026-07-30) ships its own `conpty.dll`/`OpenConsole.exe`, used because `useConptyDll: true`. At spawn that ConPTY writes `ESC[1t`, then `ESC[c` (DA1, Primary Device Attributes) `ESC[?1004h ESC[?9001h`, and holds the child until DA1 is answered or its own timeout passes. A session is spawned with no viewer attached, so nobody answered.

Measured on Home, spawning `C:/Program Files/Git/bin/bash.exe` through node-pty exactly as the worker does:

| | first prompt |
|---|---|
| unanswered (before) | 3260 ms (also 3223 ms with `--noprofile`: not the rc files) |
| answered with `ESC[?1;2c` | 264 ms |
| answered with a Windows Terminal style reply | 239 ms |

The same MSYS binaries launched from a native parent without a PTY start in ~25 ms, so it is not MSYS start-up either. `worker.log` showed `created -> auto-command` at a steady 3.6-3.9 s on every session for months: that was this wait plus the worker's own 370 ms settle and prime.

**Answering it from the worker was tried and WITHDRAWN (#416 -> #418).** The worker replied `ESC[?1;2c` once, only inside ConPTY's preamble and within 1.5 s of spawn (a reply after ConPTY stops waiting is typed into the shell as `1;2c`). Prompts came at 240 ms, but under create/kill churn the worker died natively and consoles were stranded; see the next section. Do not answer DA1 from the worker until #418 finds a way that passes the churn probe. Two specs still snapshot inside the hold with fixed sleeps (worker-blocking-prompt `claudeSession`, worker-submit-cr rename): with the reply on, three blocking-prompt tests failed until they waited for the launch instead - a #418 fix must rework them.

The companion half of the same complaint: the New session sheet awaited `SessionRepository.refresh()`, which fans out to every configured server, before opening the session it had just created. An unreachable peer costs its 10 s version call plus its 10 s session call, twice when a poll round is already in flight: 27-40 s between `created` and `Client joined` on 2026-11-02/03, with XPS and a MacBook offline. The sheet now opens at once. That exposed a race the await had hidden (review): `SessionScreen` treats a list without its session as gone and closes, and a fast peer answering first paints the creating server's PRE-create rows (so does a poll round already in flight). `SessionRepository.noteCreated` holds the new row until a fetch of that server which STARTED after the create answers; from then on the server's answer is the truth, including "gone". Every create path uses it: the sheet, both forks, the work board's reopen (`test/session_repository_note_created_test.dart`, `test/new_session_sheet_test.dart`).

### Why the DA1 reply was withdrawn: native worker crash under churn (2026-11-03)

Probe: an isolated worker, 8 rounds of 8 sessions, each round created and killed at once (the burst a test server or a quick open/close produces). The worker exits with `0xC0000005` (access violation) or `0xC0000409` (fail-fast); Windows logs no Application Error event. The crash lands while the killed sessions are exiting, ~0.5 s after creation.

| worker | runs that crashed |
|---|---|
| master (no reply, immediate kill) | 3 / 16 |
| reply + kill deferred to the shell's first output | 11 / 16, again 8 / 12 |
| reply, deferred kill moved out of the onData callback | 5 / 12 |
| reply, kill only >= 1 s after the shell's first output | 7 / 12 |
| no reply, deferred kill | 0 / 18 |

Kill timing does not explain it; the reply does. With the reply, a session killed while starting also kept its `OpenConsole.exe` for the worker's lifetime (up to 3 of 8 per round; a full suite run stranded ~20 of Git for Windows' 32 machine-wide consoles, and new bash then dies with "too many consoles in use"). Without the reply, an immediate kill held 0 consoles in every round, so no deferred kill is needed. The crash itself (master's 3/16) is open in #418 with the probe; it needs a crash dump to name the faulting module.

### #418 measured: the crash is node-pty 1.1.0's; 1.2 fixes it but brings ConPTY 1.25's resize query - pinned at 1.1.0 (2026-11-07..09)

**The crash.** Crash dumps (procdump `-ma -e` attached to an isolated worker, 4 of 4 identical): `0xC0000005`, a read of address 0 on a session's exit-watcher thread in `conpty.node` (`SetupExitCallback` lambda, conpty.cc:106, `assert(remove_pty_baton(baton->id))`). `remove_pty_baton` erases from the global `ptyHandles` vector with NO lock while the main thread pushes to it (spawn) and reads it (connect/resize/kill). Not conpty.dll, OpenConsole.exe or node. The DA1 reply only raised the rate (faster starts, more overlapping exits). Windows logged no crash because libuv sets `SEM_NOGPFAULTERRORBOX` and the worker inherits it. Upstream fix: microsoft/node-pty `fa83ecfc` (#922), a mutex around every `ptyHandles` access, first published in 1.2.0-beta.13; no stable 1.2.0 exists.

| churn probe (8 rounds x 8 sessions created and killed at once) | runs that crashed | held consoles |
|---|---|---|
| 1.1.0, no reply, 2026-11-07 (all batches) | 12 / 27 (11 of them `0xC0000005`) | 0 |
| 1.1.0 + reply, 2026-11-07 | 3 / 5 | 0 |
| 1.2.0-beta.18, no reply | 0 / 19 | 0 |
| 1.2.0-beta.18 + reply (probe preload) | 0 / 19 | 0 |
| 1.2.0-beta.18, the real worker with its own reply (procdump attached) | 0 / 20 | 0 |

First prompt on the real beta.18 worker with the reply: 293-785 ms (5 samples), and 3216-3299 ms with it off. ConPTY 1.25 holds an unanswered shell exactly as 1.23 did.

**Why it did not ship: ConPTY 1.25 asks for the cursor position on every resize.** 1.2.0-beta.13, beta.15 and beta.18 all bundle ConPTY 1.25.2603.03002; 1.1.0 bundles 1.23.2510.08001, which never asks. No 1.2 build has the crash fix without the new query. After `resize`, 1.25 writes `ESC[6n` and withholds the shell's input until a terminal answers `ESC[<r>;<c>R`. Real worker, Git Bash, 2026-11-09:

| answers to the query | what happened |
|---|---|
| one (one attached xterm) | consumed by ConPTY: redraw 30 ms later, the next command ran clean |
| two (two attached xterms; the companion's xterm answers CPR too, `terminal.dart` `cursorPosition`) | the extra answer reached bash as typed text: `bash: 3Recho: command not found` |
| none (resize with no xterm attached) | ConPTY re-asked every ~0.5 s and a typed `echo` had not run 1.5 s later; the suite's bare-WS viewers lost their typed `stty size` probe this way |

The suite showed it: on beta.18 (reply on or off) mobile-compose-bar (app.html's xterm.js sent `ESC[3;3R` as unprompted input, 7 tests) and terminal-size (#146 probe eaten) failed; both pass on 1.1.0.

**1.2 also starts the child asynchronously.** `term.pid` is 0 for ~50 ms after `pty.spawn` (43-62 ms measured) until ConPTY's output pipe connects; 1.1.0 has it at spawn. hot-reload (PTY pid survives) and resources-api (a new session has a reading) failed on it.

**Decision (owner, 2026-11-09): do not ship.** node-pty is pinned EXACTLY `1.1.0` (the old `^1.0.0` would let a fresh install take a stable 1.2), and `tests/node-pty-pin.spec.js` fails on any other pin in `package.json` or the lockfile, naming the reason. The worker keeps not answering DA1, so the 1.1.0 crash stays at master's churn rate. An upgrade needs a worker-side plan for the resize query first (one answer per query whatever the number of viewers, and an answer, or no resize, when none is attached), plus the pid wait. The trial (node-pty 1.2.0-beta.18 + the reply + the pid wait) is kept on branch `fix/418-da1-reply`, never merged.

## #479 A server-typed prompt merged with an unsent draft (2026-11-16, 1.112.0 -> 1.112.1)

**Seen.** The supervisor's close-out reached a session as the submitted prompt `"  , [web-terminal supervisor] Close-out: ..."` (bytes from the transcript). The gated prompt types `[tag] text` + CR with no prefix, so `"  , "` was already in Claude's input box, unsent, and the CR submitted it with ours. `classifyUserTurn` was right to call that turn a person's (it holds a person's keys); the tag no longer led it, so `foldHook` cleared the reported `done` wait (#313), and the close-out answer was refused. The issue as filed blamed the classifier; that premise was wrong.

**Cause.** Every prompt the server types on its own (the check-in, the hand-off's wrap-up and successor prompts, the restart hold's question, nudge and notices, the gated prompt) was guarded only by `typedRecently` ("a key in the last `typingQuietMin`"). Nothing asked whether what was typed is still sitting there; a draft older than 10 min was submitted.

**Fix.** `lib/composer-draft.js` folds each person's input frame (server.js WS input path, beside `_lastInputAt`) into the composer's text and cursor; `composerHasDraft` is read by every writer, which refuses `draft` and retries (check-in skip log, hand-off skip log, `prompt-refused` in the supervisor log, a `[maintenance]` line); `typePrompt` refuses as the backstop; the gated close refuses too (a close would destroy the text). Server-side only: hot reload.

**Measured, claude 2.1.325** (`scripts/rig/probe-draft-keys.js`: type a draft, press the keys, type a sentinel + Enter, read UserPromptSubmit's `prompt`):

| keys | the box after |
|---|---|
| Backspace x3 on `abc`, Ctrl-U, Ctrl-A Ctrl-K, Ctrl-W (one word) | empty |
| Ctrl-C at an idle composer | empty |
| Ctrl-C **during a turn** | the draft KEPT (the turn is interrupted) |
| Esc (idle or during a turn) | kept |
| Esc Esc 0.7 s apart / 1.8 s apart | empty / kept: the window is not known, so the rule never counts Esc |
| Left (then typing) | kept, the text goes in at the cursor (`ab` + typed + `c`) |
| Home + Delete | the first character deleted (`bc`) |
| Up on an empty box | the LAST PROMPT recalled into the box |
| Up then Down on an empty box | empty |
| Up on a draft | replaced by the last prompt |
| LF (Ctrl-J) | a newline in the draft |
| a bracketed paste | its text |
| Tab, Shift-Tab x3, PgUp on an empty box | nothing typed |
| Enter with an `@`-mention suggestion open | submitted (not a completion) |
| Esc Esc on an empty box | opens **Rewind**; Enter on `(current)` closes it, box empty; Up, Enter, Enter (confirm "Restore conversation") puts the chosen prompt **back in the box** |
| `/rewind` + Enter, then Esc | the picker opens, Esc closes it, box empty, **no** UserPromptSubmit |
| `/cost` + Enter | box empty, **no** UserPromptSubmit (a slash command fires none) |
| Esc Esc **during a turn** on an empty box | the interrupted prompt is **back in the box** |
| Esc, or Ctrl-C, during a turn on an empty box (2.5 s and 8 s in) | empty |
| Ctrl-R + `READY` + Enter | the history match submitted (UserPromptSubmit fires), box empty |
| Ctrl-R + `READY` + Ctrl-C | empty |
| Enter during a turn (queued), then Esc | the queued message runs as its own turn (UserPromptSubmit + Stop); box empty |
| Ctrl-W on `abc  ` (trailing spaces) | empty (the spaces and the word) |
| Ctrl-C at an idle composer on `/mod` (the command menu open) or `see @` (the file menu open) | empty (gate review 4) |

**Pickers (opus gate review).** A picker that writes text INTO the box breaks the rule's premise that a CR empties it: confirming a Rewind entry is a CR, and leaves a prompt in the box. So two lone Escs with no key between (a terminal's own reply between them is no key), or a CR on a `/rewind` / `/checkpoint` line, make the state PICKER: every key leaves it, a CR as the last key makes it PICKER_SENT, and only the agent's UserPromptSubmit ends it (PICKER_SENT -> empty, PICKER -> UNKNOWN: keys nobody followed). A session left in Rewind (or after a mid-turn Esc Esc) holds the server's prompts until the person next sends one; the row's `composerDraft` shows it, and typing our prompt + CR into an open Rewind would have restored a message, so the hold is the right answer. Kept across a hot reload as `{since, picker: true[, sent: true]}` (`keptValue` / `fromKept`).

**A CR the rule cannot see land (gate review 2).** The rule had taken every CR as a submit. A CR on an UNKNOWN box (a Tab completion, a recalled `/rewind`, the Ctrl-G editor's own keys), on a `/` line (a partial `/rewi` runs its highlighted completion, unmeasured; a command fires no UserPromptSubmit, measured), or while the session's status is not known (no `statusChanged` since a hot reload: the CR may answer a selector) now makes PICKER_SENT: the box is empty only once the agent reports a submit. A control key the rule does not follow (Ctrl-R, Ctrl-G, Ctrl-O, ...) makes PICKER, since such a mode can write into the box or take Ctrl-C itself. A modified key leaves an empty box empty only for C/D/H/F and the `~` editing keys: a modified Up/Down (history) and Shift-Enter (`ESC[13;2u`, `ESC[27;2;13~`) are UNKNOWN. The cost: a session idle after a slash command, or after one of those keys, holds the server's prompts until the person next sends a prompt, shown on its row. `TEXT_MAX` is 2048 (a longer draft is simply a draft), which bounds each key's rescan: the worst 256 KB frame is ~130 ms.

**Timing.** A 256 KB frame (the WS cap) of the worst edits takes about 130 ms on Office (a 2 KB draft + Ctrl-A/Ctrl-E); Ctrl-W first walked an unanchored regex (37 s for 2000 keys over spaces; a full frame ~25 min). `tests/composer-draft.spec.js` holds six key mixes under 1.5 s with the text still followed at the end.

**Fail closed.** History, an unknown key, an Alt combination (even Alt-Enter is not a submit), a cursor move over non-ASCII text (Claude moves by grapheme), a line edit on a multi-line draft, a Ctrl-W where readline and a word rule disagree (`foo.bar`), and a paste whose end is not in the frame all make the state UNKNOWN, which reads as a draft; an idle Ctrl-C clears it, and a CR makes it a possible submit (below). The first frame of a `waiting` period goes to its selector and is not folded; later frames are (gate review 3, below). No record reads as empty; which sessions hold one (never the text) is kept in `handoffs/composer-drafts.json`, so a hot reload brings a draft back as UNKNOWN. A draft nobody is typing (the check-in's quiet period) rides the row as `composerDraft: {since}` (for clients; none renders it yet) and joins the supervisor Journal's Needs you, so a false draft is visible, never a silent hold.

**Gate review 3.** (1) A permission approval fires no hook: the session stays `waiting` until the approved tool's PostToolUse, for the tool's whole run, while the composer takes text again, so a draft typed then was never folded (a false empty). Now only the first frame of a waiting period (a new `statusChanged` value starts one) goes to the selector; later frames fold with `uncertain` (a CR among them is only a possible submit). A multi-key selector answer reads as a draft until the next submit: visible, the safe side. (2) A plain shell gets no hooks, so every frame was `uncertain` and `ls` + Enter left a picker nothing ends. A session is folded only when its agent declares `readiness.composer` (`agentsLib.readinessMarker`, read from the row when a socket attaches) or a hook has given it a status (an agent started by hand); not known folds. `composerDraft` is not published while the row is `agentGone`. (3) `submitUnconfirmed` (#179: a person's CR started no turn) makes the box UNKNOWN. (4) A nested `claude -p` inherits `WT_SESSION_ID` / the hook token, and its UserPromptSubmit ended a picker: a submit ends one only when the session was `idle` as the hook arrived (a nested run is inside one of the agent's tools: `working` or `waiting`). A `/clear`'s SessionStart (`source: clear`) ends one under the same rule. (5) Keys that were not measured no longer pass as edits: a mouse click (only the wheel, buttons 64/65, is no key; an empty box stays empty), 0x08 (only 0x7f was measured), a paste holding a TAB or CR, Ctrl-W over bare spaces, an idle Ctrl-C on a line with an `@` or starting with `/` (a menu may be open; measured in round 4: it clears, so that rule was dropped), and an Esc or Ctrl-C after a CR that submitted from an idle box, before that turn's Stop (`justSent`: Claude may put a prompt interrupted before any output back; a CR mid-turn queues, measured empty after Esc). The spec's header no longer claims every asserted key was measured.

**Gate review 4.** (1) The worker announces a status only when it changes, and a new session starts `active` (no hook yet): a fresh session, and every session after a hot reload, had no status here, so its first prompt's CR read as a possible submit that its UserPromptSubmit (status before: unknown) did not end - one prompt and the session was held for good. The status is now seeded from the worker's row when a socket attaches (`learnComposerAgent`) and, for a hook on a session with a record but no status, before the hook is folded (`composerStatusBefore`); `active` reads as at the composer, like `idle`. (2) `submitUnconfirmed` fires for the server's own `typePrompt` too, and for a prompt whose hook is only late (Home's slow hook spawns): it is now UNCONFIRMED, a draft the agent's report of the submit empties (a key first makes it UNKNOWN), and it is ignored when the last CR was the server's. (3) A record older than the worker's start (`workerIdentity().startedAt`) is dropped: a worker restart respawned the session, and the box. (4) `justSent` lasts until the turn's Stop, not the next key: a Ctrl-C while the UserPromptSubmit is still in flight interrupts and keeps the new text; the interrupt key spends it; `typePrompt` arms it too. (5) The menu Ctrl-C was measured (table): it clears.

**Gate review 5.** (1) `submitUnconfirmed` replaced the whole state, but the worker's 8 s watch runs on through later keys: text typed after the Enter, before the report, became UNCONFIRMED and a late UserPromptSubmit emptied it - the #479 bug again. Only a box the rule saw empty after that CR becomes UNCONFIRMED; anything else is a plain UNKNOWN (unit and route tests). (2) A status and a waiting period's first frame belong to the worker that reported them: both are cleared when the worker's identity changes, so a `waiting` left from the old worker cannot swallow the first frame typed after a restart. (3) The row's `composerDraft` says what ends the hold (`release`: `send` for a picker - a slash command, Rewind, a key not followed - else `send-or-clear`), carried to the Journal; the README no longer promises that Ctrl-C ends every hold. (4) A check-in that `typePrompt`'s backstop refused logs a `draft` skip.

**Known gaps.** The worker's own writes (the usage-limit auto-resume `continue`, the API-error continue ladder) and a rename (`PATCH /api/sessions/:id`, whose `/rename <name>` + Enter the worker types into an idle Claude session) do not read it: they live in `pty-worker.js` (cold restart; a follow-up issue). A turn the agent starts on its own (a task notification, a Monitor event, a wakeup) may fire no UserPromptSubmit, and a text-only one no PreToolUse, so the session reads idle through it: a Ctrl-C typed to interrupt it is read as a clear, though Claude keeps the draft mid-turn (unmeasured). A nested `claude -p`'s Stop (it inherits the hook variables) ends `justSent` early. Two permission prompts back to back stay one `waiting` period: the answer to the second is folded as text, a false draft until the next submit. A `/compact` (or any slash command) holds the session until the next prompt is sent: its SessionStart is not read as the end. A draft typed before this version was deployed reads as empty. Status comes from `statusChanged`, seeded from the worker's row at attach; a session the worker reports `active` (no hook yet) is taken to be at its composer, which is wrong only for an agent with no hooks installed. A panel left with Esc after arrow keys (`/config`) reads as a draft until the next submit. The first frame of each `waiting` period is taken as the selector's answer: text typed into the composer as that first frame is missed (an answer is one key, so it is the likely case). A backslash before Enter (Claude's newline) is not measured and reads as UNKNOWN. The `/answer` route's frames are not folded (they answer a selector). Other pickers (`/resume`) are not measured; they are covered only as far as their CR is (a `/` line). A message queued mid-turn whose own turn starts while a picker's restored text sits in the box would end the picker on its UserPromptSubmit (the hook's `prompt` cannot say which box it came from). An interrupt after a submit (`justSent`) reads as a draft until the next submit or idle Ctrl-C, even when Claude did not put the prompt back; an interrupt with no Stop (Esc fires none) leaves `justSent` until the next turn's Stop. `justSent` is not kept across a hot reload. A background `claude -p` started after a turn ended fires its UserPromptSubmit while the session reads idle, and would end a picker. The drop of records older than the worker's start, and `composerStatusBefore`'s read, have no route test (a worker restart or a reload under the suite server); both fail toward a draft only if they do not run. An agent started by hand in an agent-less session is folded only from its first hook on this server. `typePrompt`'s draft refusal is a backstop no test reaches (every caller asks first), and loading `composer-drafts.json` at startup has no test (`keptValue` / `fromKept` are unit-tested). `handoffs/composer-drafts.json` keeps at most 500 sessions, dropping the first recorded, and a kept entry for a session that ended while the server was down stays until the cap: after a cold restart such a session reads as held, so the restart hold's "back" notice waits behind it until `BACK_TIMEOUT_MS`.


## Moved from CLAUDE.md (usage retro 2026-12-21, #811)
Detail that CLAUDE.md no longer carries; the operative rule stays there.

- (under #479 composer draft) `lib/composer-draft.js` folds the keys the WS input path forwards into the composer (measured per key, claude 2.1.325: CR sends, an IDLE Ctrl-C clears, Esc and a mid-turn Ctrl-C keep it, Up recalls history); anything unfollowed is UNKNOWN = a draft. Esc Esc, `/rewind` or an unfollowed control key may open a picker or mode that writes INTO the box; a CR on an unknown box, a `/` line or an unknown status is only a possible submit: those states end only on UserPromptSubmit. Only the FIRST frame of a `waiting` period goes to the selector unfolded (an approval fires no hook: the rest fold, uncertain); a session whose agent declares no `readiness.composer` (a plain shell) is not folded; a UserPromptSubmit ends a picker only from `idle`/`active` (a nested `claude -p` inherits the hook variables); the status is seeded from the worker's row (it announces only changes); unmeasured keys fail closed.
- (under #193 inputDropped / reconnect buffer) `giveUp` tallies what was **lost**, latches unconditionally, clears the buffer **before** the close.
- (under #430 blocking-prompt answer loop) A key inside Claude's startup window is undone by a redraw onto `No, exit` - a pre-timed CR killed the agent 3/3.
- (under #430 blocking-prompt answer loop) read off the LATEST caret+CHA redraw of the last dialog in the carry; one key per quiet period (`answerGapMs`, restarted by every chunk while a known member is matched)
- (under #418 DA1 / node-pty pin) Upgrading needs a worker-side CPR plan first. worker-blocking-prompt and worker-submit-cr snapshot INSIDE the hold (fixed sleeps): a reply must rework them.
- (under #316 menu-state) ...so a false positive skips a prompt." (the restart hold's `canPrompt` gate on an `inMenu` session)
- (under #147/#404 readiness) Every agent TUI folds a read into a paste and swallows a trailing CR (Claude from ~80 chars).

## Claude 2.1.355 draws its footers in lower case (#835, 2026-12-22)

Measured on the rig (`probe-trust-prompt.js capture` and `family`, outside every trusted folder; `probe-menu-state.js`).

| screen | footer on 2.1.355 | matched before |
|---|---|---|
| folder trust (now titled `Trust this folder?`, same two rows) | `enter to confirm · esc to cancel` | no |
| external CLAUDE.md imports | `enter to confirm · esc to disable` | no |
| `/status`, `/usage` | `esc to close` | no |
| `/config` | `esc to go back` | no |
| `/model` | `esc to cancel` | no |
| Agent View | `enter to return` | yes |

With `/Enter to confirm/` `matchBlockingPrompt` returned null: the session read as ready, and a prompt's CR confirms
`No, exit`. The footer is matched in either case now (the shape gates keep prose out). The panel footer takes `Esc`
or `esc` with a fixed verb list; the list is what keeps the spinner's `esc to interrupt` out. Idle, both slash
popups and a working turn do not read as a menu.

Checked end to end: the worker, with `WT_AUTO_ANSWER_BLOCKING_PROMPT=1`, answered folder trust then imports, the
session became ready and a prompt started a turn.

- To provoke the imports dialog, import a file the user's own memory does not already load, or it is never asked.
- The `family` mode's own walk can miss that second dialog (drawn before its read mark); the worker does not.
- Not re-measured: the usage-limit selector (it needs a real cap; its pattern already ignores case).

## The startup screens have a second drawing, with spaces (#993, 2026-12-28)

Same claude (2.1.358, one binary by hash), same console DLL, two drawings. The console passes bytes through unchanged
(checked), so claude chooses. Not the version, the login, the environment or the width: Home and Help draw the spaced
one in every combination tried; Office, Office-Tests and ShoshanaNew draw the old one. Why is not known, so expect either
anywhere. (`<c>` = the caret U+276F, `E` = ESC.)

| | caret row | the other row | highlight moved |
|---|---|---|---|
| old | `E[2G<c>E[4GNo,E[8Gexit` | `E[4GYes,E[9GI...` | both rows on one line, relative moves |
| spaced | ` <c> E[4GNo, exitE[m` | `   Yes, I trust this folder` (no CHA) | `E[4B\rE[4A`, then both rows on two lines |

`matchBlockingPrompt` returned null on the spaced one: a cloud session did not start there ("the CLI went quiet"), and a
normal session read as not blocked, where a prompt's CR confirms `No, exit`. The matcher now goes by the COLUMN a label
starts at, reached by a CHA or by spaces; the caret may have one ordinary space before its CHA, and still needs the CHA
(caret + U+00A0 is the composer).

Checked against the real CLI, one key per quiet period, in both drawings: folder trust, then the external-imports
screen, then the composer. The erase after the answer (`E[K` per row, from the top) makes `live` false.
