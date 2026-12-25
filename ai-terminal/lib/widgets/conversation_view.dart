/// The Chat lens — the centerpiece the owner wants over the raw terminal:
/// Claude's conversation rendered as a chat transcript instead of a VT100
/// screen.
///
/// User and agent turns must read apart at a glance, without reading the
/// text (#54) — via a COMBINATION of cues, never colour alone: a user turn
/// is the rarer, higher-signal landmark, so it pops — right-aligned, a
/// bounded bubble tinted with the app's own accent, fronted by a small "You"
/// tag. An agent turn is the calm, high-volume bulk, so it stays quiet —
/// left-aligned, near full width (so its code blocks and tool cards keep
/// real room instead of being squeezed into a narrow bubble), an
/// almost-transparent surface with only a thin left accent stripe in the
/// agent's OWN registry colour (`GET /api/agents` via `AgentCatalog` — never
/// hardcoded here), fronted by a small tag naming it. Fenced code blocks
/// render in their own tap-to-copy containers, tool calls as collapsed
/// chips, native text selection throughout (no markdown package — selection
/// is the whole point).
///
/// Data comes from `GET /api/sessions/:id/transcript`, backward-paginated
/// (newest-last per page; `before=<cursor>` walks further into history) via
/// `ApiClient.transcript()` / `TranscriptPage` / `TranscriptTurn` / `ToolUse`
/// (lib/api/api_client.dart, lib/api/models.dart).
library;

import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/foundation.dart' show listEquals;
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_markdown/flutter_markdown.dart';
import 'package:markdown/markdown.dart' as md;
import 'package:url_launcher/url_launcher.dart';

import '../api/agent_catalog.dart';
import '../api/api_client.dart';
import '../api/models.dart';
import '../services/session_repository.dart';
import '../theme/app_theme.dart';
import '../theme/pulse_clock.dart';
import '../theme/status_colors.dart';
import '../util/terminal_links.dart';
import '../util/text_direction.dart';
import 'empty_state.dart';
import 'format_utils.dart';
import 'pulsing_dots.dart';
// #54: reuses the SAME hex->Color parser SessionCard's agent chip already
// uses for GET /api/agents' colour field — one parser, not a second copy
// that could drift from it.
import 'session_card.dart' show parseAgentColor;
import 'waiting_banner.dart';
import 'app_bottom_sheet.dart';

/// Turns per page — matches the server's default.
const int _kPageSize = 50;

/// One fetch back over a gap between what is held and the newest page: the server's page cap.
const int _kGapPageSize = 200;

/// How close to an edge (in pixels) counts as "there" for pin-to-bottom and
/// load-older-on-scroll-to-top detection.
const double _kEdgeThreshold = 80;

/// Injectable transcript fetch signature — the default calls the real
/// (bridged) `ApiClient.transcript`; tests supply canned pages instead.
typedef TranscriptFetcher =
    Future<TranscriptPage> Function(
      String sessionId, {
      String? before,
      int? limit,
    });

/// Fetches one page of a subagent's transcript, already bound to a session — so a
/// nested subagent card can drill deeper with the same closure. Injectable for
/// tests; defaults to `ApiClient(session.server).subagent(session.id, …)`.
typedef SubagentFetcher =
    Future<SubagentPage> Function(
      String toolUseId, {
      String? before,
      int? limit,
    });

/// Every Task subagent in the transcript, in transcript order, de-duped by
/// tool_use id — the SSOT the pinned strip (#62) lists so a session's subagents
/// stay reachable however far the conversation has scrolled. Walks turns →
/// toolUses (there is no flat tool list); a tool is a subagent iff it carries a
/// [SubagentTrace] stub (`ToolUse.subagent != null`, server-stamped).
List<ToolUse> collectSubagents(List<TranscriptTurn> turns) {
  final out = <ToolUse>[];
  final seen = <String>{};
  for (final turn in turns) {
    for (final tool in turn.toolUses) {
      if (tool.subagent != null && seen.add(tool.id)) out.add(tool);
    }
  }
  return out;
}

/// #212 — which of [collectSubagents]'s list the strip actually PINS: the ones
/// still running, and nothing else.
///
/// #62 pinned subagents so they stay reachable however far the conversation has
/// scrolled, and the pin was unconditional — so every subagent a session ever
/// spawned stayed in a 42px full-width header for the rest of that session, and a
/// busy session's strip ends up 100% finished work. Reported from real use with six
/// chips pinned, every one of them already complete: *"a session that opened
/// subagents and already finished with them — they still on top."* A 7px dot was the
/// only thing separating "three agents are working right now" from "nine finished an
/// hour ago", while the row cost phone-height chat space permanently.
///
/// Same shape as #210's tail strip, which showed the FURNITURE: a strip that is
/// always on is least informative in exactly the state it spends most of its time in.
/// The strip appearing now MEANS something is running.
///
/// A FINISHED SUBAGENT IS NOT DELETED FROM THE UI - it keeps its inline
/// [_SubagentCard] in the transcript, which is the same drill-in sheet, at the place
/// the work actually happened. What it loses is the shortcut, and the shortcut is
/// what #62 was for: you want to check on an agent that is working NOW; one that
/// finished is something you go looking for deliberately.
///
/// BUT "one scroll away" OVERSTATES IT, and the first version of this comment said
/// exactly that while citing the wrong line for it. The `_SubagentCard` in
/// `_nestedRows` is the SUBAGENT SHEET's own nested rendering, not the transcript.
/// The transcript has two shapes and only one of them is inline:
///
/// * a turn with prose AND tool calls stays conversational, and the card is inline;
/// * a turn with NO prose and only tool calls is [isMechanicalTurn], which
///   `_MechanicalFold` folds behind a "N steps" marker that is COLLAPSED BY DEFAULT
///   (`_MechanicalFoldState._expanded = false`).
///
/// The second shape is the common one for a Task spawn, so for most finished
/// subagents the real cost is scroll AND EXPAND THE FOLD, not scroll alone. That is
/// still a route and it is still where the work happened, but it is a bigger price
/// than the first version of this claimed - and pinning six dead chips forever was
/// not the way to avoid paying it. Stated at its true cost so a future reader can
/// weigh it, and the widget tests now cover BOTH shapes rather than only the
/// flattering one. Caught in review, by checking the claim against the line it cited.
///
/// LABELS FOLLOW THE RENDERED SET, not the full one, because filtering changes the
/// sibling set a collision is disambiguated against — [subagentChipLabels] is applied
/// by the strip to whatever it is handed, so passing the filtered list is what keeps
/// "Explore 1 / Explore 2" numbering honest instead of numbering against ghosts.
///
/// KNOWN, AND DELIBERATELY THE SAFE DIRECTION. `running` is server-derived as "no
/// tool_result in this page AND not in the resolved-id set", and that set is built
/// from the transcript's **last 256KB** (`resolvedIdsTail` in server.js). So a
/// subagent whose tool_use sits at the end of a loaded history page, whose
/// tool_result fell on the next page, and which finished more than 256KB from the end
/// can still report `running: true`. That leaves ONE stale chip pinned — today's
/// behaviour for that one subagent, which is strictly better than today's behaviour
/// for all of them. The dangerous direction, a live subagent reading finished and
/// vanishing, would need a spurious result and cannot arise from a tail that is too
/// SHORT. PURE.
List<ToolUse> pinnedSubagents(List<ToolUse> all) =>
    all.where((t) => t.subagent?.running == true).toList();

/// #88 — whether a turn is MECHANICAL: the agent's step-by-step work rather than
/// anything it said. True only for an assistant turn that carries no prose at
/// all, just tool calls.
///
/// This rides the TYPED SHAPE (`text` empty + `toolUses` non-empty), never the
/// text itself. That matters twice over: string-sniffing for "looks like a tool
/// call" would misfire on an answer that merely discusses one, and because
/// `lib/transcript.js` and `lib/transcript-codex.js` emit the same turn type, one
/// rule covers Claude and Codex with no provider branch — the registry rule in
/// CLAUDE.md applied to rendering.
///
/// A turn with BOTH prose and tools stays conversational: it said something, and
/// its tool cards are already individually collapsed.
bool isMechanicalTurn(TranscriptTurn t) =>
    t.role == 'assistant' && t.text.trim().isEmpty && t.toolUses.isNotEmpty;

/// One row of the chat lens: either a single turn, or a run of consecutive
/// mechanical turns folded behind one marker (#88).
class TranscriptChunk {
  TranscriptChunk.turn(TranscriptTurn turn)
      : turns = <TranscriptTurn>[turn],
        mechanical = false;
  TranscriptChunk.mechanical(this.turns) : mechanical = true;

  /// The turns this row stands for — exactly one when [mechanical] is false.
  final List<TranscriptTurn> turns;

  /// Whether this row is a folded run of mechanical turns.
  final bool mechanical;

  /// Stable identity for this row, taken from its FIRST turn.
  ///
  /// Deliberately not derived from the whole run: on a live session the agent
  /// keeps appending tool turns, so a key covering every turn would change on
  /// each 4s poll and slam an expanded fold shut while the user was reading it.
  /// The first turn's tool-use id is immutable once the run exists.
  String get foldKey {
    final first = turns.first;
    if (first.toolUses.isNotEmpty) return first.toolUses.first.id;
    return first.ts ?? '${turns.length}';
  }

  /// Stable identity for a CONVERSATIONAL row, for the same reason [foldKey]
  /// exists one method up: a row carries expandable state (#32/#163's collapsed
  /// chip) and older pages are PREPENDED, which shifts every index. Matching by
  /// index then hands an expanded chip's State to whatever turn arrives at that
  /// position, so a chip the reader opened appears on an unrelated turn.
  ///
  /// Not [foldKey] itself: that one is allowed to collide (`'${turns.length}'`
  /// for a ts-less run), and a colliding key relocates the WRONG row. A turn's
  /// `ts` is its natural id but the wire permits null, so the text is folded in
  /// as the tiebreak — both are immutable once the turn is written, so this
  /// survives every refresh poll and every prepended page.
  ///
  /// A collision does not throw: a sliver keys children by INDEX, not against
  /// its siblings, so two equal keys simply both target the lower slot and the
  /// later element wins it while the earlier is deactivated — state loss, not
  /// an exception. Measured over 57,367 turns: no duplicate `ts|role|len|hash`
  /// tuple and no duplicate first tool-use id within a session.
  String get turnKey {
    final t = turns.first;
    if (t.toolUses.isNotEmpty) return 'tool-${t.toolUses.first.id}';
    return '${t.ts ?? ''}|${t.role}|${t.text.length}|${t.text.hashCode}';
  }

  /// Distinct tool names across the run, in first-use order — the marker's
  /// subtitle, so a fold says WHAT was done, not merely how much.
  List<String> get toolNames {
    final seen = <String>{};
    final out = <String>[];
    for (final t in turns) {
      for (final tool in t.toolUses) {
        if (seen.add(tool.name)) out.add(tool.name);
      }
    }
    return out;
  }
}

/// Folds each run of consecutive mechanical turns into one [TranscriptChunk],
/// leaving conversational turns as single chunks. PURE, so the folding rule is
/// unit-testable without pumping a widget.
///
/// Runs are folded even when only one turn long: the point is a transcript whose
/// rows are all either something said or one compact "did N things" marker, and
/// a lone tool turn is no more readable than a pair.
List<TranscriptChunk> groupTranscriptTurns(List<TranscriptTurn> turns) {
  final out = <TranscriptChunk>[];
  var run = <TranscriptTurn>[];
  void flush() {
    if (run.isEmpty) return;
    out.add(TranscriptChunk.mechanical(run));
    run = <TranscriptTurn>[];
  }

  for (final t in turns) {
    if (isMechanicalTurn(t)) {
      run.add(t);
    } else {
      flush();
      out.add(TranscriptChunk.turn(t));
    }
  }
  flush();
  return out;
}

/// How long an unmatched optimistic echo may linger once it is eligible to
/// expire at all — see [echoTimeoutRuns].
const int kEchoTimeoutMs = 90000;

/// Whether the echo safety timeout is allowed to run for a session in this state.
///
/// An echo (#31) covers the window between "you pressed send" and "the agent
/// started that turn". While the agent is MID-TURN that window is unbounded: the
/// prompt sits QUEUED, and Claude writes a user message only when its turn STARTS,
/// so the echo is the only thing in the chat lens showing the prompt exists.
///
/// It used to expire on a flat 90s timer regardless, which silently deleted the
/// prompt from chat on any turn longer than that — i.e. most real ones. Reported
/// 2026-08-16: *"I add prompt … I can't see it in chat — it was entered during the
/// work."* The terminal legitimately had it and the chat did not.
///
/// So the timeout runs only once the session is genuinely finished with its turn,
/// where a prompt that has not appeared never will. `waiting` counts as busy: a
/// session blocked on a permission prompt or a question has not started the queued
/// turn either.
bool echoTimeoutRuns({required String status, required bool compacting}) =>
    !compacting && status != 'working' && status != 'waiting';

/// Whether a pending echo should be dropped now. Pure, so the rule is testable
/// without pumping the view or faking the clock.
bool shouldDropEcho({
  required bool matchedInTranscript,
  required bool timeoutRuns,
  required int ageMs,
}) =>
    matchedInTranscript || (timeoutRuns && ageMs > kEchoTimeoutMs);

final RegExp _wsRun = RegExp(r'\s+');

/// Normalizes text for echo↔transcript matching (trim + collapse whitespace),
/// tolerating the CR/LF and bracketed-paste reshaping the send path applies.
///
/// Orthogonal to [turnMatchKey]'s wrapper stripping and applied on top of it:
/// this handles how the bytes were RESHAPED in flight, that handles what the
/// harness ADDED around them.
String normEcho(String s) => s.trim().replaceAll(_wsRun, ' ');

/// The text an optimistic "Queued" echo (#31) is compared against for one
/// transcript turn, or `null` when this turn can never be an echo's real
/// counterpart.
///
/// **The raw turn text is not that value, and assuming it was is #149.** A
/// genuine prompt arrives with `<system-reminder>` blocks stapled on by the
/// harness, and a typed slash command arrives as a `<command-name>` /
/// `<command-message>` / `<command-args>` trio — so an equality match against
/// `text` never fires, the badge never clears, and (because the timeout is
/// deliberately held off while the agent is mid-turn, which is exactly when a
/// prompt gets queued) nothing else clears it either.
///
/// So the server publishes what the user actually TYPED and this reads it. One
/// owner for the rule — `lib/user-turn.js` — not a second copy here; the note in
/// `CLAUDE.md` about this file already carrying a weaker twin of the server's
/// `classifyUserTurn` predicted precisely this drift.
///
/// The three states of [TranscriptTurn.typedText] are three different answers:
/// * `null` — an older server that does not publish the field. Fall back to
///   `text` and behave exactly as this did before, so a newer companion never
///   regresses against a server that has not been deployed yet.
/// * `''` — a newer server stating positively that a human typed nothing here (a
///   teammate message, a task notification, hook feedback, a compaction summary).
///   No echo may ever match it.
/// * anything else — the characters the user typed.
String? turnMatchKey(TranscriptTurn turn) {
  if (turn.isAssistant) return null;
  final typed = turn.typedText;
  if (typed == null) return normEcho(turn.text);
  if (typed.isEmpty) return null;
  return normEcho(typed);
}

/// Whether the prompt [echoText] has already landed as a real turn in [turns].
///
/// The single comparison behind BOTH echo call sites — adding one (has it landed
/// already? then never show a badge) and reconciling one (has it landed now?
/// then drop the badge). They were two inline copies of the same broken
/// comparison, so fixing only the reconcile would have traded a stuck badge for a
/// duplicate bubble.
bool echoMatchesTurns(String echoText, Iterable<TranscriptTurn> turns) {
  final key = normEcho(echoText);
  if (key.isEmpty) return false;
  for (final t in turns) {
    if (turnMatchKey(t) == key) return true;
  }
  return false;
}

/// #950 - whether two served turns are the same transcript line. Turns have no id, and a
/// tool's result, a subagent's `running` and the server's verdict can change, so those are
/// left out.
bool sameTranscriptLine(TranscriptTurn a, TranscriptTurn b) {
  if (a.role != b.role || a.ts != b.ts || a.text != b.text) return false;
  if (a.toolUses.length != b.toolUses.length) return false;
  for (var i = 0; i < a.toolUses.length; i++) {
    final x = a.toolUses[i], y = b.toolUses[i];
    if (x.id != y.id || x.name != y.name || x.inputPreview != y.inputPreview) return false;
  }
  return true;
}

