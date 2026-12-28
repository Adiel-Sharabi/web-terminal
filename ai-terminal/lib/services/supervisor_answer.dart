// #729, #829 - what became of an answer sent to a supervisor card, in the person's words. One place for the
// card on Now and the request pop-up, so both say the same thing of the same answer.

import '../api/api_client.dart';
import '../api/mc_models.dart';
import 'mc_feed.dart';

/// [ok]: the server took it (the card folds). [say]: what the person is told, or null when nothing needs saying.
/// [retired]: refused, and the card is gone for good.
typedef SupervisorAnswer = ({bool ok, String? say, bool retired});

/// What is said of an approved close that is under way when the server gives no words of its own.
const String kRequestClosingWords = 'Approved. It closes by itself once it confirms that nothing is left open.';

/// The same for an approved message that waits for its session.
const String kRequestSendingWords = 'Approved. It is sent by itself as soon as the session can take it.';
const String _alreadyGoneWords = 'That session was already gone: nothing was closed by this card.';

/// #763, #1023 - takes back an approved close or message that is under way, at once: the session may close, or take
/// the message, any moment. A second press sends nothing (null); only a refusal opens the button again.
Future<SupervisorAnswer?> takeBackSupervisorRequest(McFeed feed, McCard card) async {
  if (!feed.supervisorTakingBack.add(card.id)) return null;
  feed.changed();
  var taken = false;
  try {
    final r = await sendSupervisorAnswer(feed, card.id, 'Not taken back', () => feed.decideSupervisorCard(card, decision: 'dismiss'));
    taken = r.ok;
    return r;
  } finally {
    if (!taken) feed.supervisorTakingBack.remove(card.id);
    feed.changed();
  }
}

/// Sends [ask] for the card [cardId] and words the outcome; [failed] heads a refusal ("Not approved"), which
/// the card keeps saying ([McFeed.supervisorRefused]).
/// Never retries: an answer that was lost may have been carried out.
Future<SupervisorAnswer> sendSupervisorAnswer(McFeed feed, String cardId, String failed, Future<Object?> Function() ask) async {
  feed.supervisorRefused.remove(cardId);
  SupervisorAnswer refused(String say, {bool retired = false}) {
    feed.supervisorRefused[cardId] = say;
    return (ok: false, say: say, retired: retired);
  }

  try {
    final answer = await ask();
    if (feed.supervisorUnconfirmed.contains(cardId)) {
      final why = feed.supervisorUncertainWhy[cardId];
      return (ok: true, say: 'Not confirmed: ${why ?? 'no answer came back, so it may not have arrived. Check the session.'}', retired: false);
    }
    // An approved close that is not closed: taken, but not done yet (or nothing was left to close).
    if (answer is Map && answer['closed'] == false && (answer['closing'] == true || answer['ended'] == true)) {
      final why = answer['reason'];
      final fallback = answer['closing'] == true ? kRequestClosingWords : _alreadyGoneWords;
      return (ok: true, say: why is String && why.isNotEmpty ? why : fallback, retired: false);
    }
    // An approved message whose session cannot take it yet: taken, and it goes by itself.
    if (answer is Map && answer['waiting'] == true) {
      final why = answer['reason'];
      return (ok: true, say: why is String && why.isNotEmpty ? why : kRequestSendingWords, retired: false);
    }
    return (ok: true, say: null, retired: false);
  } on ApiException catch (e) {
    // The request went out and no readable answer came back (a proxy's 502 or 504 included): never "not approved".
    const lost = {ApiClient.timedOutMessage, ApiClient.malformedMessage, 'Server unreachable'};
    if (e.status == 502 || e.status == 504 || (e.isTransport && lost.contains(e.message))) {
      return refused('No answer (${e.message}): it may have gone through. Check before you try again.');
    }
    return refused('$failed: ${e.message}', retired: e.retired);
  } catch (e) {
    return refused('$failed: $e');
  }
}
