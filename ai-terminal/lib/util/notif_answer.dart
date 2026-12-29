/// #1026 - answering a waiting question from its notification: which questions get buttons, what
/// the buttons and the notification say, what the payload carries, and which presses were already
/// taken. Pure: [NotificationService] shows it, [NotificationAnswer] presses it.
///
/// Nothing that names the question's words goes into the payload, the marks or a log: the question
/// is told apart by its `toolUseId` and a hash of its content.
library;

import '../api/models.dart';
import 'question_signature.dart';

/// The action id of the button that picks option `i` (0-based) is `answer-<i>`.
const String kAnswerActionPrefix = 'answer-';

/// The action id of "More" / "Back" (four options do not fit) is `answer-page-<n>`.
const String kAnswerPagePrefix = 'answer-page-';

/// Android shows three buttons at most.
const int kMaxNotificationActions = 3;

/// The most options a notification offers: two pages of two.
const int kMaxAnswerOptions = 4;

/// Whether a button press can answer [q]: one question, one pick, no preview layout, two to four
/// options, and a server that will check the press names what is on screen (`answerExpect`).
/// The `hook-` id is the live question; a transcript id may be one already answered, shown under
/// a permission prompt.
bool answerableFromNotification(PendingQuestion? q) {
  if (q == null || !q.answerExpect || !q.toolUseId.startsWith('hook-') || q.questions.length != 1) return false;
  final item = q.questions.single;
  return !item.multiSelect &&
      !item.hasPreview &&
      item.options.length >= 2 &&
      item.options.length <= kMaxAnswerOptions;
}

/// FNV-1a of [s], for marks and payloads that must not carry the words.
String _hash(String s) {
  var h = 0x811c9dc5;
  for (final c in s.codeUnits) {
    h = ((h ^ c) * 0x01000193) & 0xffffffff;
  }
  return h.toRadixString(16);
}

/// What a notification's payload says about the question its buttons answer.
class AnswerRef {
  const AnswerRef({required this.origin, required this.toolUseId, required this.hash, this.page = 0});

  /// The ref of [q] as asked of the server at [origin].
  factory AnswerRef.of(String origin, PendingQuestion q, {int page = 0}) =>
      AnswerRef(origin: origin, toolUseId: q.toolUseId, hash: _hash(questionSignature(q)), page: page);

  /// Null when the payload carries none, or a broken one.
  static AnswerRef? fromJson(Object? json) {
    if (json is! Map) return null;
    final origin = json['origin'], id = json['q'], hash = json['sig'], page = json['page'];
    if (origin is! String || id is! String || hash is! String || origin.isEmpty || id.isEmpty) return null;
    return AnswerRef(origin: origin, toolUseId: id, hash: hash, page: page is int ? page : 0);
  }

  final String origin;
  final String toolUseId;
  final String hash;

  /// Which pair of a four-option question the buttons show.
  final int page;

  Map<String, Object> toJson() => {'origin': origin, 'q': toolUseId, 'sig': hash, if (page != 0) 'page': page};

  /// Whether [q] is still the question the buttons were made from.
  bool matches(PendingQuestion q) => q.toolUseId == toolUseId && _hash(questionSignature(q)) == hash;

  /// The same question by content alone, whatever id it is reported under.
  bool sameWords(PendingQuestion q) => _hash(questionSignature(q)) == hash;

  /// The key of its mark.
  String markKey(String sessionId) => '$origin|$sessionId|$toolUseId|$hash';
}

/// Put before the action id of an answer pressed while the phone stayed locked, by the patched
/// notification plugin (`ActionBroadcastReceiver.LOCKED_PREFIX`). Such a press sends nothing.
const String kLockedPressPrefix = 'locked:';

/// The option or page an action id stands for; null for any other button.
({int? option, int? page}) answerActionOf(String? actionId) {
  if (actionId == null || !actionId.startsWith(kAnswerActionPrefix)) return (option: null, page: null);
  if (actionId.startsWith(kAnswerPagePrefix)) {
    return (option: null, page: int.tryParse(actionId.substring(kAnswerPagePrefix.length)));
  }
  return (option: int.tryParse(actionId.substring(kAnswerActionPrefix.length)), page: null);
}

