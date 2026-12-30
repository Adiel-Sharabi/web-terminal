---
name: AiTerminal - Mission Control
description: A dark, quiet control surface for one person supervising many agent sessions.
colors:
  background: "#121622"
  surface: "#16213E"
  surface-container: "#192743"
  surface-container-high: "#1E3050"
  outline: "#24405F"
  outline-variant: "#0F3460"
  on-surface: "#E0E0E0"
  on-surface-variant: "#8899AA"
  on-surface-disabled: "#4A5568"
  primary: "#00D4AA"
  on-primary: "#1A1A2E"
  primary-container: "#0D2E29"
  favorite: "#F2C14E"
  caution: "#FFB020"
  caution-container: "#2A2113"
  error: "#FF2D4B"
  error-container: "#2B0F16"
  signal-blue: "#6B9CF0"
  signal-green: "#44AA44"
typography:
  headline:
    fontFamily: "Roboto (Android), Segoe UI (Windows)"
    fontSize: "24sp"
    fontWeight: 700
    lineHeight: "32sp"
  title-large:
    fontFamily: "Roboto (Android), Segoe UI (Windows)"
    fontSize: "22sp"
    fontWeight: 500
    lineHeight: "28sp"
  title-medium:
    fontFamily: "Roboto (Android), Segoe UI (Windows)"
    fontSize: "16sp"
    fontWeight: 600
    lineHeight: "24sp"
    letterSpacing: "0.15sp"
  title-small:
    fontFamily: "Roboto (Android), Segoe UI (Windows)"
    fontSize: "14sp"
    fontWeight: 600
    lineHeight: "20sp"
    letterSpacing: "0.1sp"
  body-large:
    fontFamily: "Roboto (Android), Segoe UI (Windows)"
    fontSize: "16sp"
    fontWeight: 400
    lineHeight: "24sp"
    letterSpacing: "0.5sp"
  body-medium:
    fontFamily: "Roboto (Android), Segoe UI (Windows)"
    fontSize: "14sp"
    fontWeight: 400
    lineHeight: "20sp"
    letterSpacing: "0.25sp"
  body-small:
    fontFamily: "Roboto (Android), Segoe UI (Windows)"
    fontSize: "12sp"
    fontWeight: 400
    lineHeight: "16sp"
    letterSpacing: "0.4sp"
  label-large:
    fontFamily: "Roboto (Android), Segoe UI (Windows)"
    fontSize: "14sp"
    fontWeight: 500
    lineHeight: "20sp"
    letterSpacing: "0.1sp"
  label-medium:
    fontFamily: "Roboto (Android), Segoe UI (Windows)"
    fontSize: "12sp"
    fontWeight: 500
    lineHeight: "16sp"
    letterSpacing: "0.5sp"
  label-small:
    fontFamily: "Roboto (Android), Segoe UI (Windows)"
    fontSize: "11sp"
    fontWeight: 500
    lineHeight: "16sp"
    letterSpacing: "0.5sp"
rounded:
  small: "4dp"
  medium: "8dp"
  large: "12dp"
spacing:
  grid: "4dp"
  screen: "16dp"
  card: "16dp"
  list-row-vertical: "12dp"
  list-row-horizontal: "16dp"
  mc-list: "12dp"
  mc-card-gap: "10dp"
components:
  card:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.on-surface}"
    rounded: "{rounded.medium}"
    padding: "10dp 12dp 6dp 12dp"
  card-heading:
    textColor: "{colors.on-surface}"
    typography: "{typography.title-medium}"
  tag:
    textColor: "{colors.primary}"
    typography: "{typography.label-small}"
    rounded: "{rounded.small}"
    padding: "1dp 6dp"
  section-title:
    textColor: "{colors.on-surface}"
    typography: "{typography.title-medium}"
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.on-primary}"
    typography: "{typography.label-large}"
  folded-row:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.on-surface-variant}"
    typography: "{typography.body-small}"
    padding: "8dp 12dp"
  stale-banner:
    backgroundColor: "{colors.caution-container}"
    textColor: "{colors.on-surface}"
    typography: "{typography.body-small}"
    padding: "10dp"
  status-you:
    textColor: "{colors.caution}"
    size: "9dp"
  status-stuck:
    textColor: "{colors.error}"
    size: "9dp"
  status-working:
    textColor: "{colors.signal-blue}"
    size: "9dp"
  status-waiting:
    textColor: "{colors.on-surface-variant}"
    size: "9dp"
  status-done:
    textColor: "{colors.signal-green}"
    size: "9dp"
---

# Design System: AiTerminal - Mission Control

