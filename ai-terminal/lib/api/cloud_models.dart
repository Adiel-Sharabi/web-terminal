// #975 - cloud sessions: Claude Code sessions on Anthropic's machines, as one server lists them
// (`GET /api/cloud`). They are not terminal sessions and never become a [Session] row: no PTY,
// no kill. A star and a name can be put on one (#992), here and on the servers, never on
// claude.ai. Parsing is tolerant: a field this app does not understand never drops a list.

import 'dart:math';

import 'models.dart' show TranscriptTurn;

/// Where a cloud session stands, as of its last read - never live.
enum CloudState {
  starting('Starting'),
  running('Running'),

  /// Stopped on the person (#991). Not over: it goes on once claude.ai is answered.
  waiting('Waiting for you'),
  finished('Finished'),
  unknown('Not known yet'),
  failed('Not started');

  const CloudState(this.label);

  /// The word shown for it.
  final String label;

  /// A state this app does not know reads as [unknown].
  static CloudState parse(Object? v) => values.firstWhere((s) => s.name == v, orElse: () => unknown);

  /// Nothing more will change by itself.
  bool get isOver => this == finished || this == failed;
}

String? _text(Object? v) => v is String && v.isNotEmpty ? v : null;
int? _ms(Object? v) => v is num ? v.toInt() : null;

/// What a waiting session waits for (#991). It is answered in claude.ai, never from here.
sealed class CloudWaiting {
  const CloudWaiting();

  /// Null for a kind this app does not know, or content it cannot read in full: no card then.
  static CloudWaiting? fromJson(Object? j) {
    if (j is! Map) return null;
    switch (j['kind']) {
      case 'question':
        final list = j['questions'];
        if (list is! List || list.isEmpty) return null;
        final questions = [for (final q in list) ?CloudQuestion.fromJson(q)];
        return questions.length == list.length ? CloudQuestionWaiting(questions) : null;
      case 'approval':
        final tool = _text(j['tool']);
        return tool == null ? null : CloudApprovalWaiting(tool);
      default:
        return null;
    }
  }
}

class CloudQuestionWaiting extends CloudWaiting {
  const CloudQuestionWaiting(this.questions);

  final List<CloudQuestion> questions;
}

/// A tool call that may be waiting for approval: a read cannot tell that from one still running.
class CloudApprovalWaiting extends CloudWaiting {
  const CloudApprovalWaiting(this.tool);

  final String tool;
}

typedef CloudOption = ({String label, String? description});

class CloudQuestion {
  const CloudQuestion({required this.text, this.header, this.multiSelect = false, this.options = const []});

  final String text;
  final String? header;
  final bool multiSelect;
  final List<CloudOption> options;

  /// Null when the question or one of its options cannot be read.
  static CloudQuestion? fromJson(Object? j) {
    if (j is! Map) return null;
    final text = _text(j['question']);
    final Object raw = j['options'] ?? const <Object>[];
    if (text == null || raw is! List) return null;
    final options = <CloudOption>[
      for (final o in raw)
        if (o is Map && _text(o['label']) != null) (label: _text(o['label'])!, description: _text(o['description'])),
    ];
    if (options.length != raw.length) return null;
    return CloudQuestion(
        text: text, header: _text(j['header']), multiSelect: j['multiSelect'] == true, options: options);
  }
}

/// The longest name the server takes (`MAX_NAME`, lib/cloud-marks.js), in UTF-16 units.
const int kCloudNameMax = 100;

class CloudSession {
  const CloudSession({
    required this.id,
    required this.title,
    required this.project,
    required this.state,
    this.environment,
    this.createdAt,
    this.url,
    this.stateReason,
    this.readAt,
    this.reading = false,
    this.readError,
    this.prompt,
    this.copy = false,
    this.waiting,
    this.titleAt,
    this.favorite,
    this.favoriteRank,
    this.favoriteAt,
    this.archived = false,
    this.lastChangeAt,
  });

  final String id;

  /// The name the person gave it (#992), else the one it was started with.
  final String title;

  /// When [title] was given by hand (ms epoch); null when it never was.
  final int? titleAt;

  /// Starred (#992). Null from an older server, which can neither star nor rename.
  final bool? favorite;

  /// Its place among the favorites; see [Session.favoriteRank].
  final int? favoriteRank;

  /// When it was last starred, unstarred or moved (ms epoch); null when never.
  final int? favoriteAt;

  /// Archived at claude.ai (#1003): kept, but on no list. False from an older server.
  final bool archived;

  /// When what was said, or its state, last changed (ms epoch); null from a server that does not say.
  final int? lastChangeAt;
  final String project;