/// #950 - [held] brought up to date with [run], a slice that reaches the transcript's end, or
/// null when they share no turn (more arrived than the slice holds). The result starts where
/// [held] did, so the older-page cursor held with it stays right.
List<TranscriptTurn>? joinNewestTurns(List<TranscriptTurn> held, List<TranscriptTurn> run) {
  if (held.isEmpty) return null;
  bool shared(int h, int r, int n) {
    for (var i = 0; i < n; i++) {
      if (!sameTranscriptLine(held[h + i], run[r + i])) return false;
    }
    return true;
  }

  // [run] starts inside [held]: the longest overlap first.
  for (var k = math.max(0, held.length - run.length); k < held.length; k++) {
    if (!shared(k, 0, held.length - k)) continue;
    return [
      ...held.sublist(0, k),
      for (var i = 0; i < run.length; i++)
        k + i < held.length && _lostResult(held[k + i], run[i]) ? held[k + i] : run[i],
    ];
  }
  // [run] reaches further back than [held].
  for (var j = 1; j <= run.length - held.length; j++) {
    if (shared(0, j, held.length)) return run.sublist(j);
  }
  return null;
}

/// A page that stops between a tool call and its result serves the call without it.
bool _lostResult(TranscriptTurn held, TranscriptTurn served) {
  for (var i = 0; i < served.toolUses.length; i++) {
    if (served.toolUses[i].result == null && held.toolUses[i].result != null) return true;
  }
  return false;
}

class ConversationView extends StatefulWidget {
  const ConversationView({
    super.key,
    required this.session,
    this.onNoTranscript,
    this.fetchPage,
    this.fetchSubagent,
    this.submittedPrompts,
    this.retractedPrompts,
    this.onSubmitToSession,
    this.derivedCtxSink,
    this.selectionSink,
    this.bottomInset = 0,
  });

  /// #83 — where to publish the lens's CURRENT selected text ('' when none).
  ///
  /// Lifted for the same reason as [derivedCtxSink]: only this widget can see
  /// the selection (the `SelectionArea` is its own), but only the screen above
  /// can own a keyboard shortcut that works while the compose field holds focus.
  /// Publishing the text — rather than exposing the region — keeps the copy path
  /// a plain clipboard write with nothing to keep in sync.
  final ValueNotifier<String>? selectionSink;

  /// #194 Part 1 — how much of this view's BOTTOM is covered by something the
  /// parent floats over it (today: the terminal-tail strip). Everything this
  /// widget pins to its own bottom edge must clear that band.
  ///
  /// This is a parameter rather than the parent's problem because BOTH halves
  /// of the problem live in here. The list's own padding decides whether the
  /// newest message can be scrolled clear of the cover: pinned-to-bottom sits
  /// at `maxScrollExtent`, which aligns the list's END with the viewport's,
  /// so with only the default 8px of bottom padding the last ~70px of the
  /// newest answer is unreachable — not merely shifted, the way a Column slot
  /// would shift it. And the "New" pill and the jump-to-bottom FAB sit at
  /// `bottom: 12` inside this widget's own Stack, so an overlay painted by an
  /// ANCESTOR Stack covers them AND hit-tests first: the tap that should jump
  /// to the new message goes to the overlay instead. A mis-tap that navigates
  /// somewhere the user did not ask for is a defect, not a cosmetic overlap.
  final double bottomInset;

  /// Where to publish the transcript-derived ctx% (#74).
  ///
  /// The badges moved out of this widget and up into the session's meta bar, but
  /// only the chat lens can compute this estimate — it needs the turns. So the
  /// value is LIFTED rather than dropped: the bar reads it from here. Null in
  /// contexts that don't render a bar (tests, the subagent sheet).
  final ValueNotifier<int?>? derivedCtxSink;

  final Session session;

  /// Called once if the initial load 404s (no transcript for this session) —
  /// the caller (SessionScreen) falls back to the Terminal lens silently.
  final VoidCallback? onNoTranscript;

  /// Injectable for tests; defaults to `ApiClient(session.server).transcript`.
  final TranscriptFetcher? fetchPage;

  /// Injectable for tests; defaults to `ApiClient(session.server).subagent`.
  /// Drives the drill-in subagent panels on `Task` tool cards.
  final SubagentFetcher? fetchSubagent;

  /// Prompts the user just submitted in the compose bar (#31). Each is echoed
  /// immediately as a "Queued" bubble so the user sees their input registered
  /// even while Claude is still working, then reconciled away when the matching
  /// real transcript turn arrives.
  final Stream<String>? submittedPrompts;

  /// Echoes to take back: their prompt never left the device (#919).
  final Stream<String>? retractedPrompts;

  /// Submits an explicit prompt to the SESSION (the main agent's PTY) via the same
  /// path the compose bar uses. Lets the subagent drill-in sheet offer a "message
  /// session" input, mirroring what the terminal lens allows while a subagent runs —
  /// there is no channel to a specific subagent, so this reaches the session. Null in
  /// tests / contexts that don't wire it (the sheet then hides the input).
  final void Function(String)? onSubmitToSession;

  @override
  State<ConversationView> createState() => _ConversationViewState();
}

class _ConversationViewState extends State<ConversationView> {
  late final TranscriptFetcher _fetch = widget.fetchPage ?? _defaultFetch;

  final ScrollController _scrollController = ScrollController();
  List<TranscriptTurn> _turns = const [];

  /// #73 — the agent's task list, or null when it has none (no panel at all).
  /// Session state rather than page state: only the newest page reports it, and
  /// [_applyTaskList] is called on every fetch so it tracks even when the turns
  /// themselves did not change.
  List<AgentTask>? _taskList;
  String? _oldestCursor;
  bool _hasMoreOlder = false;
  bool _loadingInitial = true;
  bool _loadingOlder = false;

  /// One refresh at a time, so an older answer never lands over a newer one; a caller during
  /// one gets another run after it.
  bool _refreshing = false;
  bool _refreshAgain = false;

  /// Bumped when the held turns are thrown away: an answer asked before that is dropped.
  int _generation = 0;
  String? _error;
  bool _pinnedToBottom = true;
  bool _showNewPill = false;
  Timer? _pollTimer;
  final List<Timer> _scrollTimers = <Timer>[];

  /// Optimistic user-prompt echoes not yet reflected in the transcript (#31).
  final List<_PendingEcho> _pendingEchoes = <_PendingEcho>[];
  StreamSubscription<String>? _promptSub;
  StreamSubscription<String>? _retractSub;

  Future<TranscriptPage> _defaultFetch(
    String sessionId, {
    String? before,
    int? limit,
  }) {
    return ApiClient(
      widget.session.server,
    ).transcript(sessionId, before: before, limit: limit);
  }

  late final SubagentFetcher _subFetch = widget.fetchSubagent ??
      ((String toolUseId, {String? before, int? limit}) =>
          ApiClient(widget.session.server).subagent(
            widget.session.id,
            toolUseId,
            before: before,
            limit: limit,
          ));

  @override
  void initState() {
    super.initState();
    _scrollController.addListener(_onScroll);
    _promptSub = widget.submittedPrompts?.listen(_addEcho);
    _retractSub = widget.retractedPrompts?.listen(_removeEcho);
    _loadInitial();
    _setPolling(_shouldLivePoll(widget.session));
  }

  /// Whether the chat should live-poll the transcript tail while it is open.
  ///
  /// This used to be `status == 'working'`, which is the RIGHT signal for Claude —
  /// its hooks drive it to 'working' during a turn and back to idle after. But Codex
  /// has no hooks here, so its status never leaves 'active': the poll timer never
  /// started, and the chat only advanced when the parent happened to rebuild this
  /// widget. Measured on Office: one week-long Codex conversation whose terminal (the
  /// live PTY) had moved on to bug-hunter QA work while the chat lens sat on an
  /// email draft from 37 minutes earlier — same conversation, same instant, because
  /// nothing was refreshing the tail. Polling while 'active' closes that gap.
  ///
  /// 'active' only ever belongs to an agent session here (a plain shell has no chat
  /// lens), so this cannot start a poll for something that has no transcript. The
  /// cost is one bounded last-page fetch every 4s while a chat is open, and
  /// _refreshLastPage short-circuits via _turnListEquals when nothing changed.
  ///
  /// It does NOT make the chat mirror the terminal turn-by-turn: Codex writes an
  /// assistant MESSAGE only when a turn completes, so a long tool-heavy turn still
  /// shows the previous message until it finishes — then the chat catches up within
  /// one poll instead of hanging until the next rebuild.
  /// `compacting` is the third gate, and #115 is why. A /compact is LONG — the
  /// boundary this session wrote records `durationMs: 122091`, over two minutes —
  /// and the turn that ran it can end (Stop → armIdle → 'idle') while compaction
  /// is still going. That drops the status out of both cases above and stops the
  /// poll during the one window in which the transcript is guaranteed to change:
  /// the summary is rewritten, and any prompt queued meanwhile starts its turn
  /// and is finally written. A stopped poll there produces exactly the two
  /// symptoms reported together — the "Compacting…" indicator freezes because
  /// nothing re-renders it, and the prompt sent mid-compaction never arrives.
  ///
  /// Note what is NOT a bug: while the prompt is still QUEUED it is absent from
  /// the transcript on purpose. Claude writes a user message when its turn
  /// STARTS, so the terminal (which shows the composer/queue) legitimately has it
  /// before the transcript does — the same "the rollout is ground truth; the
  /// screen lies" rule the Codex work established. Chat must catch up when the
  /// turn starts, which is precisely what keeping the poll alive guarantees.
  static bool _shouldLivePoll(Session s) =>
      s.status == 'working' || s.status == 'active' || s.compacting;

  @override
  void didUpdateWidget(covariant ConversationView oldWidget) {
    super.didUpdateWidget(oldWidget);
    // #194 Part 1 — [bottomInset] growing means something (the terminal-tail
    // strip) just appeared over this view's bottom edge. The list's padding
    // grows with it, but `pixels` stays at the OLD maxScrollExtent, so a reader
    // who was pinned to the bottom is now scrolled UP by the strip's height and
    // the tail of the newest answer sits behind it — at the exact moment they
    // want to read it, since the strip appears when the turn ENDS. Nothing
    // guarantees a later event to correct it: polling stops on idle, and a
    // refresh with no new content scrolls nothing.
    //
    // Only when already pinned, so this can never drag a reader off something
    // they scrolled back to read — pinned-to-bottom already means "follow the
    // latest". It also removes a subtler hazard by construction: the strip is
    // ~90px, over `_kEdgeThreshold`, so a scroll notification coinciding with
    // the padding jump would have computed `atBottom` false and silently
    // unpinned at every turn end.
    if (widget.bottomInset != oldWidget.bottomInset && _pinnedToBottom) {
      _scrollToBottom(jump: true);
    }
    // A different PTY session id — or the SAME PTY session re-pinned to a
    // different Claude conversation — means everything we hold is stale, so
    // reload from scratch. /clear (and a /compact that starts a fresh session)
    // mints a new Claude session id → a new .jsonl the server now serves; the
    // PTY id doesn't change, so comparing only it left the chat showing the
    // pre-clear transcript forever (#35). Comparing old vs new (not the current
    // value against a constant) means this fires only on an actual change —
    // covers null→id, id→different, and id→null — never on every rebuild.
    // `agent` moves when a session's provider is first detected (null → 'codex'),
    // which changes WHICH transcript the server will serve for the same PTY id.
    // `agentSessionId` is the AGENT-NEUTRAL form of the same signal, and it is what
    // makes this work for Codex at all. `claudeSessionId` is null for every Codex
    // session, so when the server moved to a DIFFERENT rollout — which it legitimately
    // does, because a Codex transcript is discovered ("newest for this cwd") and Codex
    // writes a new one every run — nothing here changed and the cached turns survived.
    // The result was a chat lens showing yesterday's conversation next to a live
    // terminal. Comparing old vs new (never against a constant) keeps this firing only
    // on a real change, including null->id for a server too old to send the field.
    if (oldWidget.session.id != widget.session.id) _pendingEchoes.clear();
    if (oldWidget.session.id != widget.session.id ||
        oldWidget.session.claudeSessionId != widget.session.claudeSessionId ||
        oldWidget.session.agentSessionId != widget.session.agentSessionId ||
        oldWidget.session.agent != widget.session.agent) {
      _resetAndReload();
      return;
    }
    final wasPolling = _shouldLivePoll(oldWidget.session);
    final isPolling = _shouldLivePoll(widget.session);
    if (isPolling != wasPolling) _setPolling(isPolling);
    // Session is a plain value object created fresh on every repository
    // emission, so comparing a couple of fields (rather than the whole
    // object, which has no `==`) is the cheap, reliable "did anything
    // relevant change" signal — covers /ws/notify-triggered repo refreshes
    // without this view needing its own repository subscription.
    if (oldWidget.session.lastActivity != widget.session.lastActivity ||
        oldWidget.session.status != widget.session.status ||
        // #115 — compaction ENDING is the moment the transcript settles (the
        // summary is final, and a prompt queued during it has started its turn
        // and been written). Without this the catch-up waits on the next 4s
        // tick, and if the status also went idle in the same rebuild the gate
        // above has just stopped the timer — so nothing would refresh at all.
        oldWidget.session.compacting != widget.session.compacting) {
      unawaited(_refreshLastPage());
    }
  }

  @override
  void dispose() {
    _pollTimer?.cancel();
    _promptSub?.cancel();
    _retractSub?.cancel();
    for (final t in _scrollTimers) {
      t.cancel();
    }
    _scrollController.removeListener(_onScroll);
    _scrollController.dispose();
    super.dispose();
  }

  /// Takes back one echo: the newest with these words (#919).
  void _removeEcho(String text) {
    final norm = normEcho(text);
    final i = _pendingEchoes.lastIndexWhere((e) => normEcho(e.text) == norm);
    if (i >= 0) setState(() => _pendingEchoes.removeAt(i));
  }

  /// Adds an optimistic echo for a just-submitted prompt (#31). #951: the same words earlier
  /// in the conversation, or in another pending echo, are a different prompt.
  void _addEcho(String text) {
    final t = text.trim();
    if (t.isEmpty) return;
    DateTime? newest;
    for (final turn in _turns) {
      final ts = _turnTime(turn);
      if (ts != null && (newest == null || ts.isAfter(newest))) newest = ts;
    }
    setState(() {
      _pendingEchoes.add(_PendingEcho(t, DateTime.now().millisecondsSinceEpoch, newest));
      // Submitting re-pins: you sent this, so you want to watch it land — and
      // without it `_mayFollow` would swallow the scroll for a reader who had
      // paged up before typing, leaving their own prompt off-screen.
      _pinnedToBottom = true;
      _showNewPill = false;
    });
    _scrollToBottom();
  }

  static DateTime? _turnTime(TranscriptTurn t) => t.ts == null ? null : DateTime.tryParse(t.ts!);

  /// The turn that accounts for [echo]: its words, written after it was sent.
  TranscriptTurn? _landed(_PendingEcho echo) {
    final key = normEcho(echo.text);
    for (final turn in _turns) {
      if (turnMatchKey(turn) != key) continue;
      final ts = _turnTime(turn);
      if (ts == null || echo.after == null || ts.isAfter(echo.after!)) return turn;
    }
    return null;
  }

  /// Drops echoes once their real turn lands (dedupe) or after a safety timeout
  /// (so an unmatched echo never becomes a permanent ghost). Called whenever
  /// `_turns` is refreshed.
  void _reconcileEchoes() {
    if (_pendingEchoes.isEmpty) return;
    final now = DateTime.now().millisecondsSinceEpoch;
    final idle = echoTimeoutRuns(
      status: widget.session.status,
      compacting: widget.session.compacting,
    );
    // Oldest first: a turn accounts for one echo, so later ones with the same words
    // must be answered by a later turn.
    for (var i = 0; i < _pendingEchoes.length;) {
      final e = _pendingEchoes[i];
      final turn = _landed(e);
      if (!shouldDropEcho(matchedInTranscript: turn != null, timeoutRuns: idle, ageMs: now - e.at)) {
        i++;
        continue;
      }
      _pendingEchoes.removeAt(i);
      final ts = turn == null ? null : _turnTime(turn);
      if (ts == null) continue;
      for (final later in _pendingEchoes.skip(i)) {
        if (normEcho(later.text) == normEcho(e.text) && (later.after == null || ts.isAfter(later.after!))) {
          later.after = ts;
        }
      }
    }
  }

