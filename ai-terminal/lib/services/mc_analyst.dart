// The app's side of the Analyst's model calls (#510): a question card's context, follow-ups and
// suggested answers.
//
// [McAnalyst] sends a question to the server that answers Mission Control, by the rule the
// feed uses (lib/services/mc_feed.dart): the server that answered Mission Control last is
// asked first; a 409 peer answer names the authority, asked next by url
// ([serverForAuthority]); a server that cannot be reached moves on to the next one. Any other
// answer is final: a 404 naming what is unknown, a 400, a 502/503 with the reason in words -
// and a TIMEOUT: that server may still be running the model, and asking another would start a
// second, separately billed run over the same question.
// #510's question panel calls [McAnalyst.questionContext], [McAnalyst.followup] and
// [McAnalyst.suggest] - one routing rule for all of them ([McAnalyst._route]).

import '../api/api_client.dart';
import '../api/mc_ask_models.dart';
import '../api/models.dart';
import 'mc_feed.dart' show serverForAuthority;

class McAnalyst {
  McAnalyst({required this.servers, required this.client, this.preferred});

  final List<ServerConfig> Function() servers;
  final ApiClient Function(ServerConfig) client;

  /// The server that answered Mission Control last (the feed's), asked first; null: none yet.
  final ServerConfig? Function()? preferred;

  ServerConfig? _last;

  /// The server the last answer came from.
  ServerConfig? get answeredBy => _last;

  static const String _noQuestions = 'This server has no question context yet: it arrives with a server update';

  /// #510 - the card [cardId] at [level] (`ask`, `context`, `everything`). No model runs.
  Future<McQuestionContext> questionContext(String cardId, String level) =>
      _route((c) => c.mcQuestionContext(cardId, level), tooLong: 'Mission Control took too long to answer', tooOld: _noQuestions);

  /// #661 - the ask card [cardId] puts now, read before a pick is written; null only when the server says
  /// the card no longer waits (404). Any other failure throws: "gone" is never guessed from a read that failed.
  Future<McQuestionAsk?> currentAsk(String cardId) async {
    try {
      return (await questionContext(cardId, 'ask')).ask;
    } on ApiException catch (e) {
      if (e.status == 404 && e.message != _noQuestions) return null;
      rethrow;
    }
  }

  /// #510 - the Analyst answers [question] about option [option] of card [cardId] (null:
  /// the whole question). Nothing reaches the waiting session.
  Future<McAnswer> followup(String cardId, int? option, String question) => _route(
      (c) => c.mcQuestionFollowup(cardId, option, question),
      tooLong: 'The Analyst took too long to answer: try a shorter question',
      tooOld: _noQuestions);

  /// #510 - the Analyst suggests other answers to card [cardId].
  Future<McSuggestions> suggest(String cardId) => _route((c) => c.mcQuestionSuggest(cardId),
      tooLong: 'The Analyst took too long to suggest options', tooOld: _noQuestions);

  /// One call on the server that answers Mission Control: the last one first; a 409 peer answer
  /// names the authority, asked next; an unreachable server moves on. Any other answer is final,
  /// a TIMEOUT included ([tooLong]): that server may still be running the model. Express's own
  /// 404 is a server from before the route ([tooOld]).
  Future<T> _route<T>(Future<T> Function(ApiClient c) call, {required String tooLong, required String tooOld}) async {
    final list = servers();
    if (list.isEmpty) throw const ApiException(0, 'Add a server first: the Analyst reads Mission Control');
    final first = preferred?.call() ?? _last;
    final order = [
      for (final sv in list)
        if (first != null && sv.baseUrl == first.baseUrl) sv,
      for (final sv in list)
        if (first == null || sv.baseUrl != first.baseUrl) sv,
    ];
    final tried = <String>{};
    ApiException? lastError;

    Future<T> one(ServerConfig sv) async {
      tried.add(sv.baseUrl);
      final a = await call(client(sv));
      _last = sv;
      return a;
    }

    for (final sv in order) {
      if (tried.contains(sv.baseUrl)) continue;
      try {
        return await one(sv);
      } on McPeerException catch (e) {
        final target = serverForAuthority(list, e.authority);
        if (target == null) {
          throw ApiException(409, "Mission Control is served by ${e.authority.label} - add that server to this app's list");
        }
        if (tried.contains(target.baseUrl)) {
          throw lastError ?? ApiException(0, "Mission Control's server (${target.name}) is not reachable");
        }
        return one(target);
      } on ApiException catch (e) {
        if (e.isTransport && e.message != ApiClient.timedOutMessage) {
          lastError = ApiException(0, '${sv.name}: ${e.message}');
          continue;
        }
        if (e.isTransport) throw ApiException(0, tooLong);
        // Express's own 404 (no JSON error): a server from before the route.
        if (e.status == 404 && e.message == 'Not found') {
          lastError = ApiException(404, tooOld);
          continue;
        }
        rethrow;
      }
    }
    throw lastError ?? const ApiException(0, 'No server answered for Mission Control');
  }
}
