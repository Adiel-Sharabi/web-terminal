// #510 - the person's final pick on a question card, sent to the waiting session through the
// EXISTING answer paths, never a new one:
//   - a decision card (#492): the reported-wait reply `Decision: <label>`, sent only while the
//     session still puts THAT decision;
//   - a reported "you" wait: the reply, while [replyStillWanted];
//   - an ask (#526), a decision the session holds without stopping for it: the reply, behind the
//     card's own `replyPrefix` (the server's words, naming WHICH decision it answers: the server
//     ends exactly that ask when the answer arrives), while the session still holds it; a pick
//     of its option is the label, behind the same prefix;
//   - a possible unreported question (#526), a guess the server quotes from the session's last
//     reply: the reply as the person's own words, while the session's reply still ends on it;
//   - an AskUserQuestion on screen: its `Other` row, through [buildAnswerFrames] with the text
//     as `otherText` and [NeedsYouActions.answer] (the pre-write re-check, the server-typed
//     frames, the landing check). `Other` exists only for a COMPACT question (CLAUDE.md
//     "AskUserQuestion"), and one question only, so a side-by-side or multi-tab question is
//     refused here with nothing written.
// A suggestion is made for ONE wait, and minutes can pass before it is picked: before any key,
// the card is read again ([currentAsk]: the card id names the wait, so a newer question or wait
// is a 404) and must still ask what the panel showed; a question on screen must still read the
// same. The follow-ups and the suggestions themselves never come here: they are the Analyst's.
//
// #531 - the card's OWN question is answered here too, in Mission Control: the answer sheet
// reads the question on screen ([pendingQuestion]) and sends the frames the answer panel built
// from the person's picks ([answerQuestion]) - buildAnswerFrames stays the one copy of the key
// rules, and NeedsYouActions.answer the one writer, with its pre-write re-check of what the
// person saw against what the session still asks.

import '../api/api_client.dart' show ApiException;
import '../api/mc_ask_models.dart';
import '../api/mc_models.dart';
import '../api/models.dart';
import '../util/needs_you.dart' show replyStillWanted;
import '../widgets/question_overlay.dart' show AnswerFrame, buildAnswerFrames;
import 'mc_feed.dart' show serverForUrl;
import 'needs_you_actions.dart';

/// The session [card] is about among [sessions], or null when it is not known or not one session.
/// By the card's server ADDRESS first: the authority names a peer as ITS cluster config does
/// (`acme-xps`) and this app as the server names itself (`XPS`), so by name alone every answer to
/// such a card was refused unsent and the card came back. By name when the address finds none (the
/// authority's own cards carry no address; a server can be configured here under another one).
/// The ONE lookup: the pick sender writes to this session and the card's context sheet (#571) reads it.
Session? mcSessionOfCard(Iterable<Session> sessions, McCard card) {
  final id = card.sessionId;
  if (id == null) return null;
  final server = serverForUrl([for (final s in sessions) if (s.id == id) s.server], card.serverUrl);
  if (server == null) return mcSessionById(sessions, id, card.server);
  final hits = [
    for (final s in sessions)
      if (s.id == id && s.server.baseUrl == server.baseUrl) s,
  ];
  return hits.length == 1 ? hits.single : null;
}

/// The session [id] on the server Mission Control names [serverName] (any server when null), or null
/// when it is not known or not one session. #589: the home's Message on a mission's session reads it too.
/// The authority may name a server otherwise than this app does (`acme-xps` / `XPS`). The id is a UUID,
/// so when no server of that name lists it, the ONE server that does is the session's; the name only
/// decides between several, and several with none of that name is null, never a guess.
Session? mcSessionById(Iterable<Session> sessions, String? id, String? serverName) {
  if (id == null) return null;
  final hits = [for (final s in sessions) if (s.id == id) s];
  final server = serverName?.toLowerCase();
  final named = server == null ? const <Session>[] : [for (final s in hits) if (s.server.name.toLowerCase() == server) s];
  final found = named.isEmpty ? hits : named;
  return found.length == 1 ? found.single : null;
}