  void _resetAndReload() {
    _generation++;
    setState(() {
      _loadingOlder = false;
      _turns = const [];
      _oldestCursor = null;
      _hasMoreOlder = false;
      _error = null;
      _showNewPill = false;
      _pinnedToBottom = true;
    });
    _loadInitial();
    _setPolling(_shouldLivePoll(widget.session));
  }

  void _setPolling(bool enabled) {
    _pollTimer?.cancel();
    _pollTimer = enabled
        ? Timer.periodic(
            const Duration(seconds: 4),
            (_) => unawaited(_refreshLastPage()),
          )
        : null;
  }

  Future<void> _loadInitial() async {
    setState(() {
      _loadingInitial = true;
      _error = null;
    });
    final generation = _generation;
    try {
      final page = await _fetch(widget.session.id, limit: _kPageSize);
      if (!mounted || generation != _generation) return;
      setState(() {
        _turns = page.messages;
        _taskList = page.taskList;
        _oldestCursor = page.cursor;
        _hasMoreOlder = page.hasMore;
        _loadingInitial = false;
        _reconcileEchoes();
      });
      _scrollToBottom(jump: true);
      if (_refreshAgain) unawaited(_refreshLastPage());
    } catch (e) {
      if (!mounted || generation != _generation) return;
      if (e is ApiException && e.status == 404) {
        // The caller (SessionScreen) is expected to stop building this
        // widget in response — but don't leave it stuck showing an
        // indeterminate spinner forever on the off chance it doesn't.
        setState(() => _loadingInitial = false);
        widget.onNoTranscript?.call();
        return;
      }
      setState(() {
        _error = '$e';
        _loadingInitial = false;
      });
    }
  }

  Future<void> _loadOlder() async {
    if (_loadingOlder || !_hasMoreOlder) return;
    setState(() => _loadingOlder = true);
    final generation = _generation;
    try {
      final page = await _fetch(
        widget.session.id,
        before: _oldestCursor,
        limit: _kPageSize,
      );
      if (!mounted || generation != _generation) return;
      final hadClients = _scrollController.hasClients;
      final oldExtent = hadClients
          ? _scrollController.position.maxScrollExtent
          : 0.0;
      // Reaching here NORMALLY means the user scrolled to the TOP to trigger
      // this fetch — never the bottom. But _onScroll's top/bottom edge
      // thresholds are two independent checks against the SAME pixel range,
      // so when the transcript is short enough to fit the viewport without
      // scrolling at all (oldExtent == 0 — nothing to scroll), they coincide:
      // the very first render (or a jump-to-bottom on load) can fire the
      // "at top" branch even though the reader never moved and is still
      // genuinely at the bottom. Only treat this as "the user left the
      // bottom" when there was actually something to scroll away from.
      final wasScrollable = hadClients && oldExtent > 0;
      setState(() {
        _turns = [...page.messages, ..._turns];
        _oldestCursor = page.cursor;
        _hasMoreOlder = page.hasMore;
        _loadingOlder = false;
        // Assert this directly rather than trusting _onScroll's own
        // re-derivation: prepending a large page shifts scroll metrics before
        // the anchor jump below has run, and a stray scroll notification in
        // that window can otherwise misread the transient position as "at the
        // bottom" and latch _pinnedToBottom true — which is exactly what let
        // the next status refresh's _scrollToBottom() yank the view away from
        // the history the user just paged into (#47). Gated on [wasScrollable]
        // so the short-transcript edge case above leaves this alone — the
        // reader really is still at the bottom and must stay auto-following.
        if (wasScrollable) _pinnedToBottom = false;
      });
      if (hadClients) {
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (!mounted || !_scrollController.hasClients) return;
          final newExtent = _scrollController.position.maxScrollExtent;
          _scrollController.jumpTo(
            _scrollController.position.pixels + (newExtent - oldExtent),
          );
          // The jump above only preserves the user's reading position — it
          // must never be (mis)read as "the user reached the bottom" either.
          // Any onScroll-driven re-pin from the jump's own notification is
          // synchronous and already happened by the time jumpTo returns, so
          // this reasserts the true state (#47) — but only when wasScrollable
          // decided un-pinning was warranted in the first place; otherwise
          // _pinnedToBottom is already correctly true and must stay that way.
          if (wasScrollable && _pinnedToBottom) {
            setState(() => _pinnedToBottom = false);
          }
        });
      }
    } catch (_) {
      // Best-effort — scrolling again naturally retries via the listener.
      if (mounted && generation == _generation) setState(() => _loadingOlder = false);
    }
  }

  /// Refetches the last page and reconciles it into `_turns`. Skips the rebuild when
  /// nothing changed.
  Future<void> _refreshLastPage() async {
    if (_refreshing || _loadingInitial) {
      _refreshAgain = true;
      return;
    }
    _refreshing = true;
    try {
      do {
        _refreshAgain = false;
        await _refreshOnce();
      } while (mounted && _refreshAgain && !_loadingInitial);
    } finally {
      _refreshing = false;
    }
  }

  /// Two cases, keyed off the page's `hasMore`:
  ///  * `!hasMore` — this page IS the whole transcript, so it replaces what is held: a
  ///    /clear or /compact that shrank it must not leave the old turns showing (#35).
  ///  * `hasMore` — the newest page is a window that slides as turns arrive, so it is
  ///    joined on by the turns the two share, never by count (#950). Sharing none, more
  ///    arrived than one page holds: one bigger fetch back, and failing a join, what was
  ///    fetched replaces the held turns. Never a silent hole.
  Future<void> _refreshOnce() async {
    final generation = _generation;
    final TranscriptPage page;
    try {
      page = await _fetch(widget.session.id, limit: _kPageSize);
    } catch (_) {
      return; // best-effort background refresh
    }
    if (!mounted || generation != _generation) return;
    // #73 — BEFORE the turn-merge early-returns. A task's status can move without the
    // transcript's trailing window changing shape, and every one of the paths below
    // returns early when the turns compare equal; folding this in after them would make
    // the panel update only when the conversation happened to grow.
    _applyTaskList(page.taskList);
    var run = page.messages;

    if (!page.hasMore) {
      if (_hasMoreOlder) {
        _generation++; // an older page on its way is for a list that had more
        setState(() {
          _oldestCursor = null;
          _hasMoreOlder = false;
          _loadingOlder = false;
        });
      }
      if (!_turnListEquals(_turns, run)) _applyRefreshedTurns(run);
      return;
    }

    if (run.isEmpty) return;
    var joined = joinNewestTurns(_turns, run);
    if (joined == null) {
      TranscriptPage? older;
      for (var attempt = 0; attempt < 2 && older == null && _turns.isNotEmpty && page.cursor != null; attempt++) {
        try {
          older = await _fetch(widget.session.id, before: page.cursor, limit: _kGapPageSize);
        } catch (_) {}
        if (!mounted || generation != _generation) return;
      }
      if (older != null) run = [...older.messages, ...run];
      joined = joinNewestTurns(_turns, run);
      if (joined == null) {
        _generation++;
        _loadingOlder = false;
        _oldestCursor = older != null ? older.cursor : page.cursor;
        _hasMoreOlder = older != null ? older.hasMore : true;
        _applyRefreshedTurns(run);
        return;
      }
    }
    if (!_turnListEquals(_turns, joined)) _applyRefreshedTurns(joined);
  }

  /// Commits a refreshed task list, rebuilding only when something actually moved.
  /// [AgentTask] is a value type, so an unchanged list on the 4s poll costs one
  /// comparison and no rebuild — which is also what keeps the panel's expanded/collapsed
  /// state from being churned by polling.
  void _applyTaskList(List<AgentTask>? next) {
    final cur = _taskList;
    if (cur == null && next == null) return;
    if (cur != null && next != null && listEquals(cur, next)) return;
    setState(() => _taskList = next);
  }

  /// Commits a freshly-merged turn list from [_refreshLastPage] and follows the
  /// content: re-pin to the bottom when already there, else raise the "New"
  /// pill. Single owner of the apply+scroll step so both merge paths behave
  /// identically.
  void _applyRefreshedTurns(List<TranscriptTurn> turns) {
    setState(() {
      _turns = turns;
      _reconcileEchoes();
    });
    if (_pinnedToBottom) {
      _scrollToBottom();
    } else {
      setState(() => _showNewPill = true);
    }
  }

  /// `TranscriptTurn`/`ToolUse` have no `==` override, so the "did the tail
  /// actually change" check compares the fields that matter (role, text, ts, and each
  /// tool use's name/inputPreview and subagent running flag) by hand.
  ///
  /// #212 - `subagent?.running` IS one of the fields that matter, and it was not
  /// compared. That was survivable while `running` only tinted a 7px dot: the dot went
  /// stale and nobody could tell. It stopped being survivable the moment
  /// [pinnedSubagents] made `running` decide whether the strip RENDERS AT ALL.
  ///
  /// The failure it produced is precise. An assistant turn spawns three `Task`
  /// tool_uses; as each subagent finishes the server flips `running` false, but the
  /// turn's role, text, ts and every tool's name and inputPreview are unchanged - so
  /// this returned true, `_refreshLastPage` early-returned, `_turns` was never
  /// replaced, and the strip went on pinning subagents that had finished. It would
  /// self-heal only when the agent happened to emit a NEW turn; if the session went
  /// idle first, `_shouldLivePoll` stops the poll and the reported symptom persists
  /// exactly as before the fix. In other words the whole of #212 would have been
  /// invisible on a live session while passing every widget test. Caught in review.
  ///
  /// A tool's RESULT arriving is a comparable gap on this same list - a result landing
  /// with nothing else changing leaves the card's output stale. That predates #212 and
  /// is not what the strip reads, so it is named here rather than folded in.
  bool _turnListEquals(List<TranscriptTurn> a, List<TranscriptTurn> b) {
    if (a.length != b.length) return false;
    for (var i = 0; i < a.length; i++) {
      final ta = a[i];
      final tb = b[i];
      if (ta.role != tb.role || ta.text != tb.text || ta.ts != tb.ts) {
        return false;
      }
      // The server's verdict can change for the same text (#333: a server
      // updated under an open lens starts flagging a summary it did not before).
      if (ta.userKind != tb.userKind ||
          ta.compactSummary != tb.compactSummary) {
        return false;
      }
      if (ta.toolUses.length != tb.toolUses.length) return false;
      for (var j = 0; j < ta.toolUses.length; j++) {
        if (ta.toolUses[j].name != tb.toolUses[j].name ||
            ta.toolUses[j].inputPreview != tb.toolUses[j].inputPreview ||
            ta.toolUses[j].subagent?.running !=
                tb.toolUses[j].subagent?.running) {
          return false;
        }
      }
    }
    return true;
  }

  void _onScroll() {
    if (!_scrollController.hasClients) return;
    final pos = _scrollController.position;
    final atBottom = pos.pixels >= pos.maxScrollExtent - _kEdgeThreshold;
    if (atBottom != _pinnedToBottom) {
      setState(() {
        _pinnedToBottom = atBottom;
        if (atBottom) _showNewPill = false;
      });
    }
    if (pos.pixels <= pos.minScrollExtent + _kEdgeThreshold &&
        _hasMoreOlder &&
        !_loadingOlder) {
      unawaited(_loadOlder());
    }
  }

  /// #111 — every scroll here is DEFERRED (post-frame at minimum, and the open
  /// sequence re-fires at +150ms/+400ms), so a scroll DECIDED at one moment
  /// executes at a later one. If the reader took control in between, following
  /// through drags them off what they were reading. `_mayFollow` is that
  /// re-check, and it is applied inside every callback rather than once up
  /// front — the whole defect is the gap between deciding and moving.
  ///
  /// It reads `_pinnedToBottom` rather than a per-call flag so the explicit
  /// affordances stay correct BY CONSTRUCTION instead of by exception: tapping
  /// "New" or the jump FAB means "follow the latest again", so they re-pin
  /// first and then pass this check like any other follow.
  bool get _mayFollow =>
      mounted && _scrollController.hasClients && _pinnedToBottom;

  void _scrollToBottom({bool jump = false}) {
    if (jump) {
      // A ListView.builder only *estimates* maxScrollExtent until the tail
      // turns are actually laid out, so a single jump on open lands short and
      // leaves older messages showing. Jump now, again next frame, and twice
      // more after layout settles so we always end on the newest turn.
      void go() {
        if (!_mayFollow) return;
        _scrollController.jumpTo(_scrollController.position.maxScrollExtent);
      }

      WidgetsBinding.instance.addPostFrameCallback((_) {
        go();
        WidgetsBinding.instance.addPostFrameCallback((_) => go());
      });
      _scrollTimers.add(Timer(const Duration(milliseconds: 150), go));
      _scrollTimers.add(Timer(const Duration(milliseconds: 400), go));
      return;
    }
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!_mayFollow) return;
      _scrollController.animateTo(
        _scrollController.position.maxScrollExtent,
        duration: const Duration(milliseconds: 200),
        curve: Curves.easeOut,
      );
    });
  }

  /// The explicit "take me to the latest" action, shared by the New pill and
  /// the jump FAB. Re-pinning is the POINT, not a side effect: it is what makes
  /// the deferred scroll below survive `_mayFollow`, and it restores
  /// auto-following from here on.
  void _jumpToNew() {
    setState(() {
      _showNewPill = false;
      _pinnedToBottom = true;
    });
    _scrollToBottom();
  }

  /// Opens a subagent's live drill-in in a focused sheet (#62). Reuses the SAME
  /// paging path the inline card uses (`_subFetch` → `GET /subagent/:toolUseId`) —
  /// one fetch path, not a second. The subagent transcript is read-only (subagents run
  /// autonomously), but the sheet carries a "message session" input so you can type
  /// from here exactly as the terminal lens lets you — routed to the session via
  /// [onSubmitToSession], not a fictional per-subagent channel.
  void _openSubagentSheet(ToolUse tool) {
    showAppBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      showDragHandle: true,
      builder: (sheetCtx) => _SubagentSheet(
        tool: tool,
        subFetch: _subFetch,
        onSubmit: widget.onSubmitToSession,
      ),
    );
  }

  /// Approximate context-window % from the newest assistant turn's token count,
  /// used only when the live status line hasn't posted a real ctx (e.g. an idle
  /// session). Shown with a `~` to signal it's an estimate.
  ///
  /// #71 — the denominator comes from the SERVER (`metrics.ctxWindow`), never
  /// from here. It used to be a hardcoded 200000, which is right for most
  /// sessions and wrong for every extended-context one: a 1M session at 45%
  /// computed 450000/200000 = 225%, clamped to 100, and sat pinned at `~100%`
  /// for most of its life. "How big is the context window" is a fact about the
  /// model, so the client is the wrong owner of it.
  ///
  /// Returns null when the server reported no window — no denominator means no
  /// estimate. Guessing one is precisely the bug this replaced.
  /// Push the derived ctx% to the meta bar. Deferred to after the frame: this is
  /// called from build(), and writing a ValueNotifier synchronously there would
  /// mutate a listener's state mid-build.
  void _publishDerivedCtx() {
    final sink = widget.derivedCtxSink;
    if (sink == null) return;
    final v = _deriveCtxFromTranscript();
    if (sink.value == v) return;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) sink.value = v;
    });
  }

  int? _deriveCtxFromTranscript() {
    final m = widget.session.metrics;
    if (m?.ctx != null) return null; // live value wins
    final window = m?.ctxWindow;
    if (window == null || window <= 0) return null;
    for (var i = _turns.length - 1; i >= 0; i--) {
      final t = _turns[i];
      if (t.isAssistant && t.ctxTokens != null) {
        return ((t.ctxTokens! / window) * 100).round().clamp(0, 100);
      }
    }
    return null;
  }

  @override
  Widget build(BuildContext context) {
    if (_loadingInitial) {
      return const Center(child: CircularProgressIndicator());
    }
    if (_error != null) {
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(
                'Could not load the conversation.',
                style: Theme.of(context).textTheme.bodyLarge,
              ),
              const SizedBox(height: 4),
              Text(
                _error!,
                textAlign: TextAlign.center,
                style: Theme.of(context).textTheme.bodySmall?.copyWith(
                  color: Theme.of(context).colorScheme.onSurfaceVariant,
                ),
              ),
              const SizedBox(height: 12),
              OutlinedButton(
                onPressed: _loadInitial,
                child: const Text('Retry'),
              ),
            ],
          ),
        ),
      );
    }
    if (_turns.isEmpty && _pendingEchoes.isEmpty) {
      // The banner still belongs here: a session can be blocked before it has
      // produced any turn at all, and "No messages yet" would otherwise be the
      // whole story on a session that is actually waiting for the user.
      return Column(
        children: [
          if (widget.session.isWaitingOnUser)
            WaitingBanner(kind: widget.session.waitingFor!),
          const Expanded(
            child: EmptyState(
              icon: Icons.forum_outlined,
              title: 'No messages yet',
              subtitle: 'Claude\'s replies will appear here as a conversation',
            ),
          ),
        ],
      );
    }

    final working = widget.session.status == 'working';
    // #65: an overlay on top of status, exactly like apiError — never a
    // SessionStatus value. Takes priority over the plain "working" indicator
    // below when both apply, so a compaction mid-turn reads as what it is
    // rather than an ordinary slow turn.
    final compacting =
        SessionRepository.instance.compactingFor(widget.session.id)?.active ??
            false;
    final leadingLoader = _loadingOlder ? 1 : 0;
    // #88: rows are CHUNKS, not turns — a run of tool-only turns renders as one
    // fold. Recomputed per build (pure + cheap); the transcript is already fully
    // in memory, so there is nothing to cache and nothing to invalidate.
    final chunks = groupTranscriptTurns(_turns);
    // #163 — where each keyed turn row MOVED to. A sliver does not reconcile its
    // children by key on its own: it matches by index and, finding a different
    // key there, throws the old element away. So a bare ValueKey turns "the
    // expanded chip migrates to an unrelated turn" (measured) into "the
    // expansion is silently lost" — better, but still wrong, and older pages are
    // PREPENDED on every scroll to the top, which shifts every index.
    //
    // Built lazily and once per build: the delegate asks only for the handful of
    // realized rows, and most builds never ask at all. Backwards so the FIRST
    // row wins if two turns are genuinely indistinguishable (see [turnKey]) —
    // an ambiguous answer is the one case where some state loss is honest.
    //
    // Fold rows are deliberately not listed: `_MechanicalFold`'s own key is
    // allowed to collide, so relocating one could move the wrong row. They keep
    // exactly today's behaviour.
    Map<String, int>? rowIndexByKey;
    int? findRowIndex(Key key) {
      if (key is! ValueKey<String>) return null;
      rowIndexByKey ??= {
        for (var i = chunks.length - 1; i >= 0; i--)
          if (!chunks[i].mechanical) 'turn-${chunks[i].turnKey}': i,
      };
      final row = rowIndexByKey![key.value];
      return row == null ? null : row + leadingLoader;
    }
    // #212: the strip pins what is RUNNING. `collectSubagents` stays the complete
    // list — a finished subagent still renders its inline card in the transcript.
    // From the newest page's worth only: a turn older than that is no longer refreshed, so
    // its `running` may be stale for good.
    final subagents = pinnedSubagents(collectSubagents(
        _turns.sublist(math.max(0, _turns.length - _kPageSize))));
    // #74: the badges live in the session's meta bar now (so a terminal-lens
    // session gets them too); publish the estimate only this lens can compute.
    _publishDerivedCtx();
    return Column(
      children: [
        // #79: a session blocked on the user says so. Pinned ABOVE the transcript
        // rather than appended to it, because the defining symptom is that no new
        // turn arrives — an inline marker at the bottom would sit wherever the last
        // turn happens to be, and the user would have to scroll to find out that
        // nothing more is coming.
        if (widget.session.isWaitingOnUser)
          WaitingBanner(kind: widget.session.waitingFor!),
        // #62: the session's subagents pinned above the transcript so they stay
        // reachable no matter how far it scrolls. Hidden when there are none —
        // and, since #212, when none of them is still RUNNING: an always-on strip
        // is least informative in the state it spends most of its time in, and a
        // finished subagent is still one scroll away on its own tool card.
        if (subagents.isNotEmpty)
          _SubagentStrip(tools: subagents, onOpen: _openSubagentSheet),
        // #73: the agent's task list, pinned above the transcript for the same
        // reason as the two above — progress you have to scroll to find is
        // progress you don't have. Renders nothing at all when there is no list,
        // which is the common case (every plain-shell session, and every agent
        // turn that never made a plan).
        if (_taskList != null && _taskList!.isNotEmpty)
          _TaskListPanel(tasks: _taskList!),
        Expanded(
          child: Stack(
            children: [
        // #27: one SelectionArea over the whole list so a mouse drag selects
        // across lines AND across message bubbles (individual SelectableText /
        // MarkdownBody islands could only select within themselves). The inner
        // bubbles render plain, non-selectable Text/Markdown and let this
        // ancestor own the selection; taps (tool-chip expand, code copy) still
        // pass through. Auto-scrolls while dragging past an edge.
        SelectionArea(
          // #83: publish what is selected so the screen above can copy it. The
          // callback fires on every drag update, so this is also what makes
          // "is there a selection right now" answerable at all.
          onSelectionChanged: (content) =>
              widget.selectionSink?.value = content?.plainText ?? '',
          child: ListView.builder(
          controller: _scrollController,
          padding: EdgeInsets.fromLTRB(0, 8, 0, 8 + widget.bottomInset),
          findChildIndexCallback: findRowIndex,
          itemCount: chunks.length +
              leadingLoader +
              ((working || compacting) ? 1 : 0) +
              _pendingEchoes.length,
          itemBuilder: (context, index) {
            if (_loadingOlder && index == 0) {
              return const Padding(
                padding: EdgeInsets.all(12),
                child: Center(
                  child: SizedBox(
                    width: 18,
                    height: 18,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  ),
                ),
              );
            }
            var i = index - leadingLoader;
            if (i < chunks.length) {
              final chunk = chunks[i];
              if (chunk.mechanical) {
                return _MechanicalFold(
                  key: ValueKey('fold-${chunk.foldKey}'),
                  chunk: chunk,
                  subFetch: _subFetch,
                  agentId: widget.session.agent,
                );
              }
              return _TurnBubble(
                key: ValueKey('turn-${chunk.turnKey}'),
                turn: chunk.turns.single,
                subFetch: _subFetch,
                agentId: widget.session.agent,
              );
            }
            i -= chunks.length;
            // Trailing "Claude is working…" indicator while the agent is
            // mid-turn — superseded by "Compacting conversation…" (#65) when
            // both apply.
            if (working || compacting) {
              if (i == 0) {
                return compacting
                    ? const _CompactingIndicator()
                    : const _WorkingIndicator();
              }
              i -= 1;
            }
            // Optimistic echoes of prompts queued while Claude works (#31).
            return _PendingEchoBubble(text: _pendingEchoes[i].text);
          },
        ),
        ),
        if (_showNewPill)
          Positioned(
            bottom: 12 + widget.bottomInset,
            left: 0,
            right: 0,
            child: Center(
              child: Material(
                color: Theme.of(context).colorScheme.primary,
                borderRadius: BorderRadius.circular(AppShape.large),
                child: InkWell(
                  onTap: _jumpToNew,
                  borderRadius: BorderRadius.circular(AppShape.large),
                  child: Padding(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 14,
                      vertical: 8,
                    ),
                    child: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Icon(
                          Icons.arrow_downward,
                          size: 14,
                          color: Theme.of(context).colorScheme.onPrimary,
                        ),
                        const SizedBox(width: 6),
                        Text(
                          'New',
                          style: Theme.of(context).textTheme.labelLarge
                              ?.copyWith(
                                color: Theme.of(context).colorScheme.onPrimary,
                              ),
                        ),
                      ],
                    ),
                  ),
                ),
              ),
            ),
          ),
        // Jump-to-bottom button whenever scrolled up (even with no new content),
        // so you can always get back to the latest turn.
        if (!_pinnedToBottom && !_showNewPill)
          Positioned(
            right: 12,
            bottom: 12 + widget.bottomInset,
            child: FloatingActionButton.small(
              heroTag: 'chat-jump-bottom',
              backgroundColor:
                  Theme.of(context).colorScheme.surfaceContainerHigh,
              foregroundColor: Theme.of(context).colorScheme.primary,
              onPressed: _jumpToNew,
              child: const Icon(Icons.keyboard_double_arrow_down),
            ),
          ),
            ],
          ),
        ),
      ],
    );
  }
}