  /// The environment's name; null is the account's default.
  final String? environment;
  final int? createdAt;
  final String? url;
  final CloudState state;
  final String? stateReason;

  /// When [state] was last read (ms epoch), or null when it never was.
  final int? readAt;

  /// The server is reading the conversation right now: what it answered is the read before (#985).
  final bool reading;

  /// Why the last read failed; null when it did not, and from an older server.
  final String? readError;

  /// What it was to do - sent only for a start that failed, so the words are not lost with it.
  final String? prompt;

  /// Another server started it and reads it in the background; this one holds a copy (#988).
  final bool copy;

  /// What it waits for; null unless [state] is waiting, and from a server that did not say.
  final CloudWaiting? waiting;

  /// The word for [state]. An approval is only ever a "may be".
  String get stateLabel => waiting is CloudApprovalWaiting ? 'May be waiting for approval' : state.label;

  /// Is [other], from any server's list, this same cloud session?
  bool sameAs(CloudSession other) => id == other.id || (url != null && url == other.url);

  /// This session with the newest star and the newest name among it and [copies], other servers'
  /// records of it. Ties are broken by the values, as the servers break them (#992).
  CloudSession withMarksOf(Iterable<CloudSession> copies) {
    var name = this, star = this;
    for (final c in copies) {
      final at = c.titleAt, had = name.titleAt;
      if (at != null && (had == null || at > had || (at == had && c.title.compareTo(name.title) > 0))) name = c;
      if (c.favorite == null) continue;
      final starAt = c.favoriteAt ?? 0, starHad = star.favoriteAt ?? 0;
      final rank = c.favoriteRank, rankHad = star.favoriteRank;
      if (star.favorite == null ||
          starAt > starHad ||
          (starAt == starHad && rank != null && (rankHad == null || rank < rankHad))) {
        star = c;
      }
    }
    return _marked(name.title, name.titleAt, star.favorite, star.favoriteRank, star.favoriteAt);
  }

  /// This session starred at [rank] as of [at]: what a drag shows until the server answers.
  CloudSession starredAt(int rank, int at) => _marked(title, titleAt, true, rank, at);

  /// This session known to be archived at claude.ai, before a server's answer says so.
  CloudSession asArchived() => _marked(title, titleAt, favorite, favoriteRank, favoriteAt, archived: true);

  CloudSession _marked(String title, int? titleAt, bool? favorite, int? favoriteRank, int? favoriteAt,
          {bool? archived}) =>
      CloudSession(
        id: id,
        title: title,
        project: project,
        state: state,
        environment: environment,
        createdAt: createdAt,
        url: url,
        stateReason: stateReason,
        readAt: readAt,
        reading: reading,
        readError: readError,
        prompt: prompt,
        copy: copy,
        waiting: waiting,
        titleAt: titleAt,
        favorite: favorite,
        favoriteRank: favoriteRank,
        favoriteAt: favoriteAt,
        archived: archived ?? this.archived,
        lastChangeAt: lastChangeAt,
      );

  /// Null for anything without an id: there is nothing that could be opened.
  static CloudSession? fromJson(Object? j) {
    if (j is! Map) return null;
    final id = _text(j['id']);
    if (id == null) return null;
    final project = _text(j['project']) ?? '';
    final state = CloudState.parse(j['state']);
    return CloudSession(
      id: id,
      title: _text(j['title']) ?? (project.isEmpty ? 'Cloud session' : project),
      project: project,
      environment: _text(j['environment']),
      createdAt: _ms(j['createdAt']),
      url: _text(j['url']),
      state: state,
      waiting: state == CloudState.waiting ? CloudWaiting.fromJson(j['waiting']) : null,
      stateReason: _text(j['stateReason']),
      readAt: _ms(j['readAt']),
      reading: j['reading'] == true,
      readError: _text(j['readError']),
      prompt: _text(j['prompt']),
      copy: j['copy'] == true,
      titleAt: _ms(j['titleAt']),
      favorite: j['favorite'] is bool ? j['favorite'] as bool : null,
      favoriteRank: _ms(j['favoriteRank']),
      favoriteAt: _ms(j['favoriteAt']),
      archived: j['archived'] == true,
      lastChangeAt: _ms(j['lastChangeAt']),
    );
  }
}

class CloudProject {
  const CloudProject({required this.name, this.environment});

  final String name;

  /// The environment this project starts in, or null for the account's default.
  final String? environment;
}

/// A session a server keeps but does not list, because claude.ai archived it (#1003).
class CloudArchivedMark {
  const CloudArchivedMark({required this.id, this.url, this.at});

  final String id;
  final String? url;

  /// When "archived" was last confirmed (ms epoch).
  final int? at;

