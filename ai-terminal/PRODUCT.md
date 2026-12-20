# Product

<!-- impeccable:product-schema 1 -->

<!-- Written for #704 from the repository (README, the Mission Control code, issues #501 #704 #705 #710
     #718) without an interview round. A line marked (inferred) is read from the code and the issues, not
     confirmed by the owner: correct it here, and only here. -->

## Platform

android

The same Flutter build also ships as a Windows desktop app, with the same Material 3 dark design language.
What changes between the two is layout and input (pointer and keyboard against touch), never the visual
language. The density rules for each live in DESIGN.md.

## Users

One person, the owner, runs many Claude Code sessions at once on several machines of their own, joined by a
private network. The companion is how they supervise that fleet:

- **At the desk** (Windows desktop, a wide window beside the work): Mission Control stays open, and a glance
  says whether anything waits on them.
- **Away from the desk** (an Android phone, sometimes a tablet): a push wakes them and they answer in a few
  taps, often by dictation, and often in Hebrew as well as English.

There is no second user and no team view. (inferred: the repository treats the owner as the only user.)

## Product Purpose

Mission Control exists so that dozens of agent sessions need the owner only where a person is required, and
so that the owner never has to open sessions one by one to find out where they are needed. Its four jobs,
in order (#704):

1. **See what needs me.** One screen (Now) shows every card that waits on the person, most blocking first,
   above the work that runs on its own.
2. **Answer fast.** A question is answered on its card, where it is shown: the recommended option is one tap
   and the full context is one expand away.
3. **Start work.** Work that nobody runs can be started from where it is listed.
4. **Trust the data.** What is shown is what the servers report. The screen never guesses that something
   is done, taken or stuck.

Success means the owner can tell at a glance which subject waits on them, with what they need to decide
and the options they have, and that every card behaves the same way each time (#718).

## Positioning

- **A client, never a second server.** Every state (status, waits, cards, their order, the counts) is
  derived by the web-terminal server and shown as reported. The app adds no agent-specific code and no
  second copy of a rule.
- **Agent-aware, not a screen scrape.** It knows what a session is waiting for, from hooks and transcripts,
  not from the pixels of a terminal.
- **One cluster, one answer.** Mission Control is computed on one authority server for the whole cluster,
  so every device sees the same cards.
- **Private by construction.** Push messages carry no content. The text is fetched afterwards over the
  owner's own network.

## Operating Context

- **Servers.** The web-terminal servers run on the owner's machines, one per machine, linked into a cluster.
  The app polls each one and follows the Mission Control authority.
- **Tracker.** Work items live in GitHub Issues (and Azure DevOps for some projects). Cards name the work
  item they are about.
- **Phone input.** Dictation through the compose bar, or through a Bluetooth headset microphone (#683).
  Read-aloud speaks the `## TL;DR` of a reply.
- **Sessions report their own state** (a wait, its target, a decision with options and a recommended one).
  Mission Control turns those reports into cards.

## Capabilities and Constraints

- **Dark theme only.** Material 3, with Dynamic Color deliberately off: the palette is pinned, so the app
  matches the web terminal.
- **The server owns state.** A colour, a label or an order the server did not report is a defect ("Report,
  don't predict", CLAUDE.md). The app owns only how a reported state looks.
- **Input behaviour is proven on real OS input**, never by a widget test (`tool/`, `scripts/rig/`).
- **Frame cost.** A Flutter frame is whole-window work. Every pulse in the app shares one 10 fps clock
  (`PulseClock`), and new animation must not add a ticker of its own.
- **Public repository.** Screenshots and captures are never checked in, because they name sessions,
  projects and machines.
- **Terminology:**
  - **card:** something that waits on the person (a question, a permission, a decision, a wait, an action,
    an ask).
  - **row:** work in progress.
  - **mission:** a lead session and the sessions under it.
  - **work item:** a tracker issue.
  - **held:** the screen holds still while the person answers (#649).
  - **Later:** a card is put off for a set number of hours.

## Brand Commitments

- **Names.** The app is "AiTerminal", the companion of Web Terminal. Its home is "Mission Control" and its
  main screen is "Now".
- **Colour.** The teal accent (#00D4AA) and the deep navy surfaces mirror the web terminal's own palette
  (`docs/COMPANION-APP-UI-SPEC.md` §0.1, now recorded in DESIGN.md).
- **Voice.** Plain, short, literal words that say what happened and what will happen ("Answered", "Later:
  hidden for 2 hours", "Not taken: ..."). No marketing tone and no exclamation marks. (inferred, from the
  shipped copy)

## Evidence on Hand

- **Code.** The shipped screens are in `ai-terminal/lib/screens/mission_control/` and the theme in
  `ai-terminal/lib/theme/`.
- **Issues.** Owner observations of how cards misbehave are recorded in #718 (logs from Dec 14-17), and the
  colour inconsistencies in #705.
- **No screenshots, testimonials or usage figures are checked in, and none should be invented.** Usage of
  the companion's screens is logged per machine (#608); it is read with the usage tools, not copied here.

## Product Principles

1. **What waits on the person comes first.** Their attention is the scarce resource. Everything that runs on
   its own folds below what needs them, and a glance must answer "does anything need me?"
2. **Show the report, never a guess.** A state, a fold or a return is caused by something a server
   reported, and the screen can say what. A timer alone never decides.
3. **Nothing moves under the hand.** While the person works through cards, the screen holds still. News
   waits behind one pill.
4. **The same thing looks the same everywhere.** One status vocabulary and one card lifecycle on every
   screen (DESIGN.md).
5. **Refuse and explain.** When the app cannot act or cannot know, it says so on the card. It never hides
   the card and never pretends.

## Accessibility & Inclusion

- **Right-to-left text.** Hebrew is laid out right-to-left wherever it appears (`directional_text.dart`).
- **Touch and screen size.** The phone is used one-handed and on the move. The target is Material's 48 dp
  minimum touch target (today some option chips are compact; see DESIGN.md), and text follows the system
  font scale.
- **Colour.** Never the only signal: every status colour has a label beside it (DESIGN.md, status
  vocabulary).
- (inferred) No formal WCAG target has been set. Text contrast aims at WCAG AA (4.5:1) on the dark surfaces.