/// A slim header strip at the top of chat mode showing the folder plus, when
/// available, the live status-line metrics: context % and the 5h / 7d
/// rate-limit usage. Mirrors the Claude Code status line so you can gauge
/// context/limit pressure from the phone.
/// A left-aligned "Claude is working…" bubble with three pulsing dots, shown
/// while the session status is `working`.
class _WorkingIndicator extends StatelessWidget {
  const _WorkingIndicator();

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Align(
      alignment: Alignment.centerLeft,
      child: Container(
        margin: const EdgeInsets.fromLTRB(12, 4, 48, 4),
        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
        decoration: BoxDecoration(
          color: theme.colorScheme.surfaceContainer,
          borderRadius: BorderRadius.circular(AppShape.medium),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Text(
              'Claude is working',
              style: theme.textTheme.bodyMedium?.copyWith(
                color: theme.colorScheme.onSurfaceVariant,
              ),
            ),
            const SizedBox(width: 8),
            PulsingDots(color: theme.colorScheme.primary),
          ],
        ),
      ),
    );
  }
}

/// A left-aligned "Compacting conversation…" bubble (#65), shown in place of
/// [_WorkingIndicator] while `SessionRepository.compactingFor` reports the
/// session is compacting its context — an overlay on top of status, exactly
/// like an api-error, never a `SessionStatus` value. Reuses the same
/// pulsing-dots animation as [_WorkingIndicator] but with a distinct accent
/// (tertiary, plus a small icon) so a compaction pause doesn't read as an
/// ordinary slow turn.
class _CompactingIndicator extends StatelessWidget {
  const _CompactingIndicator();

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Align(
      alignment: Alignment.centerLeft,
      child: Container(
        margin: const EdgeInsets.fromLTRB(12, 4, 48, 4),
        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
        decoration: BoxDecoration(
          color: theme.colorScheme.surfaceContainer,
          borderRadius: BorderRadius.circular(AppShape.medium),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(
              Icons.compress_outlined,
              size: 14,
              color: theme.colorScheme.tertiary,
            ),
            const SizedBox(width: 6),
            Text(
              'Compacting conversation…',
              style: theme.textTheme.bodyMedium?.copyWith(
                color: theme.colorScheme.onSurfaceVariant,
              ),
            ),
            const SizedBox(width: 8),
            PulsingDots(color: theme.colorScheme.tertiary),
          ],
        ),
      ),
    );
  }
}

/// Markdown style for agent prose. Shared: the question overlay renders its
/// lead-up with this too (#108), so the two never drift into different bold or
/// heading treatments for the same text.
///
/// Originally a chat bubble. Fenced code blocks are split out
/// to [_CodeBlock] before markdown runs, so this mainly styles headings, bold,
/// italics, lists, links, inline code and blockquotes to match the bubble text.
MarkdownStyleSheet markdownStyle(
  ThemeData theme,
  TextStyle? body,
  TextStyle? codeSpan,
) {
  final base = body ?? const TextStyle();
  final fs = base.fontSize ?? 14;
  return MarkdownStyleSheet.fromTheme(theme).copyWith(
    p: base,
    pPadding: EdgeInsets.zero,
    a: TextStyle(
      color: theme.colorScheme.primary,
      decoration: TextDecoration.underline,
    ),
    code: (codeSpan ?? base).copyWith(fontSize: fs - 1),
    h1: base.copyWith(fontSize: fs + 8, fontWeight: FontWeight.bold),
    h2: base.copyWith(fontSize: fs + 5, fontWeight: FontWeight.bold),
    h3: base.copyWith(fontSize: fs + 3, fontWeight: FontWeight.bold),
    h4: base.copyWith(fontSize: fs + 1, fontWeight: FontWeight.bold),
    h5: base.copyWith(fontWeight: FontWeight.bold),
    h6: base.copyWith(fontWeight: FontWeight.bold),
    strong: base.copyWith(fontWeight: FontWeight.bold),
    em: base.copyWith(fontStyle: FontStyle.italic),
    listBullet: base,
    blockquote: base.copyWith(color: theme.colorScheme.onSurfaceVariant),
    blockquoteDecoration: BoxDecoration(
      color: theme.colorScheme.surfaceContainerHigh,
      borderRadius: BorderRadius.circular(4),
    ),
    codeblockDecoration: BoxDecoration(
      color: theme.colorScheme.surfaceContainerHigh,
      borderRadius: BorderRadius.circular(6),
    ),
  );
}

/// An optimistic echo of a prompt the user submitted but that hasn't shown up
/// in the transcript yet (#31). [at] is epoch-ms, used only to age out an echo
/// that never matched a real turn.
class _PendingEcho {
  _PendingEcho(this.text, this.at, this.after);
  final String text;
  final int at;

  /// #951 - only a turn written after this accounts for the echo: the newest time held when
  /// it was sent. Null (nothing held yet) lets any turn.
  DateTime? after;
}

/// Renders a queued/pending user prompt (#31): the same "pop" user-bubble
/// treatment as a real user turn (#54 — right-aligned, tinted with the app's
/// own accent), but with its text muted and a "Queued" clock tag, so the
/// state reads as provisional. Removed once the real transcript turn lands.
class _PendingEchoBubble extends StatelessWidget {
  const _PendingEchoBubble({required this.text});