String _clip(String s, int max) => s.length <= max ? s : '${s.substring(0, max - 1).trimRight()}…';

/// One button: its action id, its title, and whether it answers (which needs the phone unlocked).
typedef AnswerButton = ({String id, String title, bool answers});

/// The buttons of [item] on [page]: every option when they fit, else two and "More" / "Back".
List<AnswerButton> answerButtons(PendingQuestionItem item, int page) {
  AnswerButton option(int i) => (id: '$kAnswerActionPrefix$i', title: '${i + 1}. ${_clip(item.options[i].label, 40)}', answers: true);
  final n = item.options.length;
  if (n <= kMaxNotificationActions) return [for (var i = 0; i < n; i++) option(i)];
  final second = page == 1;
  final other = second ? 0 : 1;
  return [
    for (var i = second ? 2 : 0; i < (second ? n : 2); i++) option(i),
    (id: '$kAnswerPagePrefix$other', title: second ? 'Back' : 'More', answers: false),
  ];
}

/// The notification's body: what is asked, then the options numbered as the buttons are.
String answerBody(PendingQuestionItem item) => [
      _clip(item.question.isNotEmpty ? item.question : item.header, 300),
      for (var i = 0; i < item.options.length; i++) '${i + 1}. ${_clip(item.options[i].label, 80)}',
    ].join('\n');

/// The presses already taken, so a question is never answered twice from this phone. A mark is
/// `checking` while the press is being checked (nothing sent yet: it lapses soon, should the
/// process die there) and `posted` from just before the answer leaves.
class AnswerMarks {
  AnswerMarks._(this._marks);

  factory AnswerMarks.empty() => AnswerMarks._({});

  factory AnswerMarks.fromJson(Object? json) {
    final out = <String, ({bool posted, int at})>{};
    if (json is Map) {
      for (final e in json.entries) {
        final v = e.value;
        if (v is Map && v['at'] is int) out[e.key.toString()] = (posted: v['posted'] == true, at: v['at'] as int);
      }
    }
    return AnswerMarks._(out);
  }

  static const int checkingMs = 60 * 1000;
  static const int postedMs = 24 * 60 * 60 * 1000;

  final Map<String, ({bool posted, int at})> _marks;

  bool _live(({bool posted, int at}) m, int now) => now - m.at < (m.posted ? postedMs : checkingMs);

  bool taken(String key, int now) {
    final m = _marks[key];
    return m != null && _live(m, now);
  }

  /// False when the question was already taken.
  bool claim(String key, int now) {
    if (taken(key, now)) return false;
    _marks[key] = (posted: false, at: now);
    return true;
  }

  void posted(String key, int now) => _marks[key] = (posted: true, at: now);

  void release(String key) => _marks.remove(key);

  Map<String, Object> toJson(int now) => {
        for (final e in _marks.entries)
          if (_live(e.value, now)) e.key: {'posted': e.value.posted, 'at': e.value.at},
      };
}

/// The words of a refusal that left nothing on the screen: [status] and [error] are the server's.
String answerNotSentWords(int status, String error) => switch (error) {
      'question-changed' => 'Not sent: that question is no longer on screen.',
      'question-already-answered' => 'Not sent: that question was already answered.',
      'permission-pending' => 'Not sent: a permission request is waiting on screen. Open the session.',
      _ => switch (status) {
          401 || 403 => 'Not sent: the server no longer accepts this phone.',
          404 => 'Not sent: the session is no longer there.',
          409 => 'Not sent: another answer is being typed into the session.',
          429 => 'Not sent: the server is busy. Open the session to answer.',
          _ => 'Not sent: the server refused it. Open the session to answer.',
        },
    };

/// The statuses after which the answer is certainly not on its way.
const Set<int> kAnswerNotSentStatuses = {400, 401, 403, 404, 409, 429};