  /// Is [session], from any server's list, the one this names?
  bool covers(CloudSession session) => id == session.id || (url != null && url == session.url);
}

/// One server's answer to `GET /api/cloud`.
class CloudListing {
  const CloudListing(
      {this.projects = const [],
      this.environments = const [],
      this.sessions = const [],
      this.removed = const {},
      this.archived = const []});

  final List<CloudProject> projects;
  final List<String> environments;
  final List<CloudSession> sessions;

  /// Ids taken off this server's list. Another server that was down meanwhile may still list them (#988).
  final Set<String> removed;

  /// The archived ones (#1003), none of them in [sessions]. Empty from an older server.
  final List<CloudArchivedMark> archived;

  CloudListing copyWith({List<CloudSession>? sessions, Set<String>? removed, List<CloudArchivedMark>? archived}) =>
      CloudListing(
          projects: projects,
          environments: environments,
          sessions: sessions ?? this.sessions,
          removed: removed ?? this.removed,
          archived: archived ?? this.archived);

  /// Null when the body is not a listing: that is a failure, never "no sessions".
  static CloudListing? fromJson(Object? j) {
    if (j is! Map || j['sessions'] is! List) return null;
    final projects = j['projects'];
    final environments = j['environments'];
    return CloudListing(
      projects: [
        if (projects is List)
          for (final p in projects)
            if (p is Map && _text(p['name']) != null)
              CloudProject(name: _text(p['name'])!, environment: _text(p['environment'])),
      ],
      environments: [
        if (environments is List)
          for (final e in environments)
            if (_text(e) != null) _text(e)!,
      ],
      sessions: [
        for (final s in j['sessions'] as List) ?CloudSession.fromJson(s),
      ],
      removed: {
        if (j['removed'] case final List removed)
          for (final id in removed) ?_text(id),
      },
      archived: [
        if (j['archived'] case final List archived)
          for (final a in archived)
            if (a is Map && _text(a['id']) != null)
              CloudArchivedMark(id: _text(a['id'])!, url: _text(a['url']), at: _ms(a['at'])),
      ],
    );
  }
}

/// How a transcript is asked for.
enum CloudRead {
  /// From the server's last read, at once.
  stored(null),

  /// The person asked (or just opened it, or sent something): read the cloud now.
  now('1'),

  /// A timer asked. The server may answer from its store instead, when reads cost tokens.
  auto('auto');

  const CloudRead(this.refresh);

  /// The `refresh` query value, or null to leave it out.
  final String? refresh;
}

/// `GET /api/cloud/sessions/:id/transcript`: the turns, and the session as of that read.
class CloudTranscript {
  const CloudTranscript({required this.messages, this.session, this.revision, this.unchanged = false});

  final List<TranscriptTurn> messages;

  /// Names these messages; sent back with the next request (#985). Null from an older server.
  final String? revision;

  /// The messages are the ones that were named, so they were not sent again.
  final bool unchanged;
  final CloudSession? session;

  static CloudTranscript? fromJson(Object? j) {
    if (j is! Map || j['messages'] is! List) return null;
    return CloudTranscript(
      messages: (j['messages'] as List)
          .whereType<Map<String, dynamic>>()
          .map(TranscriptTurn.fromJson)
          .toList(growable: false),
      session: CloudSession.fromJson(j['session']),
      revision: _text(j['revision']),
      unchanged: j['unchanged'] == true,
    );
  }
}

/// What one `POST .../message` came to.
class CloudSendResult {
  const CloudSendResult.sent(this.session)
      : ok = true,
        maybeSent = false,
        answered = true,
        error = null,
        archived = false;

  const CloudSendResult.failed(String this.error, {required this.maybeSent, required this.answered, this.archived = false})
      : ok = false,
        session = null;

  /// Refused because claude.ai archived the session (#1003).
  final bool archived;

  final bool ok;
  final CloudSession? session;
  final String? error;

  /// The message may have reached the cloud session, so it is not to be offered again as unsent.
  final bool maybeSent;

  /// The server answered. False (no answer at all) means a repeat of the same text must carry
  /// the same request id, so that it cannot be sent twice.
  final bool answered;
}

/// Whether [url] is a claude.ai page - the only address "Open in claude.ai" will open.
bool isClaudeAiUrl(String? url) {
  if (url == null || !url.startsWith('https://claude.ai/')) return false;
  final uri = Uri.tryParse(url);
  return uri != null && uri.host == 'claude.ai' && uri.userInfo.isEmpty;
}

final Random _random = Random.secure();

/// The id a start or a send carries, so that a repeat of it does nothing twice.
String newCloudRequestId() => [
      for (var i = 0; i < 16; i++) _random.nextInt(256).toRadixString(16).padLeft(2, '0'),
    ].join();
