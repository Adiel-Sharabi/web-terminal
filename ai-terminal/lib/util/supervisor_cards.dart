// #729 - which of the supervisor's recommendation cards and escalated cases wait on the person, as
// Mission Control cards. Pure: the authority's answer (`GET /api/supervisor/state`) and the cards Now
// already shows, in; the cards to add, oldest first, out. What a card does and says is the server's
// (lib/supervisor-cases.js cardView, caseOwnerView); this only chooses and orders them.

import '../api/mc_models.dart';
import '../api/supervisor_models.dart';

/// The id prefix of a card built here: never one of the server's own card ids, which hold a `|`.
const String kSupervisorCardPrefix = 'sup-card:';
const String kSupervisorCasePrefix = 'sup-case:';

/// Whether [id] is one of the ids [supervisorCardsOf] makes.
bool isSupervisorCardId(String id) => id.startsWith(kSupervisorCardPrefix) || id.startsWith(kSupervisorCasePrefix);

/// The words of the card's heading: who speaks and what it proposes. A request brings its own.
String supervisorProposalTitle(SupervisorCard c) => 'The supervisor proposes: ${c.title ?? 'an action'}';

/// The words of a case's heading.
String supervisorCaseTitle(SupervisorCase c) =>
    c.ownerKind == 'question' ? (c.title ?? 'The supervisor asks') : 'Stuck: ${c.title ?? 'it looks stuck'}';

/// [title] with the session's [name] after it, or alone when the card hangs on no session (#784).
String _withName(String title, String? name) => name == null || name.isEmpty ? title : '$title · $name';

/// The supervisor's cards for the person, given [state] (null, not the authority's, or switched off:
/// none). [home] is Now's own cards: a case the rules raised about a session already waiting there is
/// that wait itself. [now] is this device's clock.
List<McCard> supervisorCardsOf(SupervisorState? state, {Iterable<McCard> home = const [], DateTime? now}) {
  if (state == null || !state.isAuthority || !state.enabled) return const [];
  final nowMs = (now ?? DateTime.now()).millisecondsSinceEpoch;
  // Put off with Later: not the person's until its time (the authority's clock, read on ours).
  bool later(int? until) => (state.local(until) ?? 0) > nowMs;
  DateTime? at(int? authorityMs) {
    final ms = state.local(authorityMs);
    return ms == null ? null : DateTime.fromMillisecondsSinceEpoch(ms);
  }

  final waiting = {for (final c in home) ?c.sessionId};
  final out = <McCard>[];
  for (final c in state.cards) {
    if (!c.pending || later(c.laterUntil)) continue;
    out.add(McCard(
      id: '$kSupervisorCardPrefix${c.id}',
      kind: 'supervisor-card',
      sessionId: c.sessionId,
      sessionName: c.name,
      server: c.server,
      title: c.request?.title ?? _withName(supervisorProposalTitle(c), c.name),
      expiresAt: at(c.request?.expiresAt),
      what: c.does ?? c.text,
      askedAt: at(c.at),
      // #763 - the authority's own stamp: a request that came back (an approved close that something stops) is
      // served with a newer one, so the card answered here opens again.
      saidAt: c.request == null || c.at == null ? null : DateTime.fromMillisecondsSinceEpoch(c.at!),
      proposal: c,
    ));
  }
  for (final c in state.cases) {
    // `checking`: the supervisor still looks at it first (its own session was busy).
    if (!c.waitsOnOwner || c.checking || later(c.laterUntil)) continue;
    if (c.rule == 'R4' && c.escalatedAuto && waiting.contains(c.sessionId)) continue;
    final raw = c.escalatedAt;
    out.add(McCard(
      id: '$kSupervisorCasePrefix${c.id}',
      kind: 'supervisor-case',
      sessionId: c.sessionId,
      sessionName: c.name,
      server: c.server,
      title: _withName(supervisorCaseTitle(c), c.name),
      what: c.ask ?? c.question ?? c.line,
      askedAt: at(c.escalatedAt ?? c.openedAt),
      // The authority's own stamp, so a case asked again reads as newer than what was answered
      // (the skew correction differs by a few ms from read to read, and must not).
      saidAt: raw == null ? null : DateTime.fromMillisecondsSinceEpoch(raw),
      supCase: c,
    ));
  }
  final indexed = out.indexed.toList()
    ..sort((a, b) {
      final x = a.$2.askedAt, y = b.$2.askedAt;
      final by = x == null || y == null ? (x == null ? (y == null ? 0 : 1) : -1) : x.compareTo(y);
      return by != 0 ? by : a.$1.compareTo(b.$1);
    });
  return [for (final e in indexed) e.$2];
}