> **This file is the design SSOT of the companion app** (#704). A Mission Control change cites the section it
> follows. A change that needs a new rule edits this file in the same PR. The token VALUES are implemented in
> `lib/theme/app_theme.dart` and `lib/theme/status_colors.dart`. If those files and this one disagree, one of
> them is a bug: fix whichever is wrong, never both ways. Two colour
> tokens are new and not in the theme yet: `signal-blue` (#6B9CF0, today only a literal in
> `work_board_screen.dart`) and `signal-green` (#44AA44, today `StatusColor.idle`/`active`/`serverOnline`); #705
> adds them. Product truth (who, why, the jobs) lives in
> `PRODUCT.md` and is not repeated here.
>
> **"Today:" lines** record where the shipped code still differs from a rule here, naming the issue that
> brings it in line: #705 (status vocabulary) and #706 (the reason line). Delete a "Today:" line when that issue lands.

## Overview

**Creative North Star: "The Quiet Control Tower"** *(proposed by #704; the owner may rename it)*

A control tower watches many flights, and most of them need nothing. The tower speaks only when a pilot
needs clearance, and it says the same thing the same way every time, so the controller can tell what is
happening without reading. Mission Control works the same way for agent sessions:

- **Calm.** Dark, deep-navy surfaces, with one accent used only where you can act.
- **One meaning per colour.** Colour is kept for the few states that ask for a glance.
- **Literal words.** Every state, fold and return is labelled in plain words that say what happened.

The screen is an **Operate** surface. Ambition shows as precision and restraint: consistent positions,
consistent words, and no surprise motion. Things the owner rejects: a dashboard that moves under the hand,
colour that means one thing on one tab and another on the next, a card that comes back with no reason,
and "healthy" shown in the brand colour.

**Key Characteristics:**
- Dark only, Material 3, Dynamic Color off. The palette is pinned and mirrors the web terminal.
- Flat: depth comes from tonal surfaces and 1 dp hairlines, never from shadows.
- One accent (teal) that means "you can act here" or "selected".
- Five status colours, each always paired with its label.
- Density follows the device: an open, roomy reading column on desktop, and one decision per card face on
  the phone.

## Colors

A navy-black ground with cool grey text, a single teal accent for action, and a short, fixed list of signal
colours that mean one thing each.

### Primary
- **Signal Teal** (#00D4AA): the only accent. Used for filled buttons, text buttons, links, the selected
  navigation destination, focus, the cursor and selection. Text on it is **Ink Navy** (#1A1A2E). Its soft
  fill (#0D2E29) is for selected chips and accent containers. The theme aliases M3 `secondary` and
  `tertiary` onto it, so no stock widget brings in a second accent.

### Neutral
- **Night Ground** (#121622): the scaffold and app bar background, and the terminal background.
- **Deep Navy** (#16213E): cards, sheets, dialogs and the snackbar's resting surface.
- **Raised Navy** (#192743): chips and slightly raised fills.
- **High Navy** (#1E3050): menus, snackbars and tooltips.
- **Hairline Blue** (#0F3460): the 1 dp border of every card, plus dividers.
- **Active Outline** (#24405F): active borders, and the unreached part of a progress track.
- **Paper Grey** (#E0E0E0): primary text.
- **Mist Grey** (#8899AA): secondary text, meta lines, captions, and the `waiting` status. That is one
  meaning, not two: `waiting` is the no-signal status, and grey says "nothing here asks for a glance".
- **Ash Grey** (#4A5568): disabled text and icons.

### Signal colours (status only)
- **Needs-You Amber** (#FFB020): something waits on the person. Its container is #2A2113 (banners).
- **Fault Red** (#FF2D4B): something is broken or stuck. Its container is #2B0F16.
- **Working Blue** (#6B9CF0): something is moving on its own. New token (#705).
- **Done Green** (#44AA44): finished, delivered or taken.
- **Favourite Gold** (#F2C14E): a pinned favourite, and the star on a recommended option. It is a marker,
  never a status.

### Status vocabulary (normative, #705)

ONE vocabulary for every screen: the Now rows, mission cards, the Board, Sessions, session cards and chips.
A screen maps a source state to one of these five through one shared function, and never picks a colour
itself (#705 adds the test that enforces this).

| Status | Colour | Label (exact) | Dot | Means |
|---|---|---|---|---|
| `you` | Needs-You Amber #FFB020 | **Needs you** | pulses | A person must answer, approve, decide or do something before this moves. |
| `stuck` | Fault Red #FF2D4B | **Stuck** | solid | It should be moving and is not: an API error, a suspect wait, a stranded item. |
| `working` | Working Blue #6B9CF0 | **Working** | pulses | It is moving on its own right now. |
| `waiting` | Mist Grey #8899AA | **Waiting** | solid | It waits on something other than the person: another session, CI, a time, a usage cap. The reason line names what. |
| `done` | Done Green #44AA44 | **Done** | solid | Finished, delivered, or taken by the session. |

Idle has no colour of its own. An idle session that waits on nothing is `waiting`, with its label narrowed to
**Idle**. A narrower label may replace the word, and the colour always follows the row's status:

| Status | Narrower labels |
|---|---|
| `you` | **Question for you**, **Needs approval**, **In a menu** |
| `stuck` | **API error**, **Stranded**, **Suspect wait** |
| `waiting` | **Idle**, **Capped · resumes 14:05**, **Waits on others**, **Waits for test**, **Not started** |
| `done` | **Finished**, **Answered** |

How today's source states map into the vocabulary (the table #705 implements):

| Source (file) | `you` | `stuck` | `working` | `waiting` | `done` |
|---|---|---|---|---|---|
| Now pill `mcNowPillColor` (home_view) | `you` | `stuck` | `working`, any stage | `waiting` | - |
| Mission state `mcEffortColor` (effort_screen) | `needs-you` | `stuck` | `moving` | `waiting`, other | - |
| Board badge `mcBadgeColor` (board_view) | `you` | `suspect` | - | `legit`, `unknown` | - |
| Sessions row `mcRowDot` (sessions_parts) | `needs-you` | `stuck` | `moving` | other | - |
| Session status `StatusColor` (status_colors) | `waiting` | `api_error` | `working` | `idle`, `active`, capped | - |
| Reason `ReasonChip` (reason_chip) | `you`, `menu` | - | `working` | `self`, `external` | `done` |
| Attention `AttentionChip` (attention_chip) | `approval` | `apierror` | - | `idle` (its "Done" wording is retired: **Idle**) | - |
| Kid dot `mcKidDot` (sessions_parts) | `asksYou` | - | `working` | other | - |
| Check-in `CheckInChip` (reason_chip) | - | `stuck`, `lost` | - | other | - |
| Idle class `mcIdleClassLabel` (home_parts) | - | `stranded` | - | `waits-test`, `not-started` | `finished` |

**Done (#705):** the Mission Control functions (`mcNowPillColor`, `mcEffortColor`, `mcBadgeColor`,
`mcRowDot`, and `mcKidDot`) now read `WorkStatus` in `lib/theme/status_vocabulary.dart`, the one place that maps a
source state to a status, a colour and a label; `test/status_vocabulary_test.dart` fails when a Mission Control
file maps a state to a colour itself. **Still today:** no Mission Control dot pulses yet, and the classic
session cards still show working in orange (#FF9900) and waiting in pink-red (#E94560). Classic idle and active dots are green (the same as Done Green). ReasonChip and AttentionChip use that
pink for needs-you, and capped is #7AB3E8. `statusLabel` is empty for active and apiError. The McTag default is teal for every tag, the stage bar runs
from outline to teal, and no Mission Control dot pulses. Other maps (HandoffChip, `briefStateColors`, the
stage bar, the #7C879E and #A0AEC8 literals in `reason_chip.dart`) move into the vocabulary when #705 reaches
them; the Mission Control rows of the table above are done, the others follow.

**Server reachability** is a separate axis, shown only on machine and server marks. Target colours (#705):

| Reachability | Shown as |
|---|---|
| Reachable | No mark, or Mist Grey |
| Needs sign-in | Needs-You Amber, labelled **Sign in** |
| Unreachable | Fault Red, labelled **Unreachable · 3 min** (with the time) |

**Today:** online #44AA44, offline #AA4444, needs sign-in #DDAA44 (`StatusColor.server*`).

A server that did not answer is shown in two ways, on purpose:
- **Its machine mark is Fault Red**, because the link is broken.
- **A card or banner whose data came from it is amber** ("not heard from \<machine\>", the stale banner),
  because it warns the person that what they read may be old.

A machine's own identity colour (`serverColor`, set by its server) marks *which* machine, never *how* it is.

### Named Rules

**The One Accent Rule.** Teal means "you can act here" or "this is selected", and nothing else. Healthy,
running, progress and delivered are never teal. Test: cover every button and the selected destination; no
teal should be left on the screen.

**The Label Beside the Colour Rule.** No status is shown by colour alone. A dot or a tinted line always has
its label next to it, in a tag or in the meta line, so the screen reads the same in greyscale and to a
colour-blind eye.

**The One Amber Rule.** Caution amber (#FFB020) is the only amber. It means needs-you or a warning to the
person. **Today:** `kWarnAmber` #E0A030 (context and token warnings) and the classic `working` orange #FF9900
are second and third ambers. So are #DDAA44 (`serverNeedsAuth`) and the pink-red #E94560 (`StatusColor.waiting`)
and #AA4444 (`serverOffline`) besides Fault Red. Fold them into caution or into Working Blue when their screens are touched.

## Typography

**Fonts.** The platform's system sans: Roboto on Android and Segoe UI on Windows, with no brand face. The
app is read in quick glances, and the system face is the one the eye already reads fastest. Monospace is
used only for terminal output and the xterm lens, never for names or labels in Mission Control.

Text follows the system font scale (sp). Never fix a height that would clip a scaled label: give lines
`maxLines` plus an ellipsis instead.

### Hierarchy
- **Headline** (700, 24/32): the Now title only.
- **Title Large** (500, 22/28): app bar titles.
- **Title Medium** (600, 16/24): section titles (Needs you, In progress) and the question on a roomy card.
- **Title Small** (600, 14/20): a compact card's heading, and project names inside a folded list.
- **Body Large** (400, 16/24; 600 for a row title): the title of a Now row.
- **Body Medium** (400, 14/20): the doing line, action steps, to-do headlines and the counts line.
- **Body Small** (400, 12/16): meta lines (session · machine), the why line, folded rows and banners.
- **Label Large** (500, 14/20): buttons.
- **Label Medium** (500, 12/16): question headers inside a card.
- **Label Small** (500, 11/16): tags, chips and status labels.

**The Three Weights Rule.** Use 400 for reading, 600 for the thing to look at, and 500 for controls and
labels. Hierarchy comes from these weights and the role sizes above, never from a size picked for one screen.
The theme sets Title Small to 600 and the Now headline to 700 (#723; `test/design_tokens_test.dart` checks the colour, type, radius and spacing tokens). The context
sheet's question headers are teal at weight 600 (`card_context_sheet.dart`).

## Layout

One breakpoint: `AdaptiveHome.splitBreakpoint` = **900 logical px**, applied to the width Mission Control is
given (its `LayoutBuilder`), not to the device. A device's
class (phone or tablet at a shortest side of 600) is recorded for usage only and never changes layout.

**Desktop and wide (900 and up):**
- **Navigation.** A navigation rail on the left with labels: **Now, Browse, Resources** (#513: Mission
  Control is the app's one home; nothing swaps to another). At its top is **Start work** (#707), one
  persistent button, the same on every tab.
- **Now column.** Now is one centred column, **at most 900 wide**, with list padding 12 / 8 / 12 / 24
  (left / top / right / bottom).
- **Cards.** Cards are **roomy**: open on their first build, showing the full question, the context, every
  option with its consequence, and the reply box.
- **Sheets.** The card context sheet opens as a dialog at most **760** wide and 88% of the height. The answer
  sheet is always a full page, with its body capped at 760 wide.
- **Density.** Pointer density: compact chips and buttons are allowed.

**Phone (below 900):**
- **Navigation.** A bottom navigation bar: **Now, Browse, Resources** (#513). **Start work** (#707) is a floating button on every tab; it steps aside while a list scrolls down and returns on a scroll up. On Browse's Sessions the list's own New session button sits one button-height above it, never under it.
- **Content.** A single column with the same list padding. Both sheets open full screen.
- **Card face (#662).** A Now card's face shows **the question, the reason line, the recommended option as
  one tap (a tonal button with the gold star, its consequence under it), and Later**. **Show all** opens the
  full context (never clipped), every option with its consequence and the reply box, and so does a tap on the
  card (the context sheet stays under ⋮ More context); **Show less** folds it. The one-tap button drops the
  label's "(Recommended)": the star says it. A card folded on the phone opens when the window widens.
  The meta line (session · machine) sits on its own line, and Open session moves into the ⋮ menu, as does
  Answer when Show all opens the card's own options and reply box (else Answer stays on the row). A card
  with no recommended option has no one-tap answer, only Show all. An AskUserQuestion's recommended option
  is the server's mark (`recommended: true`, from Claude's "(Recommended)" in the label), never the app's
  reading of the label. `McAnswerCard.phone`, set by Mission Control's `LayoutBuilder`.
- **Touch targets.** At least **48 × 48 dp**, with 8 dp between them. Compact visual density is not used
  for anything tapped on a phone. **Today:** the option chips of a compact card (off Now) still use
  `VisualDensity.compact` on every platform.

**Now on the open screen (#1028, touch only).** Where the session list and a session would sit side by side
(`splitsNow`, `lib/util/window_layout.dart`: a touch window at least 600 wide and 480 high) and a card waits, Now
is two columns. With no card it stays one column, and the desktop keeps the Now above.
- **Left:** the same Now, in its phone form, at the session list's width. Each card is a short row (at least
  56 dp): the question on up to two lines, then session and age, or what was done with it ("Answered: ...",
  "Later", "no longer asked"). The selected row is filled with the primary container. A row keeps its height when
  its card is answered, so the list holds still.
- **Right:** the selected card in full (the same card widget; a question shows its whole selector, two previews
  side by side where they fit), then "Its last reply" and "Work items it names". A permission, close-out, draft or
  agent card has Open session only, never an approve button. In a reply box Enter adds a line and Send sends.
- **Selection.** The first open card is selected, so the pane is never blank, and it stays: a new card, a poll or
  a refresh never changes it. Once it is answered or gone, **Next: (its question)** is offered under it; nothing
  moves until it is tapped. None left: "Nothing else waits on you."
- **The list** closes with the button at the top of the pane; Back reopens it, and every unfold starts with it
  open. New session is an app-bar button here (a floating one would cover Send).
- **Fold and unfold.** Unfolding with a card's page open shows that card in the pane. Folding with words or picks
  waiting on a question or wait card opens its answer sheet; with a chosen card and nothing typed, Now scrolls to
  it and outlines it. Words and picks are one draft per card and question, shared by the sheet and the pane. A
  fold never sends, picks or approves anything.

**Spacing rhythm.** All spacing sits on a 4 dp grid.

| Where | Spacing |
|---|---|
| Between Now cards | 10 |
| Between a section title and its first item | 8 |
| Between sections | 8 to 12 |
| Inside a card | 2, 4 or 6 (6 below the header row) |
| Tag wrap | 6 across, 4 down |
| Outside Mission Control: screen padding, the generic card padding | 16 |
| Outside Mission Control: list rows | 12 × 16 |

Mission Control is denser on purpose: card padding is 10 top, 12 sides and 6 bottom, because the button row
supplies the rest.

**Now, top to bottom:**
1. **Header.** "Now" and one live counts line ("2 waiting on you · 5 in progress · 1 stuck", in amber when
   anything waits on the person, else "Nothing waits on you" in grey), with the search toggle.
2. **Since you looked (#709).** After 30 minutes or more away, ONE dismissible strip (neutral surface, 1 dp outline, no status colour: it names no state, it counts changes): "Since you looked, 3h ago: 2 new questions · 1 newly stuck · 4 cleared · 2 finished · 1 merged", most urgent first, only the parts that are not zero, and no strip when nothing changed. The X is 48 dp. Dismissing stores what was seen; closing the app unread keeps the change. Rule: `McSince` (`lib/services/mc_since.dart`), widget `McSinceStrip`, one insertion at the top of Now.
3. **Banners.** Stale data and a server that did not answer.
4. **Needs you.** Every card, owed ones first, in the server's order, then My to-do.
5. **In progress.** One row per live work item: dot, title, doing line, session · machine, status tag, and
   a ⋮ menu. **Grouped by Missions** (#513; a two-segment switch "Work items | Missions" beside the section
   title on the desktop, under it on the phone; offered only when the authority sends missions; the choice
   is kept on the device): one row per session the person started, with its live children behind an
   arrow, what it does, who in it asks, its open work by stage and its finished work as one muted line,
   then New session. A mission row opens the mission's page over Now. Needs you stays flat and first
   either way: the grouping never moves a card below what runs on its own.
6. **Everything else.** Folded into one line (finished · wait for test · not started · stranded · closed
   sessions) with Show / Hide.

The "N new · N done - show the latest" pill floats at the top, over the list, never inside it.

**The Held Screen Rule (#649).** While a card is on screen, no card leaves and nothing moves under the
person. New cards and finished ones wait behind the pill. The latest answer is taken only when the person
asks for it: the pill, Refresh, pull to refresh, or a notification tap. The first read after opening is held
too (#961). The counts line and the rows are live, because nothing is answered there. A notice above the cards
(the since strip, a stale banner, a machine chip) scrolls the header away instead of pushing the cards, and the
pill carries the warning sign while one stands. What a poll adds to a card's header stays on its one line. The
one exception: a card whose question itself changed shows both wordings and may grow.

## Elevation & Depth

Flat. There are no shadows on cards, sheets or bars. M3's surface tint is turned off (`surfaceTint`
transparent), so a raised surface never turns teal. Depth comes from three tonal steps:

| Step | Colour | Used for |
|---|---|---|
| 1 | Night Ground | the page |
| 2 | Deep Navy | cards and sheets |
| 3 | Raised or High Navy | chips, menus and snackbars |

Every card also has a 1 dp Hairline Blue border.

**Shadow Vocabulary.** There is one shadow: the floating "show the latest" pill (ActionChip elevation 4),
because it is the only thing that floats over content. Nothing else gets a shadow.

**The Gone Means Dim Rule.** A card the server no longer lists is drawn at **50% opacity** at the same
height, never removed while the screen is held. Dimming, not removal, is how "this went away" is shown.

## Shapes

| Radius | Used for |
|---|---|
| **12 dp** | Sheets (top corners only) and dialogs |
| **8 dp** | Cards, banners, row ink splashes |
| **6 dp** | Option row ink |
| **4 dp** | Tags, chips, badges |
| **3 dp** | Stage bars |

Borders are 1 dp. A tag's border is its colour at 60% alpha. Dots are circles: **9 dp** on Now rows and
**10 dp** on session cards. Nothing is pill-shaped except the floating "show the latest" chip.

## Components

### Cards (the signature component)

*Character: a single question that can be read from across the desk and answered without leaving it.*

Every card is one `mcWaitCard`. The same widget is drawn on every Mission Control screen: **roomy** on Now,
compact elsewhere. Tags take teal only when you can act on them; **Today:** McTag defaults to teal for
every tag, the project tag included. It is a Deep Navy surface with an 8 dp radius, a 1 dp Hairline Blue border, zero margin
(the list gives the gap), and padding of 10 top, 12 sides and 6 bottom.

**Anatomy of an answer card, top to bottom:**
1. **Header line.**
   - The work item (ref · title) in Mist Grey, shown only when it differs from the question.
   - Tags: the held state ("no longer asked", "not heard from \<machine\>", "the question changed"), "may be answered", and
     "severity N" in amber.
   - The age, right-aligned.
   - A compact card also shows a project tag and a kind tag, plus the fold chevron.
2. **Old words**, struck through in Mist Grey, when the session's question changed.
3. **The question**: Title Medium (roomy) or Title Small (compact), in full on a roomy card.
4. **The reason line (#706)**: why it waits now and what it blocks on ("Blocks the release of #703;
   waiting 2 h"). It is amber when the card blocks a session, otherwise Mist Grey. **Today:** the server's
   `why.text` plus "waiting: names".
5. **Options**, each with its consequence. The recommended option is marked with a Favourite Gold star and
   comes first on the phone face.
6. **Reply box**: one line and Send.
7. **Footer.**
   - The meta line: session · machine, in Mist Grey.
   - The actions: **Answer** (unless it answers inline), **Open session**, **Later** (1, 2, 4, 8 or 24 h),
     and a ⋮ menu with Tell it, Ask about this, More context and To my to-do.

**Action card** (a step the person must do): a "to do" tag and a "where" chip (place icon, amber), the
task as the title, numbered steps, "Done unblocks: ..." in amber, then **Done**, **Open session** and **Not
now** (the same Later action under another name).

**Supervisor card (#729)** (a recommendation or an escalated case, from `GET /api/supervisor/state`, after the
server's owed cards): a muted "supervisor" tag, the server's heading ("The supervisor proposes: ...", "The
supervisor asks" or "Stuck: ..."), what Approve does or the question, "Why you are asked: ...", the work item and
the raw text folded under Details, the session · machine line, then **Approve** (tonal), **Dismiss**, **Edit, then
send**, **Open session**, **Later** and ⋮ Tell the supervisor; a case has a reply box instead and **Nothing
needed**. Approve, Dismiss and Nothing needed fold into "Answering" (Take it back). The server cannot end a Later
of these, so that row only opens what was done, and a card the server stops listing is Gone, never "not heard
from".

**States:**
- **Disabled:** every button except Open session is off when the card is gone.
- **Focus:** the M3 focus ring in teal.
- **Opened from a notification (#702):** the card is scrolled into view and outlined in Signal Teal, 2 dp,
  for 4 s. **Today:** that outline's radius is 12 dp; the card's is 8.
- **Error:** a failed send shows a snackbar "Could not send: ...", and the card reopens.

### Card lifecycle (normative, #718)

Every card kind (question, permission, decision, wait, ask, action, close-out, unsent draft, background agent, to-do,
supervisor recommendation, supervisor case) follows ONE lifecycle. A close-out, an unsent draft and a background agent
(#732) are `you` cards that hold nobody up: tagged **close-out**, **unsent draft** or **background agent**, answered in their
session (Open session; an agent in no listed session has none), never in a second list. A single
Dart model owns it. The screen only draws the state the model gives, and has no fold or return logic of its
own.

| State | Shown as | Moves to |
|---|---|---|
| **Open** | The full card (anatomy above). | Answering, on an option or Send. Later, on Later. To-do, on To my to-do. Done-pending, on Done (action). Changed, Gone or Not heard from, on the server's report. |
| **Returned** | Open, with the report that brought it back as a reason line at the top (the rule below). | Exactly as Open. The reason line stays until the person acts or the server drops the card. |
| **Answering** | A folded row: "Answering: X", with **Take it back**. The undo window is 5 s (`kMcUndoWindow`). | Open, on Take it back. Sending, when the window ends. |
| **Sending** | A folded row: "Sending: X". | Answered, when the server accepts. **Returned (not sent)**, plus the error snackbar, when it refuses or fails. |
| **Answered** | A folded row with a check icon: "Answered: X". On a held screen it stays. Elsewhere it shows for 3 s (`kMcAnsweredShow`), fades over 0.5 s (`kMcAnsweredFade`) and leaves. | Gone, when the session took it. **Returned (not taken)**, only on a report (below). |
| **Later** | A folded row: "Later: hidden for 2 hours". | Open, on Bring back. Gone, when the server drops it. **Returned (Later ended)**, when the time is up and the server still lists it. |
| **To-do** | Leaves Needs you and becomes a row in My to-do. | Gone, on Done or Send back on the to-do, folded at once (#711). |
| **Done-pending** (action) | A folded row: "Done - checking" when the server can check the outcome, else "Done: told the session". | Gone, when the check passes or the session takes it. **Returned (check failed)**, when the check fails. **Returned (not told for sure)**, when a read started after Done still lists the card. Open, plus the error snackbar, when Done is refused. |
| **Changed** | The new words, with the old words struck through beside them and a new widget key, so typed text never lands on another question. | Open. |
| **Gone** | 50% opacity at the same height, tagged "no longer asked". All buttons are off except Open session. | Removed at the next show-the-latest. |
| **Not heard from** | As it was, tagged "not heard from \<machine\>". Never shown as gone. | Back to its state when the server answers. |

The rules every card follows:

**The Every Fold Opens Rule (#712).** Every folded row (Answering, Answered, Later, Done-pending) opens on a
tap and shows the card with the step that folded it. Only two folds can be undone: Answering (Take it back)
and Later (Bring back). Answered and Done-pending open read-only, showing what was sent and when, because a
delivered answer cannot be taken back.

**The Return Needs a Reason Rule.** A folded card comes back only because of a report, and comes back
showing that report as its reason line:
- **Not taken: "X" was sent, but the session still asks** (a read lists the card with a newer `saidAt`).
- **Not taken: the session did not take "X"** (the worker's `submitUnconfirmed`, #179, for an answer sent in
  the last 2 minutes, `kMcNotTakenWindow`, that no read has dropped yet).
- **Asked again: the session asks this again** (a read dropped the card, a later one lists it again with a
  newer `saidAt`).
- **The refusal's own words** (`"X" no longer asks that - nothing was sent`): a check refused the answer before anything
  was sent, from the card, the answer sheet or the ask dialog (#780). The card log names the check: `send-failed-<check>`.
- **Later ended: it still waits on you** / **Still listed: the Later did not hold.**
- **Back from your to-do.**
- **Still open: PR #703** (Done's check) / **Not told for sure: Done may not have reached the session.**

No clock ever returns a card. A read is judged only if it STARTED after the server took the action (the
model counts reads started; an action records the count when the server answers), so a read that raced the
action says nothing of it. "Not taken" needs proof the session did not take the answer: the worker's
`submitUnconfirmed`, or a read listing the card with a newer `saidAt` (the session ended a turn still
asking). That the server still lists the card some seconds later, with the same `saidAt`, is not proof: the
card stays folded. Nor is a drop: a card keeps its id across re-reports, and a peer that misses one read
leaves its cards out of it, so a card dropped and listed again with the same `saidAt` stays folded (an
answered card) or says only "Not told for sure" (a Done). A read whose home could not be read says
nothing of the cards the last home lists (that home, still on screen, is no evidence of what the server
lists now); Now judges the rest. The baseline `saidAt`
is the newest the app has seen for the card, never older than the card the tap held.

**The Done Must Be True Rule.** Done is offered only where it can be true. When the outcome can be checked
(a PR merged, an issue closed, CI green), the server checks it and the card waits in Done-pending. When it
cannot be checked, Done tells the session, and the session is the judge.

**The Cards Follow Their Session Rule (#713).** A card whose session closed or moved on is Gone. That is the
server's report, and the app never keeps a card alive past its session. A to-do follows it too: the server ends
an open to-do whose session closed (`ended`, only when that server was read) and lists it under Done saying
"Ended: its session closed", with no Reopen.

**The Laters Are the Server's Rule (#724).** The server reports every Later still running (`laters` on Now), so a
Later set on another device, or before an app restart, is a Later row here too, with Bring back. Bring back is
offered only on a server that sends that list (it has the route; an older one would answer 404). A to-do ticked
Done whose card is listed again says "Still waiting: you ticked the to-do done, but the session still asks"; Back
from your to-do is only for Send back. Every to-do and Done-pending entry carries a time, so the app lets go of it
once the server dropped its card.

**The Logged Fold Rule.** Every fold and every return is written to the app's UI event log
(`ui_events.dart`, the server's `card` UI event) with the card's session id and kind, its from and to states,
and a reason slug. Never the card id: it holds a session's name. A return that cannot name a reason is a
defect.

**The model.** `lib/services/mc_card_life.dart` owns it: `McLife` (the states), the pure table `mcCardStep`
(tested row by row in `test/mc_card_life_test.dart`, and replayed over /api/mc/now sequences in
`test/mc_card_replay_test.dart`), and `McCardLives`, held by `McFeed` (whose Now reads are the reports) and
reached by every card through `McQuestionScope`. It keeps the state by card id, so a card rebuilt, scrolled
away or drawn under another parent keeps it. #713 (cards follow their session) is still open.

### Buttons
- **Primary (Filled):** a Signal Teal fill with Ink Navy Label Large text. Used for one per surface at most:
  Send, Create.
- **Tonal (Filled tonal):** the primary action of a card (Done, a mission's remedy).
- **Text:** Answer, Open session, Show / Hide, Later.
- **Hover and press:** M3's state layers in teal.

### Tags and chips
- **Tag (`McTag`):** Label Small text in its colour, on a 1 dp border at 60% alpha, with a 4 dp radius and
  padding of 1 × 6. Teal is the default only for a tag the person can act on. A status tag takes its status
  colour, and a muted tag takes Mist Grey.
- **Option chips:** ActionChips on Raised Navy with a Hairline Blue border. The recommended option carries a
  14 dp gold star. The consequence is the tooltip on desktop and is visible once expanded on the phone.

### Rows
A Now row has a 9 dp status dot, the title (Body Large 600, one line), the doing line (Body Medium, one
line), the meta line (session · machine, Body Small, Mist Grey), its status tag on the right, and a ⋮ menu
(Open session, Mission page, Message, New session in this mission). A tap opens the work item, or the
mission when the row has no work item.

### Banners
- **Stale or unreachable:** a caution container with an amber icon and Body Small text that names when the
  data was read.
- **Offline:** a 4 dp left border in the reachability colour.

### Graphs and meters (#1034)
- **One series, one neutral line:** 2 dp in the text colour over a 10% fill; the past is solid, a forecast dashed. A line
  turns amber only when it is a warning (it runs out before the reset), and the sentence above the graph says so in words.
  A reference line is a hairline with its name on it. One axis, never two.
- **Readable without the graph:** the key figure and the forecast are text, a touch or hover reads any moment, and the
  values are listed in a table.
- **How it ends is written on the graph:** where the account runs out, an amber dashed line with the day and the time
  without it shaded up to the reset; else the part that goes unused, marked at the reset. Words sit on a plate of the card's
  colour, so no line runs through them.
- **Gauge (`RingGauge`):** how full one thing is, clockwise from the top with the figure inside. Neutral until the server's
  `level` says otherwise; then the ring and the label take the colour, and the label says the word ("Memory, very low").
- **At a glance:** one row a machine: an icon and its worst reading in words (else "Has room"), its sessions as a bar, its
  memory. A machine with room is neutral, so the one that has none is what the eye finds.
- **Unknown is "—"** or a sentence, never 0 and never an empty bar.

### Navigation
- **Wide:** a navigation rail with labels.
- **Phone:** an M3 navigation bar.
- **Browse (#513):** two places under one destination, switched by one segmented control at the top of
  Browse (the title of Board's bar; a strip above the session list's own bar): **Sessions** (the session list, with its split pane on a wide window: the sessions home
  that used to be a second home) and **Board** (the work items' board). Sessions is built the first time it
  is shown and then kept, hidden, with its pane emptied, so its filters, folds and scroll survive a switch.
  Settings "Open on" may start the app there instead of Now.
- **Both:**
  - The selected destination is the only teal in the bar.
  - System Back always works.
  - A page opened over Now keeps Now lit.

## Do's and Don'ts

### Do:
- **Do** take every colour from `AppColors` or `StatusColor` (or their #705 successor). Never write a
  `Color(0x...)` literal in a screen.
- **Do** map a state to its colour and label through the one status vocabulary above, with the label always
  beside the colour.
- **Do** keep teal (#00D4AA) for what can be acted on or is selected.
- **Do** put what waits on the person first, in the server's order, and fold everything that runs on its
  own below it.
- **Do** hold the screen still while a card is shown. News goes behind the "N new · N done" pill.
- **Do** give every fold and every return a visible reason, and log it.
- **Do** drive every pulse from `PulseClock`, behind a `RepaintBoundary`, faded with `FadeTransition`.
- **Do** use 48 dp touch targets on the phone, and let text follow the system font scale with
  `maxLines` and an ellipsis.

### Don't:
- **Don't** show healthy, running, progress or delivered in teal.
- **Don't** let a screen pick its own colour for a state: four functions doing that is the bug #705 fixes.
- **Don't** return a folded card on a timer alone, or remove a card from a held screen. Dim it at 50% and
  tag it.
- **Don't** add shadows, gradients or M3 surface tint. The one exception is the floating latest pill.
- **Don't** add an amber, red or green besides #FFB020, #FF2D4B and #44AA44 for status.
- **Don't** use a custom font or monospace for names in Mission Control.
- **Don't** start an animation ticker of your own. A Flutter frame is whole-window work.
- **Don't** offer Done where nothing can make it true.
