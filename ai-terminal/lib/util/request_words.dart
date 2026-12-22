// #829 - the words of a request waiting for the owner's approval (a start, a message, a close or an Azure
// DevOps change someone asked for; the server's REQUEST classes). One place: the card's heading, the pop-up
// and the phone alert's body all say it from here. Pure.

/// What a request of class [cls] asks for, after the asker's name. A class this app does not know yet still
/// says that an approval is asked.
String requestPhrase(String? cls) => switch (cls) {
      'start' => 'asks to start a session',
      'message' => 'asks to send a message',
      'close-request' => 'asks to close a session',
      'ado-change' => 'asks to change Azure DevOps',
      _ => 'asks for your approval',
    };

/// A name on one line, with no direction overrides: it is the asker's own word, and it must not reorder or
/// push away the words around it.
String _oneLine(String name) => name
    .replaceAll(RegExp(r'[\u200E\u200F\u202A-\u202E\u2066-\u2069]'), '')
    .replaceAll(RegExp(r'\s+'), ' ')
    .trim();

/// "Duet bridge asks to start a session". [asker] null or empty: nobody named ("A session").
String requestSentence(String? asker, String? cls) {
  final who = asker == null ? '' : _oneLine(asker);
  return '${who.isEmpty ? 'A session' : who} ${requestPhrase(cls)}';
}

/// The time left until [expiresAt], as the person reads it; "expired" once it is past.
String requestTimeLeft(DateTime expiresAt, DateTime now) {
  final left = expiresAt.difference(now);
  if (left <= Duration.zero) return 'expired';
  if (left < const Duration(minutes: 1)) return 'less than a minute left';
  // Rounded down: never promise more time than there is.
  return '${left.inMinutes} min left';
}