  final String text;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Align(
      alignment: Alignment.centerRight,
      child: ConstrainedBox(
        constraints: BoxConstraints(
          maxWidth: MediaQuery.sizeOf(context).width * 0.78,
        ),
        child: Container(
          margin: const EdgeInsets.symmetric(
            vertical: 4,
            horizontal: AppSpacing.screenPadding,
          ),
          padding: const EdgeInsets.all(12),
          decoration: BoxDecoration(
            color: theme.colorScheme.primary.withValues(alpha: 0.08),
            borderRadius: BorderRadius.circular(AppShape.large),
            border: Border.all(
              color: theme.colorScheme.primary.withValues(alpha: 0.25),
            ),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.end,
            mainAxisSize: MainAxisSize.min,
            children: [
              _RoleTag(
                label: 'You',
                color: theme.colorScheme.primary.withValues(alpha: 0.6),
              ),
              const SizedBox(height: 6),
              Text(
                text,
                // #654: the same reading direction the landed turn will have.
                textDirection: textDirectionFor(text),
                style: theme.textTheme.bodyLarge?.copyWith(
                  color: theme.colorScheme.onSurfaceVariant,
                ),
              ),
              const SizedBox(height: 4),
              Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Icon(Icons.schedule,
                      size: 12, color: theme.colorScheme.onSurfaceVariant),
                  const SizedBox(width: 4),
                  Text(
                    'Queued',
                    style: theme.textTheme.bodySmall?.copyWith(
                      color: theme.colorScheme.onSurfaceVariant,
                    ),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// A parsed slash-command / skill invocation from a transcript turn (#32).
class CommandInvocation {
  const CommandInvocation({
    required this.name,
    required this.args,
    required this.body,
  });

  /// The command name without its leading slash (e.g. `task`).
  final String name;

  /// The user's arguments to the command (may be empty).
  final String args;

  /// The injected/expanded remainder (the full SKILL.md text) — hidden by
  /// default, shown only if the user expands it. Empty when there's nothing
  /// beyond the wrapper.
  final String body;
}

final RegExp _cmdNameRe =
    RegExp(r'<command-name>\s*/?\s*([^<]*?)\s*</command-name>');
final RegExp _cmdArgsRe = RegExp(r'<command-args>([\s\S]*?)</command-args>');
final RegExp _cmdWrapperRe =
    RegExp(r'<command-(name|message|args)>[\s\S]*?</command-\1>');

/// Detects a slash-command/skill invocation in a transcript turn (#32). Claude
/// Code injects the expanded skill as a user turn wrapped in
/// `<command-name>`/`<command-message>`/`<command-args>` plus the full SKILL.md
/// body; rendered verbatim it floods the chat. Returns the command name, args,
/// and the (collapsible) body, or null when the turn isn't a command. Pure, so
/// the parsing is unit-testable.
CommandInvocation? parseCommandInvocation(String text) {
  final nameM = _cmdNameRe.firstMatch(text);
  if (nameM == null) return null;
  final name = nameM.group(1)!.trim();
  if (name.isEmpty) return null;
  final args = (_cmdArgsRe.firstMatch(text)?.group(1) ?? '').trim();
  final body = text.replaceAll(_cmdWrapperRe, '').trim();
  return CommandInvocation(name: name, args: args, body: body);
}

/// How a `role:user` transcript turn was actually authored. Claude Code stores
/// several kinds of NON-human content as `role:user` turns, and the transcript
/// exposes no flag to tell them apart from a real prompt — only the content
/// signature does. Left as-is they render as the human ("You"), which is exactly
/// the bug: a teammate agent's report shows up in your own chat bubble.
enum UserTurnKind {
  /// A prompt the human actually typed. Renders as "You" (unchanged).
  human,

  /// A message from ANOTHER Claude session (multi-agent / workflow run), injected
  /// as `Another Claude session sent a message:\n<teammate-message …>`, or as one
  /// of the two further wrappers `lib/user-turn.js` recognises for a message
  /// QUEUED mid-turn (#250): `<agent-message from="…">` and
  /// `<cross-session-message from="…" from-name="…">`.
  teammate,

  /// Harness-injected, not typed by the human: a `<task-notification>`, Stop-hook
  /// feedback, or a post-compaction summary.
  system,

  /// Harness-injected with NOTHING to sniff (#163) — above all, a skill expanded
  /// into a `role:user` turn carrying the whole SKILL.md and no wrapper at all.
  ///
  /// **Unreachable from [classifyUserTurn], on purpose.** There is no signature
  /// to match: measured skill bodies open with `Base directory for this skill:`,
  /// with a bare markdown heading, or with ordinary prose. The evidence is
  /// structural — the transcript record's `isMeta` flag — and only the server
  /// sees the record, so this kind arrives on the wire as `TranscriptTurn.userKind`
  /// and nowhere else.
  meta,
}

/// The server's own verdict for a `role:user` turn, mapped onto the render
/// treatments this file knows about, or `null` when there is no verdict to read
/// — an older server, or a Codex turn — in which case [classifyUserTurn] decides
/// exactly as it always did.
///
/// `command` maps to [UserTurnKind.human] deliberately: the server's classifier
/// is stronger than this one and names a slash command as its own kind, but a
/// slash command IS the user's own turn, and #32's collapsed chip renders on the
/// human branch. Mapping it anywhere else would silently delete that chip.
UserTurnKind? userTurnKindFromWire(String? kind) => switch (kind) {
      'human' || 'command' => UserTurnKind.human,
      'teammate' => UserTurnKind.teammate,
      'system' => UserTurnKind.system,
      'meta' => UserTurnKind.meta,
      _ => null,
    };

/// The one line a folded compaction summary shows (#333); tap to read it all.
const String kCompactionChipLabel = 'Earlier conversation summarised';

/// How much of an injected turn's first line the chip shows before eliding.
const int _kInjectedLabelMax = 72;

/// The harness's `<system-reminder>` blocks — context stapled onto a turn, never
/// part of what the turn SAYS. `lib/user-turn.js` is the authority for the rule
/// and strips exactly these for its own `body`; the wire carries the turn's RAW
/// `text` (only `typedText` arrives stripped), so a client that renders an
/// injected turn has to strip them itself.
final RegExp _systemReminderRe =
    RegExp(r'<system-reminder>[\s\S]*?</system-reminder>');

/// An attachment note standing in for content that is not text — the
/// `[Image: original 1080x2340, displayed at …]` line the harness writes ahead of
/// a body. It is real content (so it stays in the body) but it names nothing, so
/// it is skipped when picking a LABEL and only used as one if the turn holds
/// nothing else.
final RegExp _attachmentNoteRe = RegExp(r'^\[[Ii]mage\b[^\]]*\]$');

/// The readable content of an injected turn: [text] with the harness's
/// `<system-reminder>` blocks removed.
///
/// Empty when the turn was nothing but reminders — the same answer
/// `lib/user-turn.js` gives (it reports such a turn `system` with an empty body,
/// which is why a `meta` turn from a current server always has something left).
String injectedTurnBody(String text) =>
    text.replaceAll(_systemReminderRe, '').trim();

/// A one-line label for an injected turn that arrived with no wrapper to name it
/// (#163): the first non-empty line of its [injectedTurnBody], elided.
///
/// **Give it the STRIPPED body, not the raw turn text.** The label is the only
/// visible content until the chip is tapped, so a raw-text label is the whole
/// rendering — and measured over a local corpus's `meta` turns, the raw first
/// line is a dead one twice over: a turn that opens with a reminder block
/// rendered the literal `<system-reminder>` tag, and 70 that open with an
/// attachment note rendered image coordinates.
///
/// The body's first line is the only honest name available — the measured ones
/// read `Base directory for this skill: …`, `# Frontend Design`,
/// `## Context Usage`, `Continue from where you left off.` — and every one of
/// them tells the user what they are looking at. Inventing a name ("Skill") would
/// be wrong for the `## Context Usage` members of the same class, and this repo
/// pays more for confidently wrong than for plain.
///
/// Scans rather than `split('\n')`, and slices before trimming, because the body
/// this runs on can be a single 140 KB line.
String injectedTurnLabel(String text) {
  String? attachment;
  var i = 0;
  while (i < text.length) {
    final nl = text.indexOf('\n', i);
    final end = nl < 0 ? text.length : nl;
    final stop = end - i > _kInjectedLabelMax * 3 ? i + _kInjectedLabelMax * 3 : end;
    final line = text.substring(i, stop).trim();
    if (line.isNotEmpty) {
      // Only a WHOLE line can be an attachment note, and a sliced line is not
      // whole, so the test is skipped rather than run against a fragment.
      // A note longer than the slice would therefore become the label even
      // when real content follows it — measured across every injected turn on
      // this fleet, the longest note is well under 72 chars and none exceeds
      // the slice, so the case is unobserved rather than impossible.
      if (stop == end && _attachmentNoteRe.hasMatch(line)) {
        attachment ??= _elideLabel(line);
      } else {
        return _elideLabel(line);
      }
    }
    if (nl < 0) break;
    i = nl + 1;
  }
  // An attachment note is a poor label but an honest one, and for a turn that
  // holds nothing else it is the only thing there is to say.
  return attachment ?? 'Injected context';
}

String _elideLabel(String line) => line.length <= _kInjectedLabelMax
    ? line
    : '${line.substring(0, _kInjectedLabelMax - 1).trimRight()}…';

/// The classification of one `role:user` turn: its [kind], the [from] label
/// (the teammate's id, or a short system source), and the display [body] with
/// any injection wrapper stripped.
class UserTurnClass {
  const UserTurnClass(
      {required this.kind, required this.from, required this.body});

  /// human | teammate | system.
  final UserTurnKind kind;

  /// For [UserTurnKind.teammate], the sending agent's id (e.g. `J4b2`); for
  /// [UserTurnKind.system], a short source label (`Hook`, `Task update`,
  /// `Session continued`, `Command output`); '' for a human turn.
  final String from;

  /// The readable inner text with the injection wrapper removed. Equal to the
  /// input for a human turn (nothing to strip).
  final String body;
}

final RegExp _teammateIdRe = RegExp('teammate_id="([^"]*)"');
// --- #250: a peer's message has THREE wrappers, not one ----------------------
// Mirrors `lib/user-turn.js`, the OWNER of this rule (that file is the
// authority; keep this a faithful copy rather than a second, independently
// evolving one). Measured there over 1012 transcripts / 676 `queued_command`
// records: 35 carry `origin.kind: 'peer'` — 29 open with
// `<agent-message from="NAME">`, 6 with `<cross-session-message
// from="uds:\\.\pipe\LOCAL\cc-msg-…" from-name="NAME" from-mode="bypass">`.
// The second matters because of WHERE the readable name lives: its `from` is
// an opaque named-pipe path and the human name is `from-name` — hence the
// priority order below (from-name, then from, then the original
// teammate_id) and hence one tag list rather than a second branch.
final RegExp _teammateOpenRe = RegExp(
    r'<(?:teammate-message|agent-message|cross-session-message)\b[^>]*>');
final RegExp _teammateFromNameRe = RegExp(r'\sfrom-name="([^"]*)"');
final RegExp _teammateFromRe = RegExp(r'\sfrom="([^"]*)"');
final RegExp _teammateTagRe = RegExp(
    r'</?(?:teammate-message|agent-message|cross-session-message)\b[^>]*>');
final RegExp _taskTagRe = RegExp(r'</?task-[a-z-]+>');
final RegExp _taskAgentRe = RegExp(r'Agent "([^"]+)"');
final RegExp _commandTagRe = RegExp(
    r'</?(command-name|command-message|command-args|local-command-stdout'
    r'|local-command-caveat)>');

/// Terminal rendering instructions (SGR/CSI/OSC). A local command's output is
/// captured off a terminal, so it arrives carrying them — measured, 47 of the 61
/// such turns in a 1066-transcript corpus hold `ESC[2m` dim markers **in the raw
/// JSONL**. A chat lens is not a terminal, and these are never content.
///
/// Defensive here rather than load-bearing: the server strips escapes from every
/// turn's text before it reaches the wire (`lib/transcript.js` `_capTurnText`),
/// so this normally finds nothing. It mirrors `lib/ansi.js`, which is the single
/// owner on the server side — including the parameter range `[0-?]`, which is
/// ECMA-48's real one. A first draft wrote `[0-9;?]` here and let a colon-form
/// `ESC[38:5:196m` through.
final RegExp _ansiRe = RegExp(
    r'\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]');

/// Inner text of the first `<tag>…</tag>` in [s], trimmed, or '' if absent.
/// Non-greedy so a C++ `<uint32_t>` inside the body can't swallow the close tag.
String _innerTag(String s, String tag) {
  final m = RegExp('<$tag>([\\s\\S]*?)</$tag>').firstMatch(s);
  return m == null ? '' : m.group(1)!.trim();
}

/// Classifies a `role:user` turn as a real human prompt vs an injected non-human
/// turn (another session's message, a task-notification, hook feedback, or a
/// compaction summary), and strips the injection wrapper for display. PURE, so
/// the signature detection is exhaustively unit-testable. A turn that matches no
/// signature is [UserTurnKind.human] with `body == text` — the unchanged "You".
UserTurnClass classifyUserTurn(String text) {
  final t = text.trimLeft();
  // Another Claude session's message (multi-agent / workflow). The prose
  // preamble, the original `<teammate-message>` block, and #250's two
  // queued-message wrappers (`<agent-message>`, `<cross-session-message>`) are
  // all matched — the preamble is dropped and the inner content kept.
  //
  // The name is read off the OPENING TAG ONLY, never off the whole turn: a
  // teammate message carries someone else's prose, which can quote anything.
  if (t.startsWith('Another Claude session sent a message') ||
      t.startsWith('<teammate-message') ||
      t.startsWith('<agent-message') ||
      t.startsWith('<cross-session-message')) {
    final tag = _teammateOpenRe.firstMatch(t)?.group(0) ?? '';
    final id = _teammateFromNameRe.firstMatch(tag)?.group(1)?.trim() ??
        _teammateFromRe.firstMatch(tag)?.group(1)?.trim() ??
        _teammateIdRe.firstMatch(tag)?.group(1)?.trim() ??
        '';
    final body = t
        .replaceFirst('Another Claude session sent a message:', '')
        .replaceAll(_teammateTagRe, '')
        .trim();
    return UserTurnClass(kind: UserTurnKind.teammate, from: id, body: body);
  }
  // Harness task/agent notification injected as a user turn. Show ONLY the
  // agent's actual output (`<result>`), not the XML envelope (task-id,
  // tool-use-id, output-file, status, note, usage/token counts). Label it with
  // the agent's name from `<summary>` ("Agent \"X\" finished") when present.
  if (t.startsWith('<task-notification')) {
    final result = _innerTag(t, 'result');
    final summary = _innerTag(t, 'summary');
    final agent = _taskAgentRe.firstMatch(summary)?.group(1)?.trim() ?? '';
    // Fall back to the whole thing (tags stripped) only if there's no <result>.
    final body = result.isNotEmpty
        ? result
        : (summary.isNotEmpty
            ? summary
            : t.replaceAll(_taskTagRe, ' ').replaceAll(RegExp(r'\s+'), ' ').trim());
    return UserTurnClass(
        kind: UserTurnKind.system,
        from: agent.isNotEmpty ? agent : 'Task update',
        body: body);
  }
  // Stop-hook feedback fires on the user's behalf — not typed by them.
  if (t.startsWith('Stop hook feedback')) {
    final body = t.replaceFirst('Stop hook feedback:', '').trim();
    return UserTurnClass(kind: UserTurnKind.system, from: 'Hook', body: body);
  }
  // Post-compaction summary, re-injected as a user turn on continue.
  if (t.startsWith('This session is being continued')) {
    return UserTurnClass(
        kind: UserTurnKind.system, from: 'Session continued', body: t);
  }
  // #192 — a local command's OUTPUT, which the user did not type. `/compact`'s
  // stdout lands as a `role:user` turn and read as human, so it rendered in a
  // "You" bubble carrying the command's own text back as the user's words.
  //
  // BOTH copies of the rule need this branch, for different reasons, which is
  // why it is not "server-only" as the report assumed. The server's verdict
  // fixes the LABEL (`system` renders muted and left-aligned; `command` would
  // not, since [userTurnKindFromWire] maps it onto [UserTurnKind.human]). But
  // the rendered BODY comes from this classifier even when the server's kind
  // wins — see `displayText`, which reads `uclass.body` for any non-human turn —
  // so without this branch the bubble would show the raw wrapper TAGS. (Not the
  // escapes: the server already strips those from every turn's text before the
  // wire. The strip below is defensive, not the reason this branch exists.)
  //
  // Anchored on `startsWith`, never `contains`: in a 1066-transcript corpus 61
  // turns lead with the tag and exactly one merely mentions it — a genuine
  // prompt, asking how this very label is decided.
  if (t.startsWith('<local-command-stdout')) {
    final body = t
        .replaceAll(_commandTagRe, ' ')
        .replaceAll(_ansiRe, '')
        .replaceAll(RegExp(r'\s+'), ' ')
        .trim();
    return UserTurnClass(
        kind: UserTurnKind.system, from: 'Command output', body: body);
  }
  return UserTurnClass(kind: UserTurnKind.human, from: '', body: text);
}

/// Opens a tapped link in the system browser — http/https only
/// ([isLaunchableHttpUrl]); other schemes are ignored. Best-effort, never
/// throws into the widget tree.
///
/// No longer [visibleForTesting]: it now has a second real caller, the question
/// overlay's rendered lead-up (#108), which must route taps through THIS
/// function rather than its own launcher — the scheme guard is the only thing
/// stopping a `javascript:` href in agent prose from being launched, and a
/// second copy of that guard is a second place for it to be got wrong.
Future<void> openChatLink(String? href) async {
  if (!isLaunchableHttpUrl(href)) return;
  try {
    await launchUrl(Uri.parse(href!), mode: LaunchMode.externalApplication);
  } catch (_) {
    // No handler / launch refused — never crash the chat.
  }
}

// NOTE (#83): there is deliberately no custom `a` element builder here.
//
// A MarkdownElementBuilder can only return a Widget, and a widget cannot live
// inside a paragraph. Measured on flutter_markdown 0.7.7+1, rendering
// `see [example](url) tail` through a builder produces FOUR RichTexts — the
// sentence shattered into "see " | "example" | " tail" as separate render
// objects — where the native path produces one:
//
//   builder   -> ["see "]["example"][" tail"]   (3 paragraphs + the role tag)
//   onTapLink -> ["see "]["example" <-Tap][" tail"]  all in ONE paragraph
//
// The ancestor SelectionArea (#27) walks a paragraph, so a shattered sentence
// is one it cannot drag across — that is the reported "nothing highlights".
// The builder also attached the tap recognizer to the WRONG fragment (" tail"),
// so tapping trailing prose opened the link.
//
// The mechanism, for anyone tempted to register a builder anyway: in
// flutter_markdown 0.7.7+1, `visitElementAfter` output goes into the BLOCK's
// children list (builder.dart:564-576) and `_mergeInlineChildren` skips any
// non-Text child (:891-897) — so the widget is laid out as a block-level child at
// its INTRINSIC width, which is what the deleted ConstrainedBox was compensating
// for. Worse, the `else if (tag == 'a') { _linkHandlers.removeLast(); }` at :611
// sits behind `if (builders.containsKey(tag))` at :564, so registering ANY 'a'
// builder makes that pop unreachable and the link handler stays on the stack for
// the NEXT span — which is exactly why the recognizer ended up on the trailing
// prose. Note that hazard is not specific to 'a'; it is how the else-if chain is
// built.
//
// Links are rendered by the library's own onTapLink path instead (see the
// MarkdownBody call below). If you are tempted to reintroduce a builder to add a
// per-link affordance, it will silently reintroduce this: any affordance must be
// reachable from a TextSpan recognizer or from the SelectionArea's context menu,
// never from a widget in the text flow.

class _TurnBubble extends StatelessWidget {
  const _TurnBubble({super.key, required this.turn, this.subFetch, this.agentId});

  final TranscriptTurn turn;

  /// Lets a `Task` tool card drill into its subagent's turns (null in contexts
  /// with no session binding, e.g. some tests — those fall back to flat cards).
  final SubagentFetcher? subFetch;

  /// The carrying session's `Session.agent` id, looked up in [AgentCatalog]
  /// (`GET /api/agents` — the server's `lib/agents.js` registry is the single
  /// source of truth for an agent's label + tint; #54 never hardcodes a
  /// Claude/Codex palette here). Null for a plain shell or a test with no
  /// session binding — the role tag then falls back to a neutral label/colour.
  final String? agentId;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final isAssistant = turn.isAssistant;
    // Classify a user turn: a real prompt ("You") vs an injected non-human turn
    // (another session's message, a task-notification, hook feedback, compaction
    // summary). null for an assistant turn.
    final uclass = isAssistant ? null : classifyUserTurn(turn.text);
    // #163 — the SERVER's verdict wins whenever it sent one. `lib/user-turn.js`
    // is the authority for this rule and it has seen something this copy never
    // can: the transcript record's `isMeta` flag, the only thing separating an
    // injected skill body (the whole SKILL.md, no wrapper) from a prompt. A null
    // means no verdict was sent — an older server, or a Codex turn — and the
    // local classifier then decides exactly as it did before.
    final kind = isAssistant
        ? null
        : (userTurnKindFromWire(turn.userKind) ?? uclass!.kind);
    final fromHuman = kind == UserTurnKind.human;
    // "Incoming" (left, quiet) treatment for everything that isn't the human's
    // own turn — assistant AND injected non-human user turns.
    final incoming = !fromHuman;
    // #32: a slash-command/skill turn renders as a compact chip, not the whole
    // injected SKILL.md body. Only a human's own turn can be a slash command.
    final command = fromHuman ? parseCommandInvocation(turn.text) : null;
    // #163: an injection that arrived with NO wrapper carries exactly the same
    // content as a wrapped one — an expanded SKILL.md — so it gets exactly the
    // same collapsed chip. Anything else would make one body read two different
    // ways depending on how the harness happened to deliver it.
    //
    // Both halves come off the STRIPPED body. The chip's label is the only thing
    // visible until it is tapped, so labelling from the raw text put a literal
    // `<system-reminder>` tag (or an image note) where the turn's own name should
    // be, and the expanded body then kept reminder XML that every other injected
    // treatment strips.
    // #333: the summary Claude writes after compacting is folded the same way.
    // It runs to pages, nobody typed it, and shown in full it buried the real
    // prompts around it. Keyed on the server's flag, never on the text: a newer
    // Claude Code writes a preamble in front of the sentence a text match would
    // anchor on, which is how it came to read as "You" in the first place.
    final compaction = !isAssistant && turn.compactSummary;
    final injectedBody = (kind == UserTurnKind.meta || compaction)
        ? injectedTurnBody(turn.text)
        : null;
    final chipLabel = command != null
        ? (command.args.isEmpty ? '/${command.name}' : '/${command.name} ${command.args}')
        : compaction
            ? kCompactionChipLabel
            : (injectedBody == null ? null : injectedTurnLabel(injectedBody));
    final chipBody = command?.body ?? injectedBody ?? '';
    // Injected turns display their stripped inner body; human/assistant use the
    // turn text verbatim.
    final displayText = (kind != null && !fromHuman) ? uclass!.body : turn.text;
    // Never split a body that is about to be collapsed anyway — the whole point
    // of the chip is that a 140 KB skill body costs nothing until it is asked for.
    final segments =
        chipLabel == null ? _splitCodeBlocks(displayText) : const <_Segment>[];
    // #654: ONE reading direction for the whole message, so a Hebrew reply with
    // English terms, paths and an English `## TL;DR` heading reads right to left
    // throughout instead of switching edge paragraph by paragraph. Code blocks
    // keep their own left-to-right layout (_CodeBlock). Never read for a body
    // about to be collapsed into a chip: that costs nothing until it is opened.
    final proseDir =
        chipLabel == null ? textDirectionFor(displayText) : TextDirection.ltr;
    Widget inProseDirection(Widget body) {
      if (proseDir == TextDirection.ltr) return body;
      final laidOut = Directionality(textDirection: proseDir, child: body);
      // An incoming turn's column starts at the LEFT edge; a right-to-left message
      // starts at the right one. The user's own bubble already ends its column
      // at the right, and an Align there would widen a short prompt's bubble.
      return incoming
          ? Align(alignment: Alignment.topRight, heightFactor: 1, child: laidOut)
          : laidOut;
    }
    // #54: user text is full-strength on BOTH sides now — the old "muted on
    // the right" treatment read as *lower* priority, exactly backwards: the
    // user's own turns are the rarer, higher-signal landmark, so they must
    // pop, not fade. The distinction is carried by alignment + the bubble
    // treatment below instead.
    final bodyStyle = theme.textTheme.bodyLarge;
    final codeSpanStyle = bodyStyle?.copyWith(
      fontFamily: 'monospace',
      // #83 — this alpha is load-bearing, not decoration. Flutter paints the
      // selection highlight into the paragraph FIRST and the text (including a
      // span's `backgroundColor`) on top, so an OPAQUE span background hides the
      // highlight underneath it completely. With the opaque colour this used to
      // be, dragging across a path in inline `code` selected it correctly — the
      // clipboard and SelectionArea both agreed — while showing no highlight at
      // all on the one span the user was aiming at, which reads as "selection is
      // broken" and was reported as exactly that.
      //
      // There is no value that keeps both a fully opaque tint and a visible
      // highlight: the span background is composited OVER the highlight, so
      // resting contrast and selection visibility trade directly against each
      // other. Selection wins, because an invisible selection is a bug and a
      // slightly softer code tint is not.
      backgroundColor:
          theme.colorScheme.surfaceContainerHigh.withValues(alpha: 0.5),
    );
    final mdStyle = markdownStyle(theme, bodyStyle, codeSpanStyle);
    final epoch = _parseIsoToEpoch(turn.ts);

    // #54: an agent turn is tinted with ITS OWN registry colour so Claude vs
    // Codex still reads correctly; a user turn always uses the app's own
    // single accent, deliberately never the agent's tint, so the two can
    // never collide — though the real distinguishing cue is the alignment +
    // surface treatment below, never colour alone.
    final roleColor = isAssistant
        ? parseAgentColor(
            AgentCatalog.instance[agentId]?.color,
            theme.colorScheme.onSurfaceVariant,
          )
        : switch (kind!) {
            UserTurnKind.human => theme.colorScheme.primary,
            // A teammate agent gets its own distinct tint so it can never be
            // read as your own turn (or as the session's assistant).
            UserTurnKind.teammate => theme.colorScheme.tertiary,
            // Harness/system injections stay muted — present but low-signal.
            UserTurnKind.system => theme.colorScheme.onSurfaceVariant,
            // #163: an injection with no source to name is the quietest thing in
            // the lens. Anything warmer here re-creates the reported bug, whose
            // real sting was the ACCENT: it read as the user's own words.
            UserTurnKind.meta => theme.colorScheme.onSurfaceVariant,
          };
    final roleLabel = isAssistant
        ? (AgentCatalog.instance[agentId]?.label ?? 'Assistant')
        : switch (kind!) {
            UserTurnKind.human => 'You',
            UserTurnKind.teammate =>
              uclass!.from.isEmpty ? '◆ Teammate' : '◆ ${uclass.from}',
            UserTurnKind.system => compaction
                ? 'Session continued'
                : (uclass!.from.isEmpty ? 'System' : uclass.from),
            // Deliberately generic. This class covers skill bodies, `## Context
            // Usage`, `[Image: …]` notes and effort-level notes alike, and the
            // flag that identifies them says only "the harness wrote this" —
            // calling them all "Skill" would be confidently wrong for most.
            UserTurnKind.meta => 'Injected',
          };

    // An incoming turn (agent or injected) runs near full width — it carries
    // code blocks and tool cards that must not be squeezed into a narrow bubble.
    // The human's own turn stays bounded, so its bubble reads as a landmark
    // rather than another full-width block in the flow.
    final maxWidth = incoming
        ? double.infinity
        : MediaQuery.sizeOf(context).width * 0.78;

    return Align(
      alignment: incoming ? Alignment.centerLeft : Alignment.centerRight,
      child: ConstrainedBox(
        constraints: BoxConstraints(maxWidth: maxWidth),
        child: Container(
          margin: const EdgeInsets.symmetric(
            vertical: 4,
            horizontal: AppSpacing.screenPadding,
          ),
          padding: const EdgeInsets.all(12),
          decoration: incoming
              ? BoxDecoration(
                  // Quiet: near-transparent surface, no full "bubble" — an
                  // incoming turn is the calm, high-volume bulk of the
                  // transcript, so it reads as document flow, not a chat
                  // pill, however many stack up in a row. Its left border takes
                  // the role tint (agent / teammate / muted system).
                  color:
                      theme.colorScheme.surfaceContainer.withValues(alpha: 0.35),
                  borderRadius: BorderRadius.circular(AppShape.medium),
                  border: Border(
                    left: BorderSide(
                      color: roleColor.withValues(alpha: 0.7),
                      width: 3,
                    ),
                  ),
                )
              : BoxDecoration(
                  // Pop: a real bubble tinted with the app's own accent — the
                  // landmark a long transcript gets scanned back to.
                  color: theme.colorScheme.primary.withValues(alpha: 0.14),
                  borderRadius: BorderRadius.circular(AppShape.large),
                  border: Border.all(
                    color: theme.colorScheme.primary.withValues(alpha: 0.4),
                  ),
                ),
          child: Column(
            crossAxisAlignment: incoming
                ? CrossAxisAlignment.start
                : CrossAxisAlignment.end,
            mainAxisSize: MainAxisSize.min,
            children: [
              _RoleTag(label: roleLabel, color: roleColor),
              const SizedBox(height: 6),
              if (chipLabel != null)
                _CollapsedBodyChip(
                  label: chipLabel,
                  body: chipBody,
                  incoming: incoming,
                )
              else
                for (final seg in segments)
                  if (seg.kind == _SegmentKind.code)
                    Padding(
                      padding: const EdgeInsets.symmetric(vertical: 4),
                      child: _CodeBlock(code: seg.content),
                    )
                  else if (seg.content.trim().isNotEmpty)
                    Padding(
                      padding: const EdgeInsets.symmetric(vertical: 2),
                      child: inProseDirection(MarkdownBody(
                        data: seg.content,
                        // Selection is owned by the ancestor SelectionArea (#27);
                        // a self-selectable body would break cross-bubble drags.
                        selectable: false,
                        fitContent: true,
                        // gitHubWeb turns bare `https://…` into links.
                        //
                        // #83: links MUST stay real TextSpans in the paragraph.
                        // A custom `a` builder returned a widget, which splits
                        // the sentence into separate RichTexts (see the note by
                        // openChatLink) — so a drag across a sentence CONTAINING
                        // a link had no single paragraph to walk and produced no
                        // highlight at all. The widget's own GestureDetector
                        // compounded it: onLongPressStart holds the gesture arena
                        // for exactly the button-down a selection drag begins on.
                        //
                        // onTapLink is the native path: flutter_markdown emits a
                        // TextSpan carrying a TapGestureRecognizer, styled by
                        // styleSheet.a. A tap recognizer is defeated by movement,
                        // so a drag selects and a click still opens.
                        extensionSet: md.ExtensionSet.gitHubWeb,
                        onTapLink: (text, href, title) => openChatLink(href),
                        styleSheet: mdStyle,
                      )),
                    ),
              for (final tool in turn.toolUses)
                if (tool.subagent != null && subFetch != null)
                  _SubagentCard(tool: tool, subFetch: subFetch!)
                else
                  _ToolCard(tool: tool),
              if (epoch != null)
                Padding(
                  padding: const EdgeInsets.only(top: 4),
                  child: Text(
                    relativeTime(epoch),
                    style: theme.textTheme.bodySmall?.copyWith(
                      color: theme.colorScheme.onSurfaceVariant,
                    ),
                  ),
                ),
            ],
          ),
        ),
      ),
    );
  }
}

/// #88 — a folded run of mechanical turns. Collapsed by default to one quiet
/// row ("6 steps · Read · Edit · Bash"); tapping expands it into the real turn
/// bubbles, so nothing is hidden, only folded.
///
/// The marker is deliberately unlike a turn bubble — no surface, no role tag,
/// muted text — because the whole point is that the eye skips it while scanning
/// for what was actually said. It names the tools rather than only counting, so
/// the fold can be judged without opening it.
class _MechanicalFold extends StatefulWidget {
  const _MechanicalFold({
    super.key,
    required this.chunk,
    required this.subFetch,
    required this.agentId,
  });

  final TranscriptChunk chunk;
  final SubagentFetcher? subFetch;
  final String? agentId;

  @override
  State<_MechanicalFold> createState() => _MechanicalFoldState();
}

class _MechanicalFoldState extends State<_MechanicalFold> {
  bool _expanded = false;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final turns = widget.chunk.turns;
    final steps = turns.fold<int>(0, (n, t) => n + t.toolUses.length);
    final names = widget.chunk.toolNames;
    final shown = names.take(3).join(' · ');
    final extra = names.length > 3 ? ' +${names.length - 3}' : '';
    final muted = theme.colorScheme.onSurfaceVariant;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Padding(
          padding: const EdgeInsets.symmetric(
            horizontal: AppSpacing.screenPadding,
            vertical: 2,
          ),
          child: Material(
            color: Colors.transparent,
            borderRadius: BorderRadius.circular(AppShape.small),
            child: InkWell(
              borderRadius: BorderRadius.circular(AppShape.small),
              onTap: () => setState(() => _expanded = !_expanded),
              child: Padding(
                padding:
                    const EdgeInsets.symmetric(horizontal: 8, vertical: 6),
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Icon(
                      _expanded ? Icons.expand_more : Icons.chevron_right,
                      size: 16,
                      color: muted,
                    ),
                    const SizedBox(width: 4),
                    Icon(Icons.build_outlined, size: 14, color: muted),
                    const SizedBox(width: 6),
                    Flexible(
                      child: Text(
                        steps == 1 ? '1 step' : '$steps steps',
                        style: theme.textTheme.bodySmall?.copyWith(
                          color: muted,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                    ),
                    if (shown.isNotEmpty) ...[
                      const SizedBox(width: 6),
                      Flexible(
                        flex: 3,
                        child: Text(
                          '$shown$extra',
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: theme.textTheme.bodySmall?.copyWith(
                            color: muted.withValues(alpha: 0.8),
                          ),
                        ),
                      ),
                    ],
                  ],
                ),
              ),
            ),
          ),
        ),
        if (_expanded)
          for (final t in turns)
            _TurnBubble(
              turn: t,
              subFetch: widget.subFetch,
              agentId: widget.agentId,
            ),
      ],
    );
  }
}

/// A small colour-dot + label fronting a turn (#54) — one of the combined
/// cues (alongside alignment and the surface treatment) that distinguishes a
/// user turn from an agent turn without relying on colour alone. [color] is
/// either the app's own accent (user) or the agent's OWN registry tint
/// (assistant, via [AgentCatalog] / `GET /api/agents`) — this widget itself
/// carries no agent knowledge, it only paints what it's given.
class _RoleTag extends StatelessWidget {
  const _RoleTag({required this.label, required this.color});

  final String label;
  final Color color;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        Container(
          width: 7,
          height: 7,
          decoration: BoxDecoration(color: color, shape: BoxShape.circle),
        ),
        const SizedBox(width: 6),
        Text(
          label,
          style: theme.textTheme.labelSmall?.copyWith(
            color: color,
            fontWeight: FontWeight.w700,
            letterSpacing: 0.2,
          ),
        ),
      ],
    );
  }
}

