// #729, #829 - what became of an answer sent to a supervisor card, in the person's words. One place for the
// card on Now and the request pop-up, so both say the same thing of the same answer.

import '../api/api_client.dart';
import 'mc_feed.dart';

/// [ok]: the server took it (the card folds). [say]: what the person is told, or null when nothing needs saying.
typedef SupervisorAnswer = ({bool ok, String? say});

/// Sends [ask] for the card [cardId] and words the outcome; [failed] heads a refusal ("Not approved").
/// Never retries: an answer that was lost may have been carried out.
Future<SupervisorAnswer> sendSupervisorAnswer(McFeed feed, String cardId, String failed, Future<void> Function() ask) async {
  try {
    await ask();
    if (!feed.supervisorUnconfirmed.contains(cardId)) return (ok: true, say: null);
    final why = feed.supervisorUncertainWhy[cardId];
    return (ok: true, say: 'Not confirmed: ${why ?? 'no answer came back, so it may not have arrived. Check the session.'}');
  } on ApiException catch (e) {
    // The request went out and no readable answer came back (a proxy's 502 or 504 included): never "not approved".
    const lost = {ApiClient.timedOutMessage, ApiClient.malformedMessage, 'Server unreachable'};
    if (e.status == 502 || e.status == 504 || (e.isTransport && lost.contains(e.message))) {
      return (ok: false, say: 'No answer (${e.message}): it may have gone through. Check before you try again.');
    }
    return (ok: false, say: '$failed: ${e.message}');
  } catch (e) {
    return (ok: false, say: '$failed: $e');
  }
}