class McPickSender {
  McPickSender({required this.actions, required this.sessions, required this.currentAsk, void Function(McCard card, String slug, String words)? onRefused})
      : _onRefused = onRefused;

  /// The writers (one write per session at a time, the re-reads before each).
  final NeedsYouActions actions;

  /// #780 - told of every answer refused with nothing sent: the card says [words] and the card log names the check
  /// ([McCardLives.sendRefused]). Every way of answering a card passes here, the sheet's too.
  final void Function(McCard card, String slug, String words)? _onRefused;

  /// The sessions the app knows now (the repository's current list).
  final List<Session> Function() sessions;

  /// The card's ask as the server reads it NOW; null when the card no longer waits. Throws when
  /// that cannot be read (#661): either way nothing is written on no evidence, and which it was is said.
  final Future<McQuestionAsk?> Function(McCard card) currentAsk;

  /// The card's session, or null when it is not known or not one session ([mcSessionOfCard]).
  Session? sessionOf(McCard card) => mcSessionOfCard(sessions(), card);

  /// Nothing went out for [card]: said, and told with the check that refused it. Always false.
  bool _refuse(McCard card, String slug, String words) {
    actions.say(words);
    _onRefused?.call(card, slug, words);
    return false;
  }

  /// The same for a refusal [actions] already said.
  SendRefused _toldFor(McCard card) => (slug, words) => _onRefused?.call(card, slug, words);

  /// The AskUserQuestion on [card]'s session's screen, from the route the session screen's
  /// overlay reads; null when nothing is pending. Throws [ApiException] when the session is not
  /// known to this app or the read fails: the answer sheet says so, it never guesses.
  Future<PendingQuestion?> pendingQuestion(McCard card) async {
    final s = sessionOf(card);
    if (s == null) {
      throw const ApiException(0, "That session is not in this app's list - open it to answer");
    }
    return actions.client(s.server).pendingQuestion(s.id);
  }

  /// Answers [shown] - the question the person saw - with [frames] the answer panel built
  /// ([buildAnswerFrames]), through [NeedsYouActions.answer]: the question is read again just
  /// before the first key and compared by content, so an answer to a question that has since
  /// gone or changed writes nothing. True when the keys went out; otherwise the reason was said.
  Future<bool> answerQuestion(McCard card, PendingQuestion shown, List<AnswerFrame> frames) async {
    final s = sessionOf(card);
    if (s == null) {
      return _refuse(card, 'not-listed', "That session is not in this app's list - open it to answer, nothing was sent");
    }
    if (actions.quickAnswerBlocked(s, shown)) {
      return _refuse(card, 'not-landed', 'An answer to "${s.name}" did not land - open it to finish, nothing was sent');
    }
    return await actions.answer(s, shown, frames, onRefused: _toldFor(card)) == PreWriteVerdict.proceed;
  }

  /// Whether [text] would run as a command at the agent's prompt rather than be read as words.
  static bool runsAsCommand(String text) => text.startsWith('!') || text.startsWith('/');