class _CodeBlock extends StatelessWidget {
  const _CodeBlock({required this.code});

  final String code;

  Future<void> _copy(BuildContext context) async {
    await Clipboard.setData(ClipboardData(text: code));
    if (context.mounted) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('Copied'), duration: Duration(seconds: 1)),
      );
    }
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(10),
      decoration: BoxDecoration(
        color: theme.colorScheme.surfaceContainerHigh,
        borderRadius: BorderRadius.circular(AppShape.small),
        border: Border.all(color: theme.colorScheme.outlineVariant),
      ),
      child: Stack(
        children: [
          Padding(
            padding: const EdgeInsets.only(right: 28),
            // Plain Text — the ancestor SelectionArea (#27) makes it selectable
            // as part of a conversation-wide drag; the copy button still grabs
            // the whole block regardless of selection.
            child: Text(
              code,
              style: theme.textTheme.bodyMedium?.copyWith(
                fontFamily: 'monospace',
              ),
            ),
          ),
          Positioned(
            top: -4,
            right: -4,
            child: IconButton(
              onPressed: () => _copy(context),
              icon: const Icon(Icons.copy_all_outlined, size: 16),
              tooltip: 'Copy code',
              visualDensity: VisualDensity.compact,
              color: theme.colorScheme.onSurfaceVariant,
            ),
          ),
        ],
      ),
    );
  }
}

/// #32: a slash-command/skill invocation rendered compactly as `/name args`.
/// The injected skill body (if any) is collapsed behind a tap-to-expand.
/// A one-line label with a collapsible body — the treatment for a `role:user`
/// turn whose real content is an expanded SKILL.md rather than a sentence.
///
/// #32 introduced it for a slash command (the `<command-name>` trio plus the
/// injected body); #163 hands the SAME chip to an injection that arrives with no
/// wrapper at all, because it is the same content and a reader should not have to
/// know which way the harness happened to deliver it. [incoming] carries the lane
/// — the human's own commands stay on the accent, an injection stays quiet.
class _CollapsedBodyChip extends StatefulWidget {
  const _CollapsedBodyChip({
    required this.label,
    required this.body,
    required this.incoming,
  });

  /// The one line shown collapsed.
  final String label;

  /// The hidden remainder; empty when there is nothing to expand.
  final String body;

  /// True for a turn the human did not write (left lane, quiet surface).
  final bool incoming;

  @override
  State<_CollapsedBodyChip> createState() => _CollapsedBodyChipState();
}

class _CollapsedBodyChipState extends State<_CollapsedBodyChip> {
  bool _expanded = false;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final incoming = widget.incoming;
    final hasBody = widget.body.isNotEmpty;
    final label = widget.label;
    final accent =
        incoming ? theme.colorScheme.onSurfaceVariant : theme.colorScheme.primary;
    return Column(
      crossAxisAlignment:
          incoming ? CrossAxisAlignment.start : CrossAxisAlignment.end,
      mainAxisSize: MainAxisSize.min,
      children: [
        Material(
          color: incoming
              ? theme.colorScheme.surfaceContainerHigh.withValues(alpha: 0.6)
              : theme.colorScheme.primaryContainer.withValues(alpha: 0.5),
          borderRadius: BorderRadius.circular(AppShape.small),
          child: InkWell(
            borderRadius: BorderRadius.circular(AppShape.small),
            onTap: hasBody ? () => setState(() => _expanded = !_expanded) : null,
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Icon(
                      incoming
                          ? Icons.notes_rounded
                          : Icons.terminal_rounded,
                      size: 15,
                      color: accent),
                  const SizedBox(width: 6),
                  Flexible(
                    child: Text(
                      label,
                      style: theme.textTheme.bodyMedium?.copyWith(
                        fontFamily: 'monospace',
                        color: theme.colorScheme.onSurface,
                      ),
                    ),
                  ),
                  if (hasBody) ...[
                    const SizedBox(width: 4),
                    Icon(_expanded ? Icons.expand_less : Icons.expand_more,
                        size: 16, color: theme.colorScheme.onSurfaceVariant),
                  ],
                ],
              ),
            ),
          ),
        ),
        if (_expanded && hasBody)
          Padding(
            padding: const EdgeInsets.only(top: 6),
            child: Container(
              padding: const EdgeInsets.all(10),
              decoration: BoxDecoration(
                color: theme.colorScheme.surfaceContainerHigh,
                borderRadius: BorderRadius.circular(AppShape.small),
                border: Border.all(color: theme.colorScheme.outlineVariant),
              ),
              child: Text(
                widget.body,
                style: theme.textTheme.bodySmall?.copyWith(
                  fontFamily: 'monospace',
                  color: theme.colorScheme.onSurfaceVariant,
                ),
              ),
            ),
          ),
      ],
    );
  }
}

/// A one-line title + an expandable detail body for a tool-use card.
class ToolCardSummary {
  const ToolCardSummary({required this.title, required this.detail});

  /// Compact one-liner shown collapsed (e.g. `Bash — npm test`).
  final String title;

  /// Expandable body (command + output, prompt + report, a diff, …); '' when
  /// there's nothing more to show.
  final String detail;
}

String _firstLine(String s) {
  final i = s.indexOf('\n');
  return (i == -1 ? s : s.substring(0, i)).trim();
}

String _basename(String p) {
  final parts = p.split(RegExp(r'[\\/]')).where((x) => x.isNotEmpty).toList();
  return parts.isEmpty ? p : parts.last;
}

/// Builds a compact title + expandable detail for a tool card from its
/// structured input + captured result. Reflects what the terminal shows —
/// shells (Bash), subagents (Task), file ops (Read/Edit/Write), search, fetch.
/// Pure, so the mapping is unit-testable.
ToolCardSummary summarizeTool(ToolUse t) {
  final input = t.input;
  String s(String k) => (input[k] ?? '').toString();
  final name = t.name.isEmpty ? 'Tool' : t.name;
  final result = (t.result ?? '').trim();
  String join2(String a, String b) =>
      [if (a.isNotEmpty) a, if (b.isNotEmpty) b].join('\n\n');

  switch (t.name) {
    case 'Bash':
      final cmd = s('command');
      return ToolCardSummary(
        title: cmd.isEmpty ? 'Bash' : 'Bash — ${_firstLine(cmd)}',
        detail: join2(cmd.contains('\n') ? cmd : '', result),
      );
    case 'Task':
      final desc = s('description');
      final sub = s('subagent_type');
      return ToolCardSummary(
        title: 'Task'
            '${desc.isEmpty ? '' : ' — $desc'}'
            '${sub.isEmpty ? '' : ' ($sub)'}',
        detail: join2(s('prompt'), result),
      );
    case 'Read':
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
      final fp = s('file_path');
      final title = fp.isEmpty ? name : '${t.name} — ${_basename(fp)}';
      String detail = result;
      if (t.name == 'Edit' &&
          (s('old_string').isNotEmpty || s('new_string').isNotEmpty)) {
        detail = join2('- ${s('old_string')}\n+ ${s('new_string')}', result);
      } else if (t.name == 'Write' && s('content').isNotEmpty) {
        detail = join2(s('content'), result);
      }
      return ToolCardSummary(title: title, detail: detail);
    case 'Grep':
    case 'Glob':
      final p = s('pattern');
      return ToolCardSummary(
          title: p.isEmpty ? name : '${t.name} — $p', detail: result);
    case 'WebFetch':
      final url = s('url');
      final u = Uri.tryParse(url);
      final host = (u != null && u.host.isNotEmpty) ? u.host : url;
      return ToolCardSummary(
          title: url.isEmpty ? name : 'Fetch — $host', detail: result);
    // Codex tool names (server-side provider registry): shell_command mirrors
    // Claude's Bash exactly, apply_patch shows the raw patch text, web_search
    // mirrors WebFetch's "action — subject" shape.
    case 'shell_command':
      final cmd = s('command');
      return ToolCardSummary(
        title: cmd.isEmpty ? 'Shell' : 'Shell — ${_firstLine(cmd)}',
        detail: join2(cmd.contains('\n') ? cmd : '', result),
      );
    case 'apply_patch':
      return ToolCardSummary(title: 'Patch', detail: join2(s('input'), result));
    case 'web_search':
      final query = s('query');
      return ToolCardSummary(
          title: query.isEmpty ? name : 'Search — $query', detail: result);
    default:
      final preview = t.inputPreview.trim();
      return ToolCardSummary(
          title: preview.isEmpty ? name : '$name — $preview', detail: result);
  }
}

/// A tool invocation rendered as a compact, expandable card that reflects the
/// terminal — the shell command + its output, a subagent's task + report, a
/// file edit's diff, etc. Collapsed by default to keep the chat scannable.
class _ToolCard extends StatefulWidget {
  const _ToolCard({required this.tool});

  final ToolUse tool;

  @override
  State<_ToolCard> createState() => _ToolCardState();
}

class _ToolCardState extends State<_ToolCard> {
  bool _expanded = false;

  static IconData _iconFor(String name) {
    switch (name) {
      case 'Bash':
      case 'shell_command':
        return Icons.terminal_rounded;
      case 'Task':
        return Icons.account_tree_outlined;
      case 'Read':
        return Icons.description_outlined;
      case 'Edit':
      case 'MultiEdit':
      case 'Write':
      case 'apply_patch':
        return Icons.edit_outlined;
      case 'Grep':
      case 'Glob':
        return Icons.search;
      case 'WebFetch':
      case 'web_search':
        return Icons.public;
      default:
        return Icons.build_outlined;
    }
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final s = summarizeTool(widget.tool);
    final hasDetail = s.detail.isNotEmpty;
    return Padding(
      padding: const EdgeInsets.only(top: 4),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: [
          Material(
            color: theme.colorScheme.surfaceContainerHigh,
            borderRadius: BorderRadius.circular(AppShape.small),
            child: InkWell(
              borderRadius: BorderRadius.circular(AppShape.small),
              onTap:
                  hasDetail ? () => setState(() => _expanded = !_expanded) : null,
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 5),
                child: Row(
                  children: [
                    Icon(_iconFor(widget.tool.name),
                        size: 14, color: theme.colorScheme.primary),
                    const SizedBox(width: 6),
                    Expanded(
                      child: Text(
                        s.title,
                        maxLines: _expanded ? null : 1,
                        overflow:
                            _expanded ? TextOverflow.clip : TextOverflow.ellipsis,
                        style: theme.textTheme.bodySmall?.copyWith(
                          fontFamily: 'monospace',
                          color: theme.colorScheme.onSurfaceVariant,
                        ),
                      ),
                    ),
                    if (hasDetail)
                      Icon(_expanded ? Icons.expand_less : Icons.expand_more,
                          size: 15, color: theme.colorScheme.onSurfaceVariant),
                  ],
                ),
              ),
            ),
          ),
          if (_expanded && hasDetail)
            Container(
              width: double.infinity,
              margin: const EdgeInsets.only(top: 4),
              padding: const EdgeInsets.all(8),
              constraints: const BoxConstraints(maxHeight: 260),
              decoration: BoxDecoration(
                color: theme.colorScheme.surfaceContainer,
                borderRadius: BorderRadius.circular(AppShape.small),
                border: Border.all(color: theme.colorScheme.outlineVariant),
              ),
              child: SingleChildScrollView(
                child: Text(
                  s.detail,
                  style: theme.textTheme.bodySmall?.copyWith(
                    fontFamily: 'monospace',
                    color: theme.colorScheme.onSurfaceVariant,
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }
}

/// The pinned strip of a session's subagents at the top of chat mode (#62): one
/// chip per Task subagent so they stay reachable however far the transcript has
/// scrolled, mirroring the terminal lens's always-at-hand subagent panel. A live
/// dot reads running vs finished; tapping opens the drill-in sheet. The strip is
/// hidden entirely when the session has no subagents (its caller gates on that).
/// #73 — the agent's multi-step task list.
///
/// COLLAPSED BY DEFAULT, and that is the deliberate choice the issue asks for. A plan can
/// be twenty steps; rendered in full above every message it would push the conversation —
/// the thing the user came for — off the screen. So the header alone carries the two facts
/// that matter continuously ("how far along" and "what is it doing right now"), and the
/// full list is one tap away. It auto-expands for nothing: a panel that opened itself
/// whenever the plan changed would move the transcript under the user's eyes mid-read.
///
/// Deliberately NOT a fold of transcript turns like #88: the task list is not a message.
/// It has no position in the conversation — repeated updates describe one evolving object,
/// which is exactly why the issue insists on a single live panel instead of one chip per
/// call.
class _TaskListPanel extends StatefulWidget {
  const _TaskListPanel({required this.tasks});

  final List<AgentTask> tasks;

  @override
  State<_TaskListPanel> createState() => _TaskListPanelState();
}

class _TaskListPanelState extends State<_TaskListPanel> {
  bool _expanded = false;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final tasks = widget.tasks;
    final done = tasks.where((t) => t.isCompleted).length;
    // The first in-progress task is what the agent is doing NOW. Falling back to the
    // first unfinished one keeps the header meaningful between steps, when the agent has
    // completed something but not yet marked the next one started.
    final current = tasks.firstWhere(
      (t) => t.isInProgress,
      orElse: () => tasks.firstWhere(
        (t) => !t.isCompleted,
        orElse: () => tasks.last,
      ),
    );
    final allDone = done == tasks.length;

    return Container(
      decoration: BoxDecoration(
        color: theme.colorScheme.surface,
        border: Border(
          bottom: BorderSide(color: theme.colorScheme.outlineVariant),
        ),
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          InkWell(
            onTap: () => setState(() => _expanded = !_expanded),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
              child: Row(
                children: [
                  Icon(
                    allDone ? Icons.checklist_rtl : Icons.checklist,
                    size: 18,
                    color: theme.colorScheme.primary,
                  ),
                  const SizedBox(width: 8),
                  Text(
                    '$done/${tasks.length}',
                    style: theme.textTheme.labelMedium?.copyWith(
                      fontWeight: FontWeight.w600,
                      color: theme.colorScheme.primary,
                    ),
                  ),
                  const SizedBox(width: 10),
                  Expanded(
                    child: Text(
                      allDone ? 'All tasks complete' : current.displaySubject,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: theme.textTheme.bodySmall?.copyWith(
                        color: theme.colorScheme.onSurfaceVariant,
                      ),
                    ),
                  ),
                  Icon(
                    _expanded ? Icons.expand_less : Icons.expand_more,
                    size: 18,
                    color: theme.colorScheme.onSurfaceVariant,
                  ),
                ],
              ),
            ),
          ),
          if (_expanded)
            // Bounded so a long plan scrolls inside the panel rather than
            // squeezing the transcript out of the screen.
            ConstrainedBox(
              constraints: const BoxConstraints(maxHeight: 220),
              child: ListView.builder(
                shrinkWrap: true,
                padding: const EdgeInsets.only(bottom: 8),
                itemCount: tasks.length,
                itemBuilder: (_, i) => _TaskRow(task: tasks[i]),
              ),
            ),
        ],
      ),
    );
  }
}

/// One task row. Status is carried by BOTH an icon and the text style — colour alone
/// would be the only signal for a user who cannot distinguish it.
class _TaskRow extends StatelessWidget {
  const _TaskRow({required this.task});