  /// Sends [text] as the answer to [card], whose ask the panel showed as [shown]. True when it
  /// went out; otherwise the reason was said through [NeedsYouActions.say] and nothing was written.
  Future<bool> send(McCard card, String text, {McQuestionAsk? shown}) async {
    final words = text.trim();
    if (words.isEmpty) return false;
    final s = sessionOf(card);
    if (s == null) {
      return _refuse(card, 'not-listed', 'That session is not in this app\'s list - open it to answer, nothing was sent');
    }
    final McQuestionAsk? fresh;
    try {
      fresh = await currentAsk(card);
    } catch (e) {
      return _refuse(card, 'card-unread', 'Could not read "${s.name}"\'s card (${e is ApiException ? e.message : e}), so nothing was sent');
    }
    if (fresh == null) {
      return _refuse(card, 'ask-gone', '"${s.name}" no longer asks that - nothing was sent');
    }
    final asked = shown?.questions ?? fresh.questions;
    if (!_same(fresh.questions, asked)) {
      return _refuse(card, 'ask-changed', '"${s.name}" asks something else now - nothing was sent');
    }
    switch (card.kind) {
      case 'decision':
        final d = s.brief?.decision;
        if (d == null || (card.decision != null && !d.sameAsk(card.decision))) {
          return _refuse(card, 'ask-changed', '"${s.name}" asks something else now - nothing was sent');
        }
        return actions.reply(s, 'Decision: $words',
            card: card.kind,
            onRefused: _toldFor(card),
            still: (fresh) => replyStillWanted(fresh) && d.sameAsk(fresh.brief?.decision),
            movedOn: '"${s.name}" asks something else now - nothing was sent');
      case 'ask':
        final prefix = card.replyPrefix;
        final askId = card.askId;
        if (prefix == null || askId == null) {
          // An answer that does not name its decision would only mark every ask "maybe answered".
          return _refuse(card, 'ask-unnamed', 'This server does not name the decision to answer - open the session to reply, nothing was sent');
        }
        return actions.reply(s, '$prefix$words',
            card: card.kind,
            onRefused: _toldFor(card),
            still: (fresh) => fresh.brief?.asks.any((a) => a.id == askId) ?? false,
            movedOn: '"${s.name}" no longer asks that - nothing was sent');
      case 'possible-ask':
        if (runsAsCommand(words)) {
          return _refuse(card, 'command', 'That would run as a command in "${s.name}", not be read as an answer - nothing was sent');
        }
        final quoted = card.what;
        return actions.reply(s, words,
            card: card.kind,
            onRefused: _toldFor(card),
            still: (fresh) => quoted != null && fresh.brief?.possibleAsk?.text == quoted,
            movedOn: '"${s.name}" no longer asks that - nothing was sent');
      case 'wait':
        if (runsAsCommand(words)) {
          return _refuse(card, 'command', 'That would run as a command in "${s.name}", not be read as an answer - nothing was sent');
        }
        return actions.reply(s, words,
            card: card.kind,
            onRefused: _toldFor(card),
            still: replyStillWanted, movedOn: '"${s.name}" is no longer waiting on you - nothing was sent');
      case 'question':
        final PendingQuestion? q;
        try {
          q = await actions.client(s.server).pendingQuestion(s.id);
        } catch (_) {
          return _refuse(card, 'question-unread', 'Could not read "${s.name}"\'s question, so nothing was sent');
        }
        if (q == null || q.questions.isEmpty) {
          return _refuse(card, 'question-gone', '"${s.name}" is no longer asking it - nothing was sent');
        }
        if (q.questions.length != 1 || q.questions.single.hasPreview) {
          return _refuse(card, 'no-typed-answer', 'This question takes no typed answer here - open it to answer, nothing was sent');
        }
        if (asked.length != 1 || q.questions.single.question.trim() != asked.single.trim()) {
          return _refuse(card, 'ask-changed', '"${s.name}" asks something else now - nothing was sent');
        }
        if (actions.quickAnswerBlocked(s, q)) {
          return _refuse(card, 'not-landed', 'An answer to "${s.name}" did not land - open it to finish, nothing was sent');
        }
        final frames = buildAnswerFrames(q.questions, [<int>{}], otherText: [words]);
        return await actions.answer(s, q, frames, onRefused: _toldFor(card)) == PreWriteVerdict.proceed;
      default:
        return _refuse(card, 'permission', 'A permission is answered on its own screen - nothing was sent');
    }
  }

  static bool _same(List<String> a, List<String> b) =>
      a.length == b.length && [for (var i = 0; i < a.length; i++) a[i].trim() == b[i].trim()].every((x) => x);
}