  final AgentTask task;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final (IconData icon, Color color) = switch (task.status) {
      'completed' => (Icons.check_circle, theme.colorScheme.primary),
      'in_progress' => (Icons.play_circle_fill, theme.colorScheme.tertiary),
      _ => (Icons.radio_button_unchecked, theme.colorScheme.outline),
    };
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 4),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Padding(
            padding: const EdgeInsets.only(top: 2),
            child: Icon(icon, size: 15, color: color),
          ),
          const SizedBox(width: 8),
          Expanded(
            child: Text(
              task.displaySubject,
              style: theme.textTheme.bodySmall?.copyWith(
                color: task.isCompleted
                    ? theme.colorScheme.onSurfaceVariant
                    : theme.colorScheme.onSurface,
                decoration:
                    task.isCompleted ? TextDecoration.lineThrough : null,
                fontWeight: task.isInProgress ? FontWeight.w600 : null,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

/// #118 — the label that DISTINGUISHES one subagent chip from its siblings.
///
/// `agentType` is shared by every instance of a type, so leading with it renders
/// N genuinely different subagents as N identical `general-purpose` chips — the
/// reported defect. Ground truth said the count was right and only the labelling
/// was wrong: across every conversation on this machine, `Agent` tool_uses map
/// **1:1** to `agent-*.meta.json` files, and no tool_use ever carried two. So
/// this does not change WHICH chips appear, only what they say.
///
/// `description` leads because it is the only PER-INSTANCE field the meta
/// carries ("Build companion 1.19.4+62"); the type is the fallback for a meta
/// that has none, and still travels in the tooltip.
///
/// Identical descriptions are then numbered, because a fan-out legitimately
/// spawns the same task several times and "distinguishable" has to survive that
/// too — numbering only the labels that actually collide, so the common case
/// stays clean.
List<String> subagentChipLabels(List<ToolUse> tools) {
  final base = <String>[];
  for (final t in tools) {
    final sub = t.subagent;
    final desc = (sub?.description ?? '').trim();
    final type = (sub?.agentType ?? '').trim();
    base.add(desc.isNotEmpty ? desc : (type.isNotEmpty ? type : 'subagent'));
  }
  final total = <String, int>{};
  for (final b in base) {
    total[b] = (total[b] ?? 0) + 1;
  }
  final seen = <String, int>{};
  final out = <String>[];
  for (final b in base) {
    if ((total[b] ?? 0) > 1) {
      final n = (seen[b] ?? 0) + 1;
      seen[b] = n;
      out.add('$b $n');
    } else {
      out.add(b);
    }
  }
  return out;
}

class _SubagentStrip extends StatelessWidget {
  const _SubagentStrip({required this.tools, required this.onOpen});

  /// Agent tool_uses, each with `subagent != null` — and, since #212, each still
  /// RUNNING (see [pinnedSubagents], which the caller applies). The filtering is the
  /// caller's on purpose: [subagentChipLabels] below disambiguates a chip against its
  /// SIBLINGS, so it has to see exactly the set being rendered and no more.
  final List<ToolUse> tools;
  final void Function(ToolUse) onOpen;

  @override
  Widget build(BuildContext context) {
    if (tools.isEmpty) return const SizedBox.shrink();
    final theme = Theme.of(context);
    return Container(
      height: 42,
      decoration: BoxDecoration(
        color: theme.colorScheme.surface,
        border: Border(
          bottom: BorderSide(color: theme.colorScheme.outlineVariant),
        ),
      ),
      child: Builder(builder: (context) {
        // Labels are computed for the WHOLE strip, not per chip, because
        // disambiguating a collision needs to see the siblings.
        final labels = subagentChipLabels(tools);
        return ListView.separated(
          scrollDirection: Axis.horizontal,
          padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 6),
          itemCount: tools.length,
          separatorBuilder: (_, _) => const SizedBox(width: 6),
          itemBuilder: (_, i) => _SubagentChip(
            tool: tools[i],
            label: labels[i],
            onTap: () => onOpen(tools[i]),
          ),
        );
      }),
    );
  }
}

/// One subagent chip: its agent type (or description) and a live running/done dot.
/// Running reuses [_RunningDot] behind a RepaintBoundary so the pulse repaints only
/// the 7px dot, never the strip; finished shows a static muted dot.
class _SubagentChip extends StatelessWidget {
  const _SubagentChip({
    required this.tool,
    required this.label,
    required this.onTap,
  });

  final ToolUse tool;

  /// Computed across the whole strip by [subagentChipLabels] — a chip cannot
  /// disambiguate itself without seeing its siblings.
  final String label;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final sub = tool.subagent!;
    final type = sub.agentType.trim();
    final desc = sub.description.trim();
    // The type is what the chip USED to show. It is still worth having — it says
    // which kind of agent this is — just not as the thing you tell chips apart
    // by, so it moves to the tooltip alongside the full, un-truncated task.
    final tip = [
      if (type.isNotEmpty) type,
      if (desc.isNotEmpty) desc,
    ].join(' — ');
    return Tooltip(
      message: tip.isNotEmpty ? tip : 'subagent',
      waitDuration: const Duration(milliseconds: 400),
      child: Material(
      color: theme.colorScheme.surfaceContainerHigh,
      borderRadius: BorderRadius.circular(AppShape.large),
      child: InkWell(
        borderRadius: BorderRadius.circular(AppShape.large),
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(Icons.account_tree_outlined,
                  size: 13, color: theme.colorScheme.primary),
              const SizedBox(width: 5),
              ConstrainedBox(
                // Wider than the old type-only chip: a task description carries
                // the meaning now, and 130px clipped most of them to noise.
                constraints: const BoxConstraints(maxWidth: 190),
                child: Text(
                  label,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: theme.textTheme.labelMedium?.copyWith(
                    fontFamily: 'monospace',
                    color: theme.colorScheme.onSurface,
                  ),
                ),
              ),
              const SizedBox(width: 6),
              if (sub.running)
                const RepaintBoundary(child: _RunningDot())
              else
                Container(
                  width: 7,
                  height: 7,
                  decoration: BoxDecoration(
                    color: theme.colorScheme.outline,
                    shape: BoxShape.circle,
                  ),
                ),
            ],
          ),
        ),
      ),
      ),
    );
  }
}

/// The subagent drill-in shown in a focused bottom sheet (#62): the live, read-only
/// transcript (reusing [_SubagentCard]'s SAME fetch/poll path) plus a "message
/// session" input. Typing here submits to the SESSION — the main agent's PTY — via
/// [onSubmit], exactly as the terminal lens lets you type while a subagent runs;
/// there is no channel to a specific subagent, so the field is labelled for the
/// session and the transcript above stays read-only. Sending closes the sheet so the
/// prompt's "Queued" echo and the reply are visible back in the chat. The input is
/// hidden when [onSubmit] is null (e.g. no live connection / tests that skip it).
class _SubagentSheet extends StatefulWidget {
  const _SubagentSheet({
    required this.tool,
    required this.subFetch,
    this.onSubmit,
  });

  final ToolUse tool;
  final SubagentFetcher subFetch;
  final void Function(String)? onSubmit;

  @override
  State<_SubagentSheet> createState() => _SubagentSheetState();
}

class _SubagentSheetState extends State<_SubagentSheet> {
  final TextEditingController _controller = TextEditingController();

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  void _send() {
    final text = _controller.text;
    if (text.trim().isEmpty) return;
    widget.onSubmit?.call(text);
    Navigator.of(context).maybePop(); // back to the chat, where the echo + reply land
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final maxH = MediaQuery.of(context).size.height * 0.5;
    final canSend = widget.onSubmit != null;
    return Padding(
      padding: EdgeInsets.only(
        left: 12,
        right: 12,
        bottom: MediaQuery.of(context).viewInsets.bottom + 12,
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          _SubagentCard(
            tool: widget.tool,
            subFetch: widget.subFetch,
            initiallyExpanded: true,
            expandedMaxHeight: maxH,
          ),
          const SizedBox(height: 8),
          Text(
            canSend
                ? 'Read-only — subagents run on their own. A message here goes to '
                    'the session (the main agent), the same as typing in the terminal.'
                : 'Read-only — subagents run on their own.',
            style: theme.textTheme.bodySmall
                ?.copyWith(color: theme.colorScheme.onSurfaceVariant),
          ),
          if (canSend) ...[
            const SizedBox(height: 8),
            Row(
              children: [
                Expanded(
                  child: TextField(
                    controller: _controller,
                    textInputAction: TextInputAction.send,
                    onSubmitted: (_) => _send(),
                    decoration: InputDecoration(
                      hintText: 'Message session…',
                      isDense: true,
                      border: OutlineInputBorder(
                        borderRadius: BorderRadius.circular(AppShape.small),
                      ),
                      contentPadding: const EdgeInsets.symmetric(
                          horizontal: 12, vertical: 10),
                    ),
                  ),
                ),
                const SizedBox(width: 6),
                IconButton.filled(
                  onPressed: _send,
                  icon: const Icon(Icons.send, size: 18),
                  tooltip: 'Send to session',
                ),
              ],
            ),
          ],
        ],
      ),
    );
  }
}

/// A `Task` tool_use rendered as a live, drill-in subagent panel — the chat-native
/// equivalent of the terminal's arrow-navigable subagent view. Collapsed it shows
/// the agent type + description and a pulsing dot while the subagent runs; tapping
/// to expand lazily fetches the subagent's OWN transcript and renders its nested
/// tool calls. A nested `Task` keeps its own panel, so drilling continues to any
/// depth via the same [subFetch]. While expanded AND running it re-polls every 4s
/// so you can watch the subagent work, exactly like the terminal panel.
class _SubagentCard extends StatefulWidget {
  const _SubagentCard({
    required this.tool,
    required this.subFetch,
    this.initiallyExpanded = false,
    this.expandedMaxHeight = 360,
  });

  final ToolUse tool;
  final SubagentFetcher subFetch;

  /// Start already drilled-in — used when hosted in the pinned-subagent sheet
  /// (#62) so it opens straight onto the transcript, no extra tap.
  final bool initiallyExpanded;

  /// Max height of the expanded drill body. The sheet passes a taller value so the
  /// transcript fills it; inline cards keep the compact default.
  final double expandedMaxHeight;

  @override
  State<_SubagentCard> createState() => _SubagentCardState();
}

class _SubagentCardState extends State<_SubagentCard> {
  bool _expanded = false;
  bool _loading = false;
  String? _error;
  SubagentPage? _page;
  Timer? _poll;

  @override
  void initState() {
    super.initState();
    if (widget.initiallyExpanded) {
      _expanded = true;
      // _load() calls setState — illegal during initState; defer a frame.
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted && _page == null) _load();
      });
    }
  }

  SubagentTrace get _stub => widget.tool.subagent!;
  // Prefer the freshly-fetched running state; fall back to the transcript stub
  // until the first drill load lands.
  bool get _running => _page?.running ?? _stub.running;

  @override
  void didUpdateWidget(covariant _SubagentCard old) {
    super.didUpdateWidget(old);
    // The parent refetches the transcript (~4s while working); when this Task's
    // stub flips to done, stop watching.
    if (!_running) _stopPoll();
  }

  @override
  void dispose() {
    _stopPoll();
    super.dispose();
  }

  Future<void> _toggle() async {
    setState(() => _expanded = !_expanded);
    if (_expanded) {
      if (_page == null) await _load();
      _maybePoll();
    } else {
      _stopPoll();
    }
  }

  void _maybePoll() {
    if (_expanded && _running && _poll == null) {
      _poll = Timer.periodic(const Duration(seconds: 4), (_) => _load());
    }
  }

  void _stopPoll() {
    _poll?.cancel();
    _poll = null;
  }

  Future<void> _load() async {
    if (_loading) return;
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final page = await widget.subFetch(widget.tool.id);
      if (!mounted) return;
      setState(() {
        _page = page;
        _loading = false;
      });
      if (_running) {
        _maybePoll();
      } else {
        _stopPoll();
      }
    } catch (_) {
      if (!mounted) return;
      // #953 - with activity on screen, one failed poll is nothing to say: keep it
      // and let the next tick ask again.
      if (_page != null) {
        setState(() => _loading = false);
        return;
      }
      setState(() {
        _error = 'Could not load subagent activity.';
        _loading = false;
      });
      _stopPoll();
    }
  }

  // "Task — description (type)" — built from the stub + the tool's own name, so
  // it's correct whatever the host calls the spawner (CLI `Task`, others `Agent`),
  // not tied to summarizeTool's Task-only case.
  String get _title {
    final label = widget.tool.name.isEmpty ? 'Subagent' : widget.tool.name;
    final desc = _stub.description.trim();
    final type = _stub.agentType.trim();
    return '$label'
        '${desc.isEmpty ? '' : ' — $desc'}'
        '${type.isEmpty ? '' : ' ($type)'}';
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Padding(
      padding: const EdgeInsets.only(top: 4),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: [
          Material(
            color: theme.colorScheme.surfaceContainerHigh,
            borderRadius: BorderRadius.circular(AppShape.small),
            child: InkWell(
              borderRadius: BorderRadius.circular(AppShape.small),
              onTap: _toggle,
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 5),
                child: Row(
                  children: [
                    Icon(Icons.account_tree_outlined,
                        size: 14, color: theme.colorScheme.primary),
                    const SizedBox(width: 6),
                    Expanded(
                      child: Text(
                        _title,
                        maxLines: _expanded ? null : 1,
                        overflow:
                            _expanded ? TextOverflow.clip : TextOverflow.ellipsis,
                        style: theme.textTheme.bodySmall?.copyWith(
                          fontFamily: 'monospace',
                          color: theme.colorScheme.onSurfaceVariant,
                        ),
                      ),
                    ),
                    if (_running) ...[
                      const SizedBox(width: 6),
                      const _RunningDot(),
                    ],
                    Icon(_expanded ? Icons.expand_less : Icons.expand_more,
                        size: 15, color: theme.colorScheme.onSurfaceVariant),
                  ],
                ),
              ),
            ),
          ),
          if (_expanded)
            Container(
              width: double.infinity,
              margin: const EdgeInsets.only(top: 4),
              padding: const EdgeInsets.all(8),
              constraints: BoxConstraints(maxHeight: widget.expandedMaxHeight),
              decoration: BoxDecoration(
                color: theme.colorScheme.surfaceContainer,
                borderRadius: BorderRadius.circular(AppShape.small),
                border: Border.all(color: theme.colorScheme.outlineVariant),
              ),
              child: _buildBody(theme),
            ),
        ],
      ),
    );
  }

  Widget _buildBody(ThemeData theme) {
    if (_error != null) {
      return Text(
        _error!,
        style: theme.textTheme.bodySmall?.copyWith(color: theme.colorScheme.error),
      );
    }
    final page = _page;
    if (page == null) {
      return const Center(
        child: Padding(
          padding: EdgeInsets.all(8),
          child: SizedBox(
            width: 16,
            height: 16,
            child: CircularProgressIndicator(strokeWidth: 2),
          ),
        ),
      );
    }
    if (page.messages.isEmpty) {
      return Text(
        _running ? 'Starting…' : 'No activity recorded.',
        style: theme.textTheme.bodySmall
            ?.copyWith(color: theme.colorScheme.onSurfaceVariant),
      );
    }
    return SingleChildScrollView(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: [
          for (final m in page.messages) ..._nestedRows(theme, m),
        ],
      ),
    );
  }

  // One nested subagent turn as compact sub-transcript rows: its prose (if any)
  // followed by its tool cards. A nested Task keeps its own drill-in panel (same
  // [subFetch]); every other tool reuses the flat [_ToolCard].
  List<Widget> _nestedRows(ThemeData theme, TranscriptTurn m) {
    return [
      if (m.text.trim().isNotEmpty)
        Padding(
          padding: const EdgeInsets.symmetric(vertical: 2),
          child: Text(
            m.text.trim(),
            style: theme.textTheme.bodySmall?.copyWith(
              color: m.isAssistant
                  ? theme.colorScheme.onSurface
                  : theme.colorScheme.onSurfaceVariant,
            ),
          ),
        ),
      for (final tool in m.toolUses)
        if (tool.subagent != null)
          _SubagentCard(tool: tool, subFetch: widget.subFetch)
        else
          _ToolCard(tool: tool),
    ];
  }
}

/// A small pulsing dot marking a subagent that is still running. Reuses [Pulse]
/// rather than a controller of its own — see [PulseClock] for why a hand-rolled
/// ticker here is expensive out of all proportion to a 7px dot.
class _RunningDot extends StatelessWidget {
  const _RunningDot();

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Pulse(
      child: Container(
        width: 7,
        height: 7,
        decoration: BoxDecoration(
          color: theme.colorScheme.primary,
          shape: BoxShape.circle,
        ),
      ),
    );
  }
}

// --- text segmentation (no markdown package) --------------------------------

enum _SegmentKind { text, code }

class _Segment {
  const _Segment(this.kind, this.content);
  final _SegmentKind kind;
  final String content;
}

final RegExp _fencedCodeRe = RegExp(r'```([\s\S]*?)```');
final RegExp _langTagRe = RegExp(r'^[a-zA-Z0-9_+-]{1,20}$');

/// Splits turn text into alternating plain-text and fenced-code-block
/// segments. A leading language tag on a fenced block (` ```dart `) is
/// dropped from the rendered code.
List<_Segment> _splitCodeBlocks(String text) {
  final segments = <_Segment>[];
  var last = 0;
  for (final match in _fencedCodeRe.allMatches(text)) {
    if (match.start > last) {
      segments.add(
        _Segment(_SegmentKind.text, text.substring(last, match.start)),
      );
    }
    var code = match.group(1) ?? '';
    final firstNewline = code.indexOf('\n');
    if (firstNewline != -1 &&
        _langTagRe.hasMatch(code.substring(0, firstNewline).trim())) {
      code = code.substring(firstNewline + 1);
    }
    segments.add(_Segment(_SegmentKind.code, code));
    last = match.end;
  }
  if (last < text.length) {
    segments.add(_Segment(_SegmentKind.text, text.substring(last)));
  }
  if (segments.isEmpty) segments.add(_Segment(_SegmentKind.text, text));
  return segments;
}

int? _parseIsoToEpoch(String? ts) {
  if (ts == null || ts.isEmpty) return null;
  try {
    return DateTime.parse(ts).millisecondsSinceEpoch;
  } catch (_) {
    return null;
  }
}
