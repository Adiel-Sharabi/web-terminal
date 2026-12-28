// #507 - Mission Control's wire shapes (`/api/mc/*`, the contract in
// `docs/mission-control.md`), as the companion reads them.
//
// The SERVER owns every rule here - which card ranks first and why, what a project's
// counts are, which server answers - and this file only reads its answer. Every field is
// optional and every value is tolerated: a missing or junk field reads as null/empty/0,
// never an exception, because the routes are new and a server one release older or newer
// must not take the screen down with it. Nothing is guessed: an unknown is null and the
// screen says it does not know.

import 'models.dart' show BriefDecision;
import 'supervisor_models.dart' show SupervisorCard, SupervisorCase;

String? _str(dynamic v) {
  if (v is! String) return null;
  final t = v.trim();
  return t.isEmpty ? null : t;
}

int? _int(dynamic v) => v is int ? v : (v is num && v.isFinite && v.abs() < 9e18 ? v.toInt() : null);

int _count(dynamic v) {
  final n = _int(v);
  return n == null || n < 0 ? 0 : n;
}

bool _bool(dynamic v) => v == true;

Map<String, dynamic> _map(dynamic v) => v is Map<String, dynamic> ? v : const <String, dynamic>{};

List<T> _list<T>(dynamic v, T? Function(dynamic) parse) =>
    v is List ? List<T>.unmodifiable(v.map(parse).whereType<T>()) : List<T>.unmodifiable(const []);

/// The largest instant [DateTime] can hold; beyond it the constructor throws.
const int _maxMs = 8640000000000000;

/// #523 - the longest NEW line name the server takes (one line): lib/session-brief.js
/// LIMITS.line, gated by scripts/check-shared-constants.js.
const int kMcLineNameMax = 80;

DateTime? _at(dynamic v) {
  final ms = _int(v);
  return ms == null || ms <= 0 || ms > _maxMs ? null : DateTime.fromMillisecondsSinceEpoch(ms);
}

/// A `409 {role: 'peer', authority: {name, url}}` answer: this server is not the one that
/// computes Mission Control, and it names the one that does.
class McAuthority {
  final String? name;
  final String? url;
  const McAuthority({this.name, this.url});

  /// The authority a 409 body names, or null when the body is not a peer answer.
  static McAuthority? fromPeerAnswer(dynamic json) {
    final m = _map(json);
    if (m['role'] != 'peer') return null;
    final a = m['authority'];
    if (a is String) return McAuthority(name: _str(a));
    final am = _map(a);
    return McAuthority(name: _str(am['name']), url: _str(am['url']));
  }

  /// What the screen calls it: its name, else its url, else "another server".
  String get label => name ?? url ?? 'another server';
}

/// One count row (`Counts` in the contract). [stages] is the subjects per progress stage,
/// IN THE SERVER'S ORDER (the server owns the order, `lib/mc-stage.js`); empty when the
/// server does not send it.
class McCounts {
  final int active;
  final int needsYou;
  final int waitsOnOthers;
  final int doneWeek;
  final int sessions;
  final List<McStageCount> stages;

  const McCounts({
    this.active = 0,
    this.needsYou = 0,
    this.waitsOnOthers = 0,
    this.doneWeek = 0,
    this.sessions = 0,
    this.stages = const [],
  });

  static McCounts fromJson(dynamic json) {
    final m = _map(json);
    final raw = m['stages'];
    List<McStageCount> stages;
    if (raw is List) {
      stages = _list(raw, McStageCount.fromJson);
    } else if (raw is Map) {
      // A map keeps the server's insertion order in Dart's decoder.
      stages = List.unmodifiable([
        for (final e in raw.entries)
          if (e.key is String && (e.key as String).trim().isNotEmpty) McStageCount((e.key as String).trim(), _count(e.value)),
      ]);
    } else {
      stages = const [];
    }
    return McCounts(
      active: _count(m['active']),
      needsYou: _count(m['needsYou']),
      waitsOnOthers: _count(m['waitsOnOthers']),
      doneWeek: _count(m['doneWeek']),
      sessions: _count(m['sessions']),
      stages: stages,
    );
  }

  /// The subjects the stage bar spans.
  int get stageTotal => stages.fold(0, (a, s) => a + s.count);
}

class McStageCount {
  final String stage;
  final String? label;
  final int count;
  const McStageCount(this.stage, this.count, [this.label]);

  static McStageCount? fromJson(dynamic json) {
    final m = _map(json);
    final stage = _str(m['stage']);
    if (stage == null) return null;
    return McStageCount(stage, _count(m['count']), _str(m['label']));
  }

  /// What the bar's legend says: the server's label, else the stage id made readable.
  String get name => label ?? stage.replaceAll('-', ' ');
}

class McArea {
  final String id;
  final String name;
  final McCounts counts;
  const McArea({required this.id, required this.name, this.counts = const McCounts()});

  static McArea? fromJson(dynamic json) {
    final m = _map(json);
    final name = _str(m['name']) ?? _str(m['id']);
    if (name == null) return null;
    return McArea(id: _str(m['id']) ?? name, name: name, counts: McCounts.fromJson(m['counts']));
  }
}

class McProject {
  final String id;
  final String name;

  /// `github owner/repo`, `ado Project`, or null.
  final String? trackerLabel;
  final List<McArea> areas;
  final McCounts counts;

  const McProject({required this.id, required this.name, this.trackerLabel, this.areas = const [], this.counts = const McCounts()});

  static McProject? fromJson(dynamic json) {
    final m = _map(json);
    final id = _str(m['id']);
    final name = _str(m['name']) ?? id;
    if (name == null) return null;
    final t = _map(m['tracker']);
    final kind = _str(t['kind']);
    final where = _str(t['repo']) ?? _str(t['project']);
    return McProject(
      id: id ?? name,
      name: name,
      trackerLabel: where == null ? null : (kind == 'ado' ? 'ADO $where' : where),
      areas: _list(m['areas'], McArea.fromJson),
      counts: McCounts.fromJson(m['counts']),
    );
  }
}

/// A session a card blocks, by name.
class McSessionRef {
  final String? server;
  final String? id;
  final String? name;
  const McSessionRef({this.server, this.id, this.name});

  static McSessionRef? fromJson(dynamic json) {
    final m = _map(json);
    final id = _str(m['id']);
    final name = _str(m['name']);
    if (id == null && name == null) return null;
    return McSessionRef(server: _str(m['server']), id: id, name: name);
  }
}

/// Why a card ranks where it does (`why` in the contract). [text] is the server's own
/// sentence ("blocks 3 sessions"); the screen shows it as is.
class McWhy {
  final int blocks;
  final List<McSessionRef> blockedSessions;
  final int? severity;
  final int? ageMin;
  final String? text;

  /// #706 - what the agent said on its own ask or wait: why now (one line) and what waits on it, as a
  /// count or as refs. Null / 0 / empty when it said nothing (the server then gives its own [text]).
  final String? said;
  final int saidBlocksCount;
  final List<String> saidBlocksRefs;
  const McWhy({
    this.blocks = 0,
    this.blockedSessions = const [],
    this.severity,
    this.ageMin,
    this.text,
    this.said,
    this.saidBlocksCount = 0,
    this.saidBlocksRefs = const [],
  });

  /// #706 - "blocks 3" or "blocks #12, #13": what the agent says waits on this, null when it said none.
  String? get saidBlocks => saidBlocksRefs.isNotEmpty
      ? 'blocks ${saidBlocksRefs.join(', ')}'
      : saidBlocksCount > 0
          ? 'blocks $saidBlocksCount'
          : null;

  /// #706 - the agent's own reason line ("the release waits; blocks #703"), null when it said nothing.
  /// It stands in place of the server's [text]: one reason line on a card, the agent's word first.
  String? get agentLine {
    final parts = [?said, ?saidBlocks];
    return parts.isEmpty ? null : parts.join('; ');
  }

  static McWhy fromJson(dynamic json) {
    final m = _map(json);
    return McWhy(
      blocks: _count(m['blocks']),
      blockedSessions: _list(m['blockedSessions'], McSessionRef.fromJson),
      severity: _int(m['severity']),
      ageMin: _int(m['ageMin']),
      text: _str(m['text']),
      said: _str(m['said']),
      saidBlocksCount: m['saidBlocks'] is num ? _count(m['saidBlocks']) : 0,
      saidBlocksRefs: m['saidBlocks'] is List ? List<String>.unmodifiable((m['saidBlocks'] as List).map(_str).whereType<String>()) : const [],
    );
  }
}

/// #522 - what an action card asks the person to do: the steps, in order, and the device
/// or place it needs ([where], null when the session did not say).
class McAction {
  final List<String> steps;
  final String? where;
  const McAction({this.steps = const [], this.where});

  /// Null when the card is not an action (the server sends `action: null`).
  static McAction? fromJson(dynamic json) {
    if (json is! Map) return null;
    final m = _map(json);
    final steps = m['steps'];
    return McAction(
      steps: steps is List ? List<String>.unmodifiable(steps.map(_str).whereType<String>()) : const [],
      where: _str(m['where']),
    );
  }
}

/// #531 - one question of a question card's AskUserQuestion, as the card face shows it: the
/// server's one line of plain text, with the header the agent gave it (null when none).
class McCardQuestion {
  final String? header;
  final String text;
  const McCardQuestion({this.header, required this.text});

  /// Null when it has no text: a question with no words says nothing.
  static McCardQuestion? fromJson(dynamic json) {
    final m = _map(json);
    final text = _str(m['text']);
    return text == null ? null : McCardQuestion(header: _str(m['header']), text: text);
  }
}

/// #547 - the session a reported wait may have been answered in: the person typed a prompt there
/// after the wait was reported (a child, or another session on the same work item). The card
/// says so and offers "Tell it"; the server decides who counts and sends the news.
class McAnsweredIn {
  final String? sessionId;
  final String? name;
  final String? server;
  final DateTime? at;
  const McAnsweredIn({this.sessionId, this.name, this.server, this.at});

  static McAnsweredIn? fromJson(dynamic json) {
    final m = _map(json);
    final id = _str(m['sessionId']);
    return id == null ? null : McAnsweredIn(sessionId: id, name: _str(m['name']), server: _str(m['server']), at: _at(m['at']));
  }
}

/// One "Answer now" card: a session stuck on the person. The server ranks them; [rank]
/// and the list order are its answer. An `action` card (#522) is the same shape, served in
/// [McNow.actions] (My to-do) instead, with [action] and, after a refused Done, [done].
class McCard {
  final String id;

  /// `question`, `permission`, `decision`, `wait`, `action`, `ask`, `possible-ask` - or any newer kind, kept as sent.
  final String kind;

  /// False for an `ask` or a `possible-ask` (#526): a decision the session works around, so it is
  /// not held up by it. Absent (an older server): true.
  final bool blocking;

  /// An `ask` (#526): the short name of the decision, the same one the answer typed back carries.
  final String? askId;

  /// An `ask`: what an answer typed from the card begins with, so the session can tell WHICH
  /// decision it answers. The server words it; the app only prepends it.
  final String? replyPrefix;

  /// An `ask` the person may have answered by typing into the session (the card is dimmed), or
  /// (#547) a reported wait they may have answered in ANOTHER session ([answeredIn]).
  final bool maybeAnswered;

  /// #547: where the person may have answered this wait; null on every card but a marked wait.
  final McAnsweredIn? answeredIn;
  final String? server;
  final String? serverUrl;
  final String? sessionId;
  final String? sessionName;
  final String? project;
  final String? subjectKey;
  final String? ref;
  final String? title;
  final String? what;
  final McWhy why;
  final int? rank;
  final DateTime? askedAt;

  /// #718 - the latest time the session said it waits on this card (a reported wait's latest report, a
  /// prompt's start); null from an older server. An answered card a later read lists with a NEWER
  /// saidAt was not taken ([McCardLives]).
  final DateTime? saidAt;

  /// #718 - what Done on an action card checks first, as the card names them ("PR #703"); empty when
  /// Done cannot check anything (the session is then the judge).
  final List<String> checks;
  final BriefDecision? decision;
  final bool hasQuestion;

  /// #531: a question card's questions as the server read them off the session's screen (each
  /// one line of plain text, at most four); empty when the card is not a question or its text
  /// could not be read - the card face then says so rather than show the wait's generic words.
  final List<McCardQuestion> questions;

  /// #522: what to do and where, on an `action` card; null on every other kind.
  final McAction? action;

  /// #522: what became of its Done (refused with the server's words, maybe told, told); null
  /// when Done was never pressed. My to-do never serves a told card; a subject may, briefly.
  final McPark? done;

  /// #882 - its "Tell it" that the session has not taken yet; null: none.
  final McPark? tell;

  /// #729 - a supervisor recommendation card ([proposal]) or escalated case ([supCase]), built by the app
  /// from `GET /api/supervisor/state` ([supervisorCardsOf]); null on every card of Mission Control's own.
  /// Answered by the supervisor's routes, never by typing into the session from here.
  final SupervisorCard? proposal;

  /// #763 - until when a request ([isRequest]) can be approved, on this device's clock; null: not said.
  final DateTime? expiresAt;
  final SupervisorCase? supCase;

  const McCard({
    required this.id,
    this.kind = 'wait',
    this.blocking = true,
    this.askId,
    this.replyPrefix,
    this.maybeAnswered = false,
    this.answeredIn,
    this.server,
    this.serverUrl,
    this.sessionId,
    this.sessionName,
    this.project,
    this.subjectKey,
    this.ref,
    this.title,
    this.what,
    this.why = const McWhy(),
    this.rank,
    this.askedAt,
    this.saidAt,
    this.checks = const [],
    this.decision,
    this.hasQuestion = false,
    this.questions = const [],
    this.action,
    this.done,
    this.tell,
    this.proposal,
    this.supCase,
    this.expiresAt,
  });

  /// #729 - a supervisor's card or case, not one of Mission Control's waits.
  bool get isSupervisor => proposal != null || supCase != null;

  /// #763 - an agent's request that waits for the person's Approve: shown first, and never as the supervisor's.
  bool get isRequest => proposal?.request != null;

  /// A request that waits for the person: not one they approved that now closes, or is sent, by itself.
  bool get isOpenRequest => isRequest && !proposal!.request!.underWay;

  /// #1023 - a message that only waits for its session: nothing to answer, so it is no card and no count.
  bool get waitsToSend => proposal?.request?.state == 'sending';

  /// Null when it has no id: a card that cannot be addressed cannot be parked or answered.
  static McCard? fromJson(dynamic json) {
    final m = _map(json);
    final id = _str(m['id']);
    if (id == null) return null;
    return McCard(
      id: id,
      kind: _str(m['kind']) ?? 'wait',
      blocking: m['blocking'] != false,
      askId: _str(m['askId']),
      // Kept as sent: its trailing space is part of the words the server chose (_str trims).
      replyPrefix: m['replyPrefix'] is String && (m['replyPrefix'] as String).trim().isNotEmpty ? m['replyPrefix'] as String : null,
      maybeAnswered: _bool(m['maybeAnswered']),
      answeredIn: McAnsweredIn.fromJson(m['answeredIn']),
      server: _str(m['server']),
      serverUrl: _str(m['serverUrl']),
      sessionId: _str(m['sessionId']),
      sessionName: _str(m['sessionName']),
      project: _str(m['project']),
      subjectKey: _str(m['subjectKey']),
      ref: _str(m['ref']),
      title: _str(m['title']),
      what: _str(m['what']),
      why: McWhy.fromJson(m['why']),
      rank: _int(m['rank']),
      askedAt: _at(m['askedAt']),
      saidAt: _at(m['saidAt']),
      checks: _list(m['checks'], (dynamic c) => _str(_map(c)['label'])),
      decision: BriefDecision.fromJson(m['decision']),
      hasQuestion: _bool(m['hasQuestion']),
      questions: _list(m['questions'], McCardQuestion.fromJson),
      action: McAction.fromJson(m['action']),
      done: m['done'] is Map ? McPark.fromJson(m['done']) : null,
      tell: m['tell'] is Map ? McPark.fromJson(m['tell']) : null,
    );
  }

  /// #522: a thing to DO, never phrased or answered as a question.
  bool get isAction => kind == 'action';

  /// #732 - a close-out the supervisor could not finish, an unsent draft holding back the server's prompts, or a
  /// background agent waiting on the person: no wait, answered in its session. The kind as a tag says it (a wait's kind is its own word).
  String get kindLabel => switch (kind) {
        'closeout' => 'close-out',
        'draft' => 'unsent draft',
        'agent' => 'background agent',
        _ => kind,
      };

  /// A card with a session can be answered: a question, a permission, a decision or a
  /// reported wait.
  bool get answerable => sessionId != null;

  /// An ask is no wait (its session is moving on), so it is answered by a reply typed from
  /// the card itself (#526).
  bool get isAsk => kind == 'ask';

  /// A question a session's last reply may have put that it never reported (#526): a guess the
  /// server quotes, answered in the person's own words.
  bool get isPossibleAsk => kind == 'possible-ask';

  /// Answered by the reply dialog rather than the answer sheet.
  bool get usesReplyDialog => isAsk || isPossibleAsk;

  /// #661 - the words the card puts to the person; a card whose words changed shows the old ones struck out.
  String? get askedWords => decision?.question ?? (questions.isNotEmpty ? questions.first.text : null) ?? what ?? title;
}

/// What became of a to-do's park message (#506): `sending`, `delivered`, `refused` (the
/// session's gates said no; [reason] says why in plain words, and only the person sends it
/// again), `uncertain` (it may have landed; never sent again) or `none` (a prompt on its
/// screen: never sent; [reason] says so). The server's words.
class McPark {
  final String? state;
  final String? refused;
  final String? reason;
  final DateTime? at;

  /// #882 - its session cannot take it yet: the server keeps it and tells it by itself. [waitsFor]: what it
  /// waits for; [whenTurnEnds]: the session's turn only.
  final bool held;
  final String? waitsFor;
  final bool whenTurnEnds;
  const McPark({this.state, this.refused, this.reason, this.at, this.held = false, this.waitsFor, this.whenTurnEnds = false});

  static McPark fromJson(dynamic json) {
    final m = _map(json);
    return McPark(
        state: _str(m['state']),
        refused: _str(m['refused']),
        reason: _str(m['reason']),
        at: _at(m['at']),
        held: _bool(m['held']),
        waitsFor: _str(m['waitsFor']),
        whenTurnEnds: _bool(m['whenTurnEnds']));
  }

  /// #882 - "told when ..." of a held message; null: not held.
  String? get heldWords => held ? mcHeldWords(waitsFor, whenTurnEnds) : null;

  /// A second press would send nothing: it is held, or may have arrived.
  bool get holdsSecondPress => held || maybeSent;

  /// The session was not told, and the person may ask again.
  bool get isRefused => state == 'refused';

  /// The session was not told, and why ([reason]): a refusal, or a prompt on its screen. A held one is not:
  /// it is still to be told.
  bool get notSent => !held && (state == 'refused' || state == 'none');

  /// It may have reached the session (no answer came, or none yet).
  bool get maybeSent => state == 'uncertain' || state == 'sending';
}

/// #882 - when a held message is told, as the end of a sentence.
String mcHeldWords(String? waitsFor, bool whenTurnEnds) =>
    whenTurnEnds ? 'told when its turn ends' : 'told when it can take it: ${waitsFor ?? 'it cannot take it yet'}';

/// One "My to-do" entry: a hands-on thing for the desk, parked by its session.
class McTodo {
  final String id;
  final String? cardId;
  final String? subjectKey;
  final String? ref;
  final String? title;
  final String? project;
  final String? text;
  final String? server;
  final String? sessionId;
  final DateTime? createdAt;
  final DateTime? doneAt;
  final String? sessionName;

  /// #711 - what the card asked (one line); a possible-ask or a decision has no title. Null from an older server.
  final String? what;
  final McPark park;

  /// #713 - why the server ended this to-do by itself ("session-closed"); null: it is open or finished by the
  /// person. An ended to-do is listed under Done, with this reason and no Reopen.
  final String? ended;

  const McTodo({
    required this.id,
    this.cardId,
    this.subjectKey,
    this.ref,
    this.title,
    this.project,
    this.text,
    this.server,
    this.sessionId,
    this.createdAt,
    this.doneAt,
    this.sessionName,
    this.what,
    this.park = const McPark(),
    this.ended,
  });

  static McTodo? fromJson(dynamic json) {
    final m = _map(json);
    final id = _str(m['id']);
    if (id == null) return null;
    return McTodo(
      id: id,
      cardId: _str(m['cardId']),
      subjectKey: _str(m['subjectKey']),
      ref: _str(m['ref']),
      title: _str(m['title']),
      project: _str(m['project']),
      text: _str(m['text']),
      server: _str(m['server']),
      sessionId: _str(m['sessionId']),
      createdAt: _at(m['createdAt']),
      doneAt: _at(m['doneAt']),
      sessionName: _str(m['sessionName']),
      what: _str(m['what']),
      park: McPark.fromJson(m['park']),
      ended: _str(m['ended']),
    );
  }

  bool get done => doneAt != null || ended != null;

  /// The words for [ended] (an unknown reason from a newer server reads as a plain end).
  String? get endedWords => switch (ended) {
        null => null,
        'session-closed' => 'Ended: its session closed',
        _ => 'Ended: it was no longer needed',
      };
}

/// #724 - a Later the server reports as running (`laters` on `GET /api/mc/now`): the card it hides, so a
/// device that did not start it (or lost it with an app restart) draws its row.
class McLater {
  final McCard card;
  final DateTime until;

  /// When it was put off; null when the server did not record it.
  final DateTime? at;
  const McLater({required this.card, required this.until, this.at});

  static McLater? fromJson(dynamic json) {
    final m = _map(json);
    final card = McCard.fromJson(m['card']);
    final until = _at(m['until']);
    if (card == null || until == null) return null;
    return McLater(card: card, until: until, at: _at(m['at']));
  }

  /// The hours it was put off for (at least 1): what its row says.
  int get hours {
    final from = at;
    if (from == null) return 1;
    final h = (until.difference(from).inMinutes / 60).round();
    return h < 1 ? 1 : h;
  }
}

/// `GET /api/mc/now`.
class McNow {
  final List<McCard> answerNow;

  /// #522: the action cards, ranked; the top of My to-do. Empty from an older server.
  final List<McCard> actions;
  final List<McTodo> todo;

  /// #724 - the Laters running, with their cards. Empty from an older server.
  final List<McLater> laters;

  /// #724 - the server sent the `laters` list at all (even an empty one): it can report them, and it has the
  /// Bring back route (`POST /api/mc/later/cancel`); an older one has neither.
  final bool reportsLaters;
  final List<McProject> projects;

  /// #523 - the lines of work, which replace the projects at the top. Null: an older
  /// server sends none, and the screen shows [projects] as before.
  final List<McLine>? lines;
  final DateTime? generatedAt;

  const McNow({
    this.answerNow = const [],
    this.actions = const [],
    this.todo = const [],
    this.laters = const [],
    this.reportsLaters = false,
    this.projects = const [],
    this.lines,
    this.generatedAt,
  });

  static McNow fromJson(dynamic json) {
    final m = _map(json);
    return McNow(
      answerNow: _list(m['answerNow'], McCard.fromJson),
      actions: _list(m['actions'], McCard.fromJson),
      todo: _list(m['todo'], McTodo.fromJson),
      laters: _list(m['laters'], McLater.fromJson),
      reportsLaters: m['laters'] is List,
      projects: _list(m['projects'], McProject.fromJson),
      lines: m['lines'] is List ? _list(m['lines'], McLine.fromJson) : null,
      generatedAt: _at(m['generatedAt']),
    );
  }
}

/// `GET /api/mc/projects`.
class McProjects {
  final List<McProject> projects;
  final DateTime? generatedAt;
  const McProjects({this.projects = const [], this.generatedAt});

  static McProjects fromJson(dynamic json) {
    final m = _map(json);
    return McProjects(projects: _list(m['projects'], McProject.fromJson), generatedAt: _at(m['generatedAt']));
  }
}

/// `POST /api/mc/todo` (and a to-do's `park` retry): the recorded to-do and whether the
/// park message reached the session. [refused] is why it did not, in the server's plain
/// words when it sends them (`reason`), else its code; [uncertain]: it may have landed;
/// [already]: the card was moved before, so nothing was sent this time.
class McTodoResult {
  final McTodo? todo;
  final bool delivered;
  final String? refused;
  final bool uncertain;
  final bool already;

  /// #718 - Done's check of the card's PRs failed ("Still open: PR #703"): nothing was sent.
  final String? notDone;

  /// #718 - the PRs Done could not read; it told the session all the same.
  final List<String> unchecked;

  /// #882 - the session cannot take it yet: the server keeps it and tells it by itself (a held Done is
  /// [delivered] too: it IS done). [heldWords] says when.
  final bool held;
  final String? heldWords;
  const McTodoResult({this.todo, this.delivered = false, this.refused, this.uncertain = false, this.already = false,
      this.notDone, this.unchecked = const [], this.held = false, this.heldWords});

  static McTodoResult fromJson(dynamic json) {
    final m = _map(json);
    return _of(_map(m['parked']), McTodo.fromJson(m['todo']));
  }

  /// #522: `POST /api/mc/actions/done`'s answer: its `done` is the park answer's shape.
  static McTodoResult fromDone(dynamic json) => _of(_map(_map(json)['done']), null);

  /// #547: `POST /api/mc/tell`'s answer: its `tell` is the park answer's shape too.
  static McTodoResult fromTell(dynamic json) => _of(_map(_map(json)['tell']), null);

  static McTodoResult _of(Map<String, dynamic> parked, McTodo? todo) {
    final refused = parked['refused'];
    final held = _bool(parked['held']);
    return McTodoResult(
      todo: todo,
      held: held,
      heldWords: held ? mcHeldWords(_str(parked['waitsFor']), _bool(parked['whenTurnEnds'])) : null,
      delivered: _bool(parked['delivered']),
      // A held message is not refused (the server says 'held' there for an app from before this).
      refused: held || parked['checked'] == false ? null : _str(parked['reason']) ?? (refused is String ? _str(refused) : (refused == true ? 'refused' : null)),
      uncertain: _bool(parked['uncertain']),
      already: _bool(parked['already']),
      notDone: parked['checked'] == false ? (_str(parked['reason']) ?? 'the outcome is not there yet') : null,
      unchecked: _strings(parked['unchecked']),
    );
  }
}

// --- #508 / #509: subjects, their stage, sessions and runs ----------------------------

List<String> _strings(dynamic v) =>
    v is List ? List<String>.unmodifiable(v.map(_str).whereType<String>()) : const <String>[];

/// [items] with only the first of each [id]: a repeated id in junk data would give two
/// sibling widgets the same key.
List<T> _firstOf<T>(List<T> items, String Function(T) id) {
  final seen = <String>{};
  return List<T>.unmodifiable(items.where((x) => seen.add(id(x))));
}

/// The progress stages in order, as the contract lists them (`docs/mission-control.md`,
/// Stage; the server owns the order in `lib/mc-stage.js`, and the wire carries no copy of
/// it). A stage outside it is shown by its name, never dropped.
const List<String> kMcStageOrder = [
  'triage',
  'reproduced',
  'planned',
  'fixing',
  'pr-open',
  'in-review',
  'merged',
  'tested',
];

/// A stage id made readable: `pr-open` -> `PR open`.
String mcStageLabel(String stage) => switch (stage) {
      'pr-open' => 'PR open',
      'in-review' => 'In review',
      _ => stage.isEmpty ? stage : '${stage[0].toUpperCase()}${stage.substring(1).replaceAll('-', ' ')}',
    };

/// A pull request linked to a work item.
class McPr {
  final String? url;
  final int? number;
  final String? repo;

  /// `open`, `merged`, `closed`, or null (unknown).
  final String? state;
  final bool draft;
  const McPr({this.url, this.number, this.repo, this.state, this.draft = false});

  static McPr? fromJson(dynamic json) {
    final m = _map(json);
    final url = _str(m['url']);
    final number = _int(m['number']);
    if (url == null && number == null) return null;
    return McPr(url: url, number: number, repo: _str(m['repo']), state: _str(m['state']), draft: _bool(m['draft']));
  }

  String get label => [
        number == null ? 'PR' : 'PR #$number',
        if (draft) 'draft' else ?state,
      ].join(' ');
}

/// What the tracker says about a work item (`Meta` in the contract, #502).
class McMeta {
  final String? key;
  final String? ref;

  /// `github`, `ado`, or null.
  final String? tracker;
  final String? url;
  final String? title;
  final String? type;
  final String? state;
  final bool closed;

  /// 1 = highest; null when the tracker has none.
  final int? severity;

  /// The tracker's own severity text (`2 - High`), or null.
  final String? severityText;
  final int? priority;
  final String? createdBy;
  final DateTime? createdAt;
  final String? assignee;
  final String? area;
  final List<String> labels;
  final List<McPr> prs;

  /// A one-line summary, when the server sends one (the contract has none yet).
  final String? summary;
  final DateTime? staleSince;
  final String? error;
  final String? warning;

  const McMeta({
    this.key,
    this.ref,
    this.tracker,
    this.url,
    this.title,
    this.type,
    this.state,
    this.closed = false,
    this.severity,
    this.severityText,
    this.priority,
    this.createdBy,
    this.createdAt,
    this.assignee,
    this.area,
    this.labels = const [],
    this.prs = const [],
    this.summary,
    this.staleSince,
    this.error,
    this.warning,
  });

  static McMeta? fromJson(dynamic json) {
    if (json is! Map<String, dynamic>) return null;
    final m = json;
    return McMeta(
      key: _str(m['key']),
      ref: _str(m['ref']),
      tracker: _str(m['tracker']),
      url: _str(m['url']),
      title: _str(m['title']),
      type: _str(m['type']),
      state: _str(m['state']),
      closed: _bool(m['closed']),
      severity: _int(m['severity']),
      severityText: _str(m['severityText']),
      priority: _int(m['priority']),
      createdBy: _str(m['createdBy']),
      createdAt: _at(m['createdAt']),
      assignee: _str(m['assignee']),
      area: _str(m['area']),
      labels: _strings(m['labels']),
      prs: _list(m['prs'], McPr.fromJson),
      summary: _str(m['summary']),
      staleSince: _at(m['staleSince']),
      error: _str(m['error']),
      warning: _str(m['warning']),
    );
  }

  /// What a row says about severity: the tracker's text, else `severity N`, else null.
  String? get severityLabel => severityText ?? (severity == null ? null : 'severity $severity');
}

/// One step a subject reached, and what showed it (`history[]` in `Stage`).
class McStageStep {
  final String stage;
  final DateTime? at;

  /// `report`, `pr`, `tracker`, or a newer source kept as sent.
  final String? source;
  final String? detail;
  const McStageStep({required this.stage, this.at, this.source, this.detail});

  static McStageStep? fromJson(dynamic json) {
    final m = _map(json);
    final stage = _str(m['stage']);
    if (stage == null) return null;
    return McStageStep(stage: stage, at: _at(m['at']), source: _str(m['source']), detail: _str(m['detail']));
  }
}

/// A subject's progress (`Stage`, #505): the server's [current] (max of reported and
/// evidence, held to the station's cap), each half, and the history of steps reached.
class McStage {
  final String? current;
  final String? reported;
  final String? evidence;

  /// #569 - an Azure DevOps item's station: its workflow state as ADO names it (`Parked`).
  /// Null for any other item and from an older server. The authority over what a session
  /// reported or a pull request proves, so it is shown instead of the generic stage.
  final String? station;
  final List<McStageStep> history;
  const McStage({this.current, this.reported, this.evidence, this.station, this.history = const []});

  static McStage fromJson(dynamic json) {
    final m = _map(json);
    return McStage(
      current: _str(m['current']),
      reported: _str(m['reported']),
      evidence: _str(m['evidence']),
      station: _str(m['station']),
      history: _list(m['history'], McStageStep.fromJson),
    );
  }

  /// The words a stage is shown in (#569): the station as ADO names it, else the generic
  /// stage's label, else null (nothing reported or seen yet).
  String? get label => station ?? (current == null ? null : mcStageLabel(current!));

  /// The steps the history records for [stage], in the order sent.
  List<McStageStep> stepsFor(String stage) => [for (final s in history) if (s.stage == stage) s];
}

/// A session's latest report on a subject.
class McReportLine {
  final String? state;
  final String? stage;
  final String? note;
  final String? headline;
  final DateTime? at;
  const McReportLine({this.state, this.stage, this.note, this.headline, this.at});

  static McReportLine? fromJson(dynamic json) {
    if (json is! Map<String, dynamic>) return null;
    final r = McReportLine(
      state: _str(json['state']),
      stage: _str(json['stage']),
      note: _str(json['note']),
      headline: _str(json['headline']),
      at: _at(json['at']),
    );
    return r.state == null && r.stage == null && r.note == null && r.headline == null ? null : r;
  }

  /// The one line the screen shows: the note, else the headline.
  String? get line => note ?? headline;
}

/// What a session waits on (`{on, what}`).
class McWait {
  final String on;
  final String? what;
  const McWait(this.on, [this.what]);

  static McWait? fromJson(dynamic json) {
    final m = _map(json);
    final on = _str(m['on']);
    return on == null ? null : McWait(on, _str(m['what']));
  }
}

/// A session on a subject (`SessionRef` in the contract). [parentId] is the SERVER's tree
/// answer: the screens draw it and never re-derive it.
class McSubjectSession {
  final String id;
  final String? server;
  final String? serverUrl;
  final String? name;
  final String? parentId;
  final String? status;
  final bool closed;
  final DateTime? closedAt;
  final McReportLine? lastReport;
  final McWait? wait;

  const McSubjectSession({
    required this.id,
    this.server,
    this.serverUrl,
    this.name,
    this.parentId,
    this.status,
    this.closed = false,
    this.closedAt,
    this.lastReport,
    this.wait,
  });

  static McSubjectSession? fromJson(dynamic json) {
    final m = _map(json);
    final id = _str(m['id']);
    if (id == null) return null;
    return McSubjectSession(
      id: id,
      server: _str(m['server']),
      serverUrl: _str(m['serverUrl']),
      name: _str(m['name']),
      parentId: _str(m['parentId']),
      status: _str(m['status']),
      closed: _bool(m['closed']),
      closedAt: _at(m['closedAt']),
      lastReport: McReportLine.fromJson(m['lastReport']),
      wait: McWait.fromJson(m['wait']),
    );
  }

  String get label => name ?? id;
}

/// A child session of a run.
class McRunChild {
  final String? server;
  final String? id;
  final String? name;
  final String? status;
  const McRunChild({this.server, this.id, this.name, this.status});

  static McRunChild? fromJson(dynamic json) {
    final m = _map(json);
    final id = _str(m['id']);
    final name = _str(m['name']);
    if (id == null && name == null) return null;
    return McRunChild(server: _str(m['server']), id: id, name: name, status: _str(m['status']));
  }
}

/// A run: one orchestrator session whose children work on several subjects (`Run`).
class McRun {
  final String id;
  final String? server;
  final String? sessionId;
  final String? name;
  final DateTime? startedAt;
  final String? status;
  final List<String> subjects;
  final List<McRunChild> children;

  const McRun({
    required this.id,
    this.server,
    this.sessionId,
    this.name,
    this.startedAt,
    this.status,
    this.subjects = const [],
    this.children = const [],
  });

  static McRun? fromJson(dynamic json) {
    final m = _map(json);
    final id = _str(m['id']);
    if (id == null) return null;
    return McRun(
      id: id,
      server: _str(m['server']),
      sessionId: _str(m['sessionId']),
      name: _str(m['name']),
      startedAt: _at(m['startedAt']),
      status: _str(m['status']),
      subjects: _strings(m['subjects']),
      children: _list(m['children'], McRunChild.fromJson),
    );
  }
}

/// The Project screen's filters. [key] is the `Counts` field the server counts it under.
enum McSubjectFilter {
  active('active', 'Everything active'),
  needsYou('needsYou', 'Needs you'),
  waitsOnOthers('waitsOnOthers', 'Waits on others'),
  doneWeek('doneWeek', 'Done this week');

  const McSubjectFilter(this.key, this.label);
  final String key;
  final String label;

  /// The server's count for this filter in [c].
  int countIn(McCounts c) => switch (this) {
        active => c.active,
        needsYou => c.needsYou,
        waitsOnOthers => c.waitsOnOthers,
        doneWeek => c.doneWeek,
      };
}

/// One work item, gathered across every server (`Subject` in the contract).
class McSubject {
  final String key;
  final String? ref;
  final String? url;
  final String? title;
  final String? project;
  final String? area;
  final McMeta? meta;
  final McStage stage;
  final List<McSubjectSession> sessions;
  final McCard? needsYou;

  /// `you`, `self`, `external`, `done`, or null.
  final String? waitsOn;
  final String? runId;
  final DateTime? updatedAt;

  /// The `Counts` keys the server counts this subject under (`buckets`). NOT in the
  /// contract yet - asked of the subjects lane (#504) so the filters and the counts are
  /// one server rule; read when sent, else null (see [inFilter]).
  final List<String>? buckets;

  /// #523 - the line of work it is on, and why (null from an older server).
  final McLineRef? line;

  const McSubject({
    required this.key,
    this.ref,
    this.url,
    this.title,
    this.project,
    this.area,
    this.meta,
    this.stage = const McStage(),
    this.sessions = const [],
    this.needsYou,
    this.waitsOn,
    this.runId,
    this.updatedAt,
    this.buckets,
    this.line,
  });

  static McSubject? fromJson(dynamic json) {
    final m = _map(json);
    final key = _str(m['key']);
    if (key == null) return null;
    return McSubject(
      key: key,
      ref: _str(m['ref']),
      url: _str(m['url']),
      title: _str(m['title']),
      project: _str(m['project']),
      area: _str(m['area']),
      meta: McMeta.fromJson(m['meta']),
      stage: McStage.fromJson(m['stage']),
      sessions: _firstOf(_list(m['sessions'], McSubjectSession.fromJson), (s) => s.id),
      needsYou: McCard.fromJson(m['needsYou']),
      waitsOn: _str(m['waitsOn']),
      runId: _str(m['runId']),
      updatedAt: _at(m['updatedAt']),
      buckets: m['buckets'] is List ? _strings(m['buckets']) : null,
      line: McLineRef.fromJson(m['line']),
    );
  }

  /// The ref the screen shows: [ref], else the key.
  String get refLabel => ref ?? key;

  /// What the screen calls it: the title, else the ref.
  String get titleLabel => title ?? meta?.title ?? refLabel;

  /// Whether the subject belongs under [f]. The server's [buckets] decide when sent.
  /// Until the contract carries them this is a CLIENT-SIDE reading of the subject's own
  /// fields, so a filter's rows can differ from the server's count beside it: a card or a
  /// `you` wait needs you; an `external` wait waits on others; a `done` wait or a closed
  /// work item is done, and done THIS WEEK when it last changed within 7 days of [now]
  /// (unknown when it changed: not this week); everything not done is active.
  bool inFilter(McSubjectFilter f, {DateTime? now}) {
    final b = buckets;
    if (b != null) return b.contains(f.key);
    final done = waitsOn == 'done' || (meta?.closed ?? false);
    return switch (f) {
      McSubjectFilter.active => !done,
      McSubjectFilter.needsYou => needsYou != null || waitsOn == 'you',
      McSubjectFilter.waitsOnOthers => waitsOn == 'external',
      McSubjectFilter.doneWeek => done && _withinWeek(updatedAt, now ?? DateTime.now()),
    };
  }

  static bool _withinWeek(DateTime? at, DateTime now) =>
      at != null && now.difference(at) <= const Duration(days: 7);

  /// The servers its open sessions run on, in first-seen order.
  List<String> get machines {
    final seen = <String>{};
    return [
      for (final s in sessions)
        if (!s.closed && s.server != null && seen.add(s.server!)) s.server!,
    ];
  }

  /// The sessions a pause is sent to: every one not closed.
  List<McSubjectSession> get liveSessions => [for (final s in sessions) if (!s.closed) s];
}

/// A server the subjects view asked, and whether it answered.
class McServerState {
  final String name;
  final bool ok;
  const McServerState(this.name, this.ok);

  static McServerState? fromJson(dynamic json) {
    final m = _map(json);
    final name = _str(m['name']);
    return name == null ? null : McServerState(name, _bool(m['ok']));
  }
}

/// `GET /api/mc/subjects?project=&area=`.
class McSubjects {
  final List<McSubject> subjects;
  final List<McRun> runs;

  /// #546 - the waits on the person that name no item of their session, each once (empty from an
  /// older server, whose subjects each carry the same card).
  final List<McCoveringWait> waits;
  final List<McServerState> servers;
  final DateTime? generatedAt;

  const McSubjects({
    this.subjects = const [],
    this.runs = const [],
    this.waits = const [],
    this.servers = const [],
    this.generatedAt,
  });

  static McSubjects fromJson(dynamic json) {
    final m = _map(json);
    return McSubjects(
      subjects: _firstOf(_list(m['subjects'], McSubject.fromJson), (s) => s.key),
      runs: _firstOf(_list(m['runs'], McRun.fromJson), (r) => r.id),
      waits: _firstOf(_list(m['waits'], McCoveringWait.fromJson), (w) => w.card.id),
      servers: _list(m['servers'], McServerState.fromJson),
      generatedAt: _at(m['generatedAt']),
    );
  }
}

/// #546 - one wait of a session that names no work item (`GET /api/mc/subjects` `waits`): the
/// card, and the keys of the items it covers. A page shows it ONCE, above its items.
class McCoveringWait {
  final McCard card;
  final List<String> subjects;
  const McCoveringWait({required this.card, this.subjects = const []});

  static McCoveringWait? fromJson(dynamic json) {
    final m = _map(json);
    final card = McCard.fromJson(m['card']);
    return card == null ? null : McCoveringWait(card: card, subjects: _strings(m['subjects']));
  }
}

/// `GET /api/mc/subjects/:key`.
class McSubjectDetail {
  final McSubject? subject;
  final List<McRun> runs;
  final DateTime? generatedAt;
  const McSubjectDetail({this.subject, this.runs = const [], this.generatedAt});

  static McSubjectDetail fromJson(dynamic json) {
    final m = _map(json);
    return McSubjectDetail(
      subject: McSubject.fromJson(m['subject']),
      runs: _firstOf(_list(m['runs'], McRun.fromJson), (r) => r.id),
      generatedAt: _at(m['generatedAt']),
    );
  }
}

/// The answer of `POST /api/sessions/:id/prompt` (the gated prompt, `lib/safe-prompt.js`):
/// typed, or refused with the server's reason code. [error] is a failure that is not a
/// refusal (an unreachable server, a session gone).
class McPromptResult {
  final bool delivered;
  final String? refused;
  final String? error;
  const McPromptResult({this.delivered = false, this.refused, this.error});

  static McPromptResult fromJson(dynamic json) {
    final m = _map(json);
    final refused = m['refused'];
    return McPromptResult(
      delivered: _bool(m['delivered']),
      refused: refused is String ? _str(refused) : null,
      error: _str(m['error']),
    );
  }

  /// What the screen says.
  String get text {
    if (delivered) return 'told';
    final r = refused;
    if (r != null) return 'not told: ${mcRefusalText(r)}';
    return 'not told: ${error ?? 'no answer'}';
  }
}

/// A gated-prompt refusal code (`lib/safe-prompt.js` REASONS) in plain words; a code this
/// app does not know is shown as sent.
String mcRefusalText(String code) => switch (code) {
      'busy' => 'another prompt is being typed into it right now',
      'draft' => 'someone has unsent text in its prompt box',
      'typing' => 'someone typed into it moments ago',
      'not-idle' => 'it is in the middle of a turn',
      'waiting' => 'it is waiting on a question or a permission',
      'not-ready' => 'its agent is still starting',
      'no-agent' => 'it runs no agent',
      'agent-gone' => 'its agent has exited',
      'blocked-prompt' => 'a startup dialog is open in it',
      'menu' => 'a menu is open in it',
      'compacting' => 'it is compacting its context',
      'capped' => 'it is waiting out a usage limit',
      'api-error' => 'it is recovering from an API error',
      'check-in' => 'a check-in was just typed into it',
      'restart-hold' => 'a server restart is being agreed',
      'handoff' => 'it is handing off to a successor',
      'handed-off' => 'it handed off to a successor',
      'stale' => 'it reported again since',
      'worker-unavailable' => 'its server could not type into it',
      _ => code,
    };

// --- Start work (#512): `GET /api/mc/machines`, `POST /api/mc/start` -----------------

/// One machine a session can be started on, as the authority ranks it.
class McMachine {
  final String name;

  /// Null for the authority itself (its own sessions), else the server's url.
  final String? url;

  /// Reachable, signed in, and known not to be held for a restart.
  final bool ok;

  /// Why it cannot take a session (offline, a restart hold, ...), or null.
  final String? why;
  final int sessions;
  final int working;

  /// CPU percent, or null when unknown.
  final int? load;

  const McMachine({required this.name, this.url, this.ok = false, this.why, this.sessions = 0, this.working = 0, this.load});

  static McMachine? fromJson(dynamic json) {
    final m = _map(json);
    final name = _str(m['name']);
    if (name == null) return null;
    final load = m['load'];
    return McMachine(
      name: name,
      url: _str(m['url']),
      ok: _bool(m['ok']),
      why: _str(m['why']),
      sessions: _count(m['sessions']),
      working: _count(m['working']),
      load: load is num && load.isFinite ? load.round() : null,
    );
  }

  /// `3 sessions, 1 working, CPU 40%`, or why it cannot take one.
  String get line {
    final busy = '$sessions session${sessions == 1 ? '' : 's'}, $working working${load == null ? '' : ', CPU $load%'}';
    return ok ? busy : '${why ?? 'not available'} - $busy';
  }
}

/// `GET /api/mc/machines`.
class McMachines {
  final List<McMachine> machines;

  /// The name of the machine the server suggests (least loaded healthy one), or null.
  final String? suggested;
  const McMachines({this.machines = const [], this.suggested});

  static McMachines fromJson(dynamic json) {
    final m = _map(json);
    return McMachines(machines: _list(m['machines'], McMachine.fromJson), suggested: _str(m['suggested']));
  }
}

/// `POST /api/mc/start`'s answer: the session it started and where.
class McStartResult {
  final String sessionId;
  final String? name;
  final String? server;

  /// Null when the session runs on the authority itself.
  final String? serverUrl;

  /// The agent the server resolved, and whether it is ready (#147: absent = ready).
  final String? agent;
  final bool agentReady;

  /// #593 - the mission it was started from, and the session it was opened under (null: a server
  /// too old to place it, which ignores the mission).
  final String? mission;
  final String? parentId;
  final String? parentName;

  /// #650 - the first prompt when it did not fit the launch command: pasted into the new session's
  /// compose bar for the person to send. Null: it rode in the command (or an older server).
  final String? firstPrompt;
  const McStartResult(
      {required this.sessionId,
      this.name,
      this.server,
      this.serverUrl,
      this.agent,
      this.agentReady = true,
      this.mission,
      this.parentId,
      this.parentName,
      this.firstPrompt});

  static McStartResult? fromJson(dynamic json) {
    final m = _map(json);
    final id = _str(m['sessionId']);
    if (id == null) return null;
    return McStartResult(
      sessionId: id,
      name: _str(m['name']),
      server: _str(m['server']),
      serverUrl: _str(m['serverUrl']),
      agent: _str(m['agent']),
      agentReady: m['agentReady'] != false,
      mission: _str(m['mission']),
      parentId: _str(m['parentId']),
      parentName: _str(m['parentName']),
      firstPrompt: m['firstPrompt'] is String && (m['firstPrompt'] as String).trim().isNotEmpty ? m['firstPrompt'] as String : null,
    );
  }
}

// --- Lines of work (#523): `GET /api/mc/lines`, `POST /api/mc/lines/move` ---------------

/// The line a subject is on (`Line.ref`): [source] says why it is there (`override` is
/// the person's own Move to line).
class McLineRef {
  final String id;
  final String name;
  final String? project;
  final String? kind;
  final String? source;
  const McLineRef({required this.id, required this.name, this.project, this.kind, this.source});

  static McLineRef? fromJson(dynamic json) {
    final m = _map(json);
    final id = _str(m['id']);
    if (id == null) return null;
    return McLineRef(
        id: id, name: _str(m['name']) ?? id, project: _str(m['project']), kind: _str(m['kind']), source: _str(m['source']));
  }

  /// The person moved it here themselves.
  bool get moved => source == 'override';
}

/// A line of work with its counts (`Line`): the project is a label on it.
class McLine {
  final String id;
  final String name;
  final String? kind;
  final String? project;
  final String? projectName;
  final McCounts counts;

  /// The subject keys on it, newest first.
  final List<String> subjects;

  /// Where its live sessions run.
  final List<String> machines;
  final DateTime? updatedAt;

  const McLine({
    required this.id,
    required this.name,
    this.kind,
    this.project,
    this.projectName,
    this.counts = const McCounts(),
    this.subjects = const [],
    this.machines = const [],
    this.updatedAt,
  });

  static McLine? fromJson(dynamic json) {
    final m = _map(json);
    final id = _str(m['id']);
    if (id == null) return null;
    return McLine(
      id: id,
      name: _str(m['name']) ?? id,
      kind: _str(m['kind']),
      project: _str(m['project']),
      projectName: _str(m['projectName']),
      counts: McCounts.fromJson(m['counts']),
      subjects: _strings(m['subjects']),
      machines: _strings(m['machines']),
      updatedAt: _at(m['updatedAt']),
    );
  }

  /// The label beside the name: the project's name, else its id.
  String? get projectLabel => projectName ?? project;
}

/// A configured line, listed whether or not it has items (`configured`).
class McConfiguredLine {
  final String id;
  final String name;
  final String? project;
  final String? projectName;
  const McConfiguredLine({required this.id, required this.name, this.project, this.projectName});

  static McConfiguredLine? fromJson(dynamic json) {
    final m = _map(json);
    final id = _str(m['id']);
    if (id == null) return null;
    return McConfiguredLine(
        id: id, name: _str(m['name']) ?? id, project: _str(m['project']), projectName: _str(m['projectName']));
  }
}

/// `GET /api/mc/lines?project=`.
class McLines {
  final List<McLine> lines;
  final List<McConfiguredLine> configured;
  final DateTime? generatedAt;
  const McLines({this.lines = const [], this.configured = const [], this.generatedAt});

  static McLines fromJson(dynamic json) {
    final m = _map(json);
    return McLines(
      lines: _firstOf(_list(m['lines'], McLine.fromJson), (l) => l.id),
      configured: _firstOf(_list(m['configured'], McConfiguredLine.fromJson), (l) => l.id),
      generatedAt: _at(m['generatedAt']),
    );
  }

  /// What a picker offers: every configured line, then the other current lines, one entry
  /// per id (as `(id, name, project label)`).
  List<(String, String, String?)> get choices {
    final seen = <String>{};
    return [
      for (final c in configured)
        if (seen.add(c.id)) (c.id, c.name, c.projectName ?? c.project),
      for (final l in lines)
        if (seen.add(l.id)) (l.id, l.name, l.projectLabel),
    ];
  }
}

/// `POST /api/mc/lines/move`'s answer.
class McMoveResult {
  final String? subject;

  /// The line it is on now.
  final McLineRef? line;
  const McMoveResult({this.subject, this.line});

  static McMoveResult fromJson(dynamic json) {
    final m = _map(json);
    return McMoveResult(subject: _str(m['subject']), line: McLineRef.fromJson(m['line']));
  }
}

// --- Efforts (#561): `GET /api/mc/efforts`, an effort's page ---------------------------------
//
// One effort per lead session tree, and below them the work nobody runs. The server owns every
// rule (state, order, verdicts, the not-running classes: `lib/mc-efforts.js`); a state, a verdict
// kind or a class this app does not know is kept as sent and shown as its own words.

/// What the supervisor (or the session's own check-in) says about a wait: `legit`, `suspect` or
/// `unknown`; [rule] names the supervisor rule (`R1`.. or `check-in`); [text] is its words.
class McVerdict {
  final String kind;
  final String? rule;
  final String? text;
  final DateTime? at;

  /// #588 - the session the verdict is about and the server it lives on (a lead-is-gone verdict names
  /// them; null from an older server and for a verdict that is about a wait, not a session's place).
  final String? sessionId;
  final String? server;

  /// #588 - the remedies the server attaches, in its order. The server decides which apply; the app
  /// only renders them ([runnable]).
  final List<McVerdictAction> actions;
  const McVerdict({required this.kind, this.rule, this.text, this.at, this.sessionId, this.server, this.actions = const []});

  /// Null when it names no kind: a verdict that says nothing is no verdict.
  static McVerdict? fromJson(dynamic json) {
    final m = _map(json);
    final kind = _str(m['kind']);
    return kind == null
        ? null
        : McVerdict(
            kind: kind,
            rule: _str(m['rule']),
            text: _str(m['text']),
            at: _at(m['at']),
            sessionId: _str(m['sessionId']),
            server: _str(m['server']),
            actions: _list(m['actions'], McVerdictAction.fromJson));
  }

  bool get isSuspect => kind == 'suspect';
  bool get isLegit => kind == 'legit';

  /// The remedies this app can run, in the server's order: a verb it does not know is not offered
  /// (a button that cannot do what it says is worse than none).
  List<McVerdictAction> get runnable => [for (final a in actions) if (a.isKnown) a];

  /// The first remedy this app can run: the one the home card shows as its single button.
  McVerdictAction? get topAction => runnable.isEmpty ? null : runnable.first;

  /// The line the card shows: `legit: <text>`, `suspect: <text>`, or `unknown` alone.
  String get line => text == null ? kind : '$kind: $text';
}

/// #588 - one remedy of a verdict: [verb] is what the app runs, [label] the button's words and
/// [consequence] what it does, said before the person taps (`lib/mc-efforts.js` withRemedies).
class McVerdictAction {
  /// `PATCH /api/sessions/:id/parent {parentId: null}` (#558): the session becomes the top of its effort.
  static const String takeOver = 'take-over';

  /// The "Move under..." picker (#558): the session becomes a child of a running one.
  static const String handToLead = 'hand-to-lead';

  final String verb;
  final String label;
  final String? consequence;
  const McVerdictAction({required this.verb, required this.label, this.consequence});

  /// Null when it names no verb: an action that says nothing to run is no action.
  static McVerdictAction? fromJson(dynamic json) {
    final m = _map(json);
    final verb = _str(m['verb']);
    return verb == null ? null : McVerdictAction(verb: verb, label: _str(m['label']) ?? verb, consequence: _str(m['consequence']));
  }

  /// Whether this app has a way to run [verb].
  bool get isKnown => verb == takeOver || verb == handToLead;
}

/// One session of an effort's tree, in the server's order; [depth] is how far under the lead.
class McEffortSession {
  final String id;
  final String? server;
  final String? name;
  final String? status;
  final bool closed;
  final DateTime? closedAt;
  final String? parentId;
  final int depth;
  final McWait? wait;
  final McVerdict? verdict;
  const McEffortSession({
    required this.id,
    this.server,
    this.name,
    this.status,
    this.closed = false,
    this.closedAt,
    this.parentId,
    this.depth = 0,
    this.wait,
    this.verdict,
  });

  static McEffortSession? fromJson(dynamic json) {
    final m = _map(json);
    final id = _str(m['id']);
    if (id == null) return null;
    return McEffortSession(
      id: id,
      server: _str(m['server']),
      name: _str(m['name']),
      status: _str(m['status']),
      closed: _bool(m['closed']),
      closedAt: _at(m['closedAt']),
      parentId: _str(m['parentId']),
      depth: _count(m['depth']),
      wait: McWait.fromJson(m['wait']),
      verdict: McVerdict.fromJson(m['verdict']),
    );
  }

  String get label => name ?? id;
}

/// A work item an effort carries (its [stage], and for an Azure DevOps item its [station]).
class McEffortItem {
  final String key;
  final String? ref;
  final String? title;
  final String? stage;
  final String? station;
  final String? waitsOn;
  const McEffortItem({required this.key, this.ref, this.title, this.stage, this.station, this.waitsOn});

  static McEffortItem? fromJson(dynamic json) {
    final m = _map(json);
    final key = _str(m['key']);
    if (key == null) return null;
    return McEffortItem(
        key: key, ref: _str(m['ref']), title: _str(m['title']), stage: _str(m['stage']), station: _str(m['station']), waitsOn: _str(m['waitsOn']));
  }

  String get refLabel => ref ?? key;

  /// Where it stands, in words: the station as the tracker names it, else the stage, else null.
  String? get stateLabel => station ?? (stage == null ? null : mcStageLabel(stage!));
}

/// One lead session tree: what is running, what it does, whether it needs the person.
class McEffort {
  final String id;
  final String name;
  final String? server;
  final List<String> machines;
  final DateTime? startedAt;
  final DateTime? lastActivity;

  /// `needs-you`, `stuck`, `moving`, `waiting` - or a newer one, kept as sent.
  final String state;
  final String? doing;
  final McVerdict? verdict;
  final List<McEffortSession> sessions;
  final List<McEffortItem> items;

  /// The cards Answer now shows for this tree's sessions: a possible ask or a maybe-answered one
  /// is listed here but does not make the effort `needs-you`.
  final List<McCard> needsYou;

  /// The person's own to-dos (an action wait) this tree holds, as the server sends them on My to-do
  /// (#584: so the effort's page shows what to do). Empty from an older server, which sends only
  /// [todoCount].
  final List<McCard> todo;

  /// How many of the person's own to-dos (an action wait) this tree holds: they are on My to-do, and
  /// they make it `needs-you`.
  final int todoCount;

  /// A lead whose parent nobody listed while a server did not answer: [missing] names those.
  final bool partial;
  final List<String> missing;

  const McEffort({
    required this.id,
    required this.name,
    this.server,
    this.machines = const [],
    this.startedAt,
    this.lastActivity,
    this.state = 'waiting',
    this.doing,
    this.verdict,
    this.sessions = const [],
    this.items = const [],
    this.needsYou = const [],
    this.todo = const [],
    this.todoCount = 0,
    this.partial = false,
    this.missing = const [],
  });

  static McEffort? fromJson(dynamic json) {
    final m = _map(json);
    final id = _str(m['id']);
    if (id == null) return null;
    return McEffort(
      id: id,
      name: _str(m['name']) ?? id,
      server: _str(m['server']),
      machines: _strings(m['machines']),
      startedAt: _at(m['startedAt']),
      lastActivity: _at(m['lastActivity']),
      state: _str(m['state']) ?? 'waiting',
      doing: _str(m['doing']),
      verdict: McVerdict.fromJson(m['verdict']),
      sessions: _firstOf(_list(m['sessions'], McEffortSession.fromJson), (s) => s.id),
      items: _firstOf(_list(m['items'], McEffortItem.fromJson), (i) => i.key),
      needsYou: _firstOf(_list(m['needsYou'], McCard.fromJson), (c) => c.id),
      todo: _firstOf(_list(m['todo'], McCard.fromJson), (c) => c.id),
      todoCount: _count(m['todoCount']),
      partial: _bool(m['partial']),
      missing: _strings(m['missing']),
    );
  }

  bool get isNeedsYou => state == 'needs-you';

  /// The sessions still running (a closed one stays in [sessions] for the week's picture).
  List<McEffortSession> get liveSessions => [for (final s in sessions) if (!s.closed) s];

  /// #588 - the top of the tree as the server listed it (its first session, depth 0): when it is
  /// closed the effort's lead is gone and the live part runs on its own. Null: no session listed.
  McEffortSession? get root {
    for (final s in sessions) {
      if (s.depth == 0) return s;
    }
    return sessions.isEmpty ? null : sessions.first;
  }
}

/// A work item nobody runs; [cls] is the server's reading: `waits-test`, `not-started`,
/// `stranded`, `finished` (or a newer one, kept as sent).
class McIdleItem {
  final String key;
  final String? ref;
  final String? title;
  final String? stage;
  final String? station;
  final String cls;
  final DateTime? updatedAt;
  const McIdleItem({required this.key, this.ref, this.title, this.stage, this.station, this.cls = '', this.updatedAt});

  static McIdleItem? fromJson(dynamic json) {
    final m = _map(json);
    final key = _str(m['key']);
    if (key == null) return null;
    return McIdleItem(
        key: key,
        ref: _str(m['ref']),
        title: _str(m['title']),
        stage: _str(m['stage']),
        station: _str(m['station']),
        cls: _str(m['cls']) ?? '',
        updatedAt: _at(m['updatedAt']));
  }

  String get refLabel => ref ?? key;
  String? get stateLabel => station ?? (stage == null ? null : mcStageLabel(stage!));
}

/// The not-running items of one line; [line] is null for the items on no line.
class McIdleGroup {
  final McLineRef? line;
  final List<McIdleItem> items;
  const McIdleGroup({this.line, this.items = const []});

  static McIdleGroup? fromJson(dynamic json) {
    final m = _map(json);
    final items = _firstOf(_list(m['items'], McIdleItem.fromJson), (i) => i.key);
    return items.isEmpty ? null : McIdleGroup(line: McLineRef.fromJson(m['line']), items: items);
  }
}

/// One machine's chip in the header: [live] sessions out of [slots] (null: not read), [ok] false
/// when it did not answer.
class McMachineSlot {
  final String name;
  final int live;
  final int working;
  final int? slots;
  final bool ok;
  const McMachineSlot({required this.name, this.live = 0, this.working = 0, this.slots, this.ok = true});

  static McMachineSlot? fromJson(dynamic json) {
    final m = _map(json);
    final name = _str(m['name']);
    if (name == null) return null;
    final slots = _int(m['slots']);
    return McMachineSlot(
        name: name,
        live: _count(m['live']),
        working: _count(m['working']),
        slots: slots == null || slots <= 0 ? null : slots,
        ok: m['ok'] != false);
  }

  /// `Home 4/10`, or `Home 4` when its limit was not read.
  String get label => slots == null ? '$name $live' : '$name $live/$slots';
}

/// `GET /api/mc/efforts`.
class McEfforts {
  final List<McEffort> efforts;

  /// False when a server did not answer: the view may be missing an effort.
  final bool complete;
  const McEfforts({this.efforts = const [], this.complete = true});

  static McEfforts fromJson(dynamic json) {
    final m = _map(json);
    return McEfforts(efforts: _firstOf(_list(m['efforts'], McEffort.fromJson), (e) => e.id), complete: m['complete'] != false);
  }

  McEffort? effort(String id) {
    for (final e in efforts) {
      if (e.id == id) return e;
    }
    return null;
  }
}

// --- #589 - the one home (`GET /api/mc/home`) ---------------------------------------------------------
//
// What the person works on, as project > mission > item, with every card that waits on them placed ONCE
// where it belongs. The server owns the placement and the order (`lib/mc-home.js`); this only reads it.
// The one thing done here is the search filter ([McHome.filtered]), a pure cut of the server's answer.

/// One work item of a mission, with the cards and to-dos about it.
class McHomeItem {
  final McEffortItem item;
  final List<McCard> cards;
  final List<McCard> todo;
  const McHomeItem({required this.item, this.cards = const [], this.todo = const []});

  static McHomeItem? fromJson(dynamic json) {
    final item = McEffortItem.fromJson(json);
    if (item == null) return null;
    final m = _map(json);
    return McHomeItem(
        item: item,
        cards: _firstOf(_list(m['cards'], McCard.fromJson), (c) => c.id),
        todo: _firstOf(_list(m['todo'], McCard.fromJson), (c) => c.id));
  }
}

/// One mission (a lead session tree, the same one `GET /api/mc/efforts` serves as an effort), the cards
/// placed on it (about no item it carries) and its items with theirs. [owed]: how many are a real debt.
class McHomeMission {
  final McEffort effort;
  final String project;
  final int owed;
  final List<McCard> cards;
  final List<McCard> todo;
  final List<McHomeItem> items;
  const McHomeMission(
      {required this.effort, this.project = 'other', this.owed = 0, this.cards = const [], this.todo = const [], this.items = const []});

  static McHomeMission? fromJson(dynamic json) {
    final effort = McEffort.fromJson(json);
    if (effort == null) return null;
    final m = _map(json);
    return McHomeMission(
      effort: effort,
      project: _str(m['project']) ?? 'other',
      owed: _count(m['owed']),
      cards: _firstOf(_list(m['cards'], McCard.fromJson), (c) => c.id),
      todo: _firstOf(_list(m['todo'], McCard.fromJson), (c) => c.id),
      items: _firstOf(_list(m['items'], McHomeItem.fromJson), (i) => i.item.key),
    );
  }

  String get id => effort.id;

  /// Every card and to-do on the mission and its items, in screen order.
  List<McCard> get allCards => [...cards, ...todo, for (final i in items) ...i.cards, for (final i in items) ...i.todo];
}

/// One project: its missions, the cards no running mission carries, the work nobody runs.
class McHomeProject {
  final String id;
  final String name;
  final int owed;
  final int running;
  final List<McHomeMission> missions;
  final List<McCard> cards;
  final List<McCard> todo;
  final List<McIdleGroup> notRunning;
  const McHomeProject({
    required this.id,
    required this.name,
    this.owed = 0,
    this.running = 0,
    this.missions = const [],
    this.cards = const [],
    this.todo = const [],
    this.notRunning = const [],
  });

  static McHomeProject? fromJson(dynamic json) {
    final m = _map(json);
    final id = _str(m['id']);
    if (id == null) return null;
    final missions = _firstOf(_list(m['missions'], McHomeMission.fromJson), (x) => x.id);
    return McHomeProject(
      id: id,
      name: _str(m['name']) ?? id,
      owed: _count(m['owed']),
      running: m['running'] == null ? missions.length : _count(m['running']),
      missions: missions,
      cards: _firstOf(_list(m['cards'], McCard.fromJson), (c) => c.id),
      todo: _firstOf(_list(m['todo'], McCard.fromJson), (c) => c.id),
      notRunning: _list(m['notRunning'], McIdleGroup.fromJson),
    );
  }

  int get notRunningCount => notRunning.fold(0, (n, g) => n + g.items.length);
}

// --- #662 - Now: one row per live work item (`now` in `GET /api/mc/home`) --------------------------
//
// The server owns the rows, their order and the pill (`lib/mc-home.js` nowOf / pillOf); this only
// reads them. An unknown pill is kept as sent and shown as its own word.

/// Who holds a Now row: the session working on it, with its status and what it waits on.
class McNowSession {
  final String? id;
  final String? name;
  final String? server;
  final String? status;
  final String? waitOn;
  final bool stuck;
  const McNowSession({this.id, this.name, this.server, this.status, this.waitOn, this.stuck = false});

  static McNowSession? fromJson(dynamic json) {
    final m = _map(json);
    final id = _str(m['id']);
    final name = _str(m['name']);
    if (id == null && name == null) return null;
    return McNowSession(
        id: id, name: name, server: _str(m['server']), status: _str(m['status']), waitOn: _str(m['waitOn']), stuck: _bool(m['stuck']));
  }
}

/// The mission a Now row belongs to.
class McNowMission {
  final String id;
  final String name;
  final String? project;
  const McNowMission({required this.id, required this.name, this.project});

  static McNowMission? fromJson(dynamic json) {
    final m = _map(json);
    final id = _str(m['id']);
    if (id == null) return null;
    return McNowMission(id: id, name: _str(m['name']) ?? id, project: _str(m['project']));
  }
}

/// One Now row: a live work item ([key] set), or a live mission that holds none ([key] null: its
/// title is the mission's name). [pill]: `you`, `stuck`, a stage, `working`, `waiting` or a newer word.
class McNowRow {
  final String? key;
  final String? ref;
  final String? title;
  final String? doing;
  final String? stage;
  final String? station;
  final McNowSession? session;
  final McNowMission? mission;
  final String pill;
  const McNowRow(
      {this.key, this.ref, this.title, this.doing, this.stage, this.station, this.session, this.mission, this.pill = 'waiting'});

  static McNowRow? fromJson(dynamic json) {
    if (json is! Map<String, dynamic>) return null;
    final m = json;
    final key = _str(m['key']);
    final mission = McNowMission.fromJson(m['mission']);
    if (key == null && mission == null) return null;
    return McNowRow(
      key: key,
      ref: _str(m['ref']),
      title: _str(m['title']),
      doing: _str(m['doing']),
      stage: _str(m['stage']),
      station: _str(m['station']),
      session: McNowSession.fromJson(m['session']),
      mission: mission,
      pill: _str(m['pill']) ?? 'waiting',
    );
  }

  /// The row's heading: `ref  title` of its item, else its mission's name.
  String get heading {
    if (key == null) return mission?.name ?? '';
    final parts = [?ref, ?title];
    return parts.isEmpty ? key! : parts.join('  ');
  }

  /// The words the row is found by.
  String get searchText =>
      [mcItemSearchText(ref, title), ?doing, ?mission?.name, ?session?.name, ?session?.server].join('\n');
}

/// Now's counts: cards owed to the person, rows, stuck rows.
class McNowCounts {
  final int owed;
  final int rows;
  final int stuck;
  const McNowCounts({this.owed = 0, this.rows = 0, this.stuck = 0});

  static McNowCounts fromJson(dynamic json) {
    final m = _map(json);
    return McNowCounts(owed: _count(m['owed']), rows: _count(m['rows']), stuck: _count(m['stuck']));
  }
}

/// What Now folds away: work items by class, and the closed sessions of the live missions.
class McNowRest {
  final int finished;
  final int waitsTest;
  final int notStarted;
  final int stranded;
  final int closedSessions;
  const McNowRest({this.finished = 0, this.waitsTest = 0, this.notStarted = 0, this.stranded = 0, this.closedSessions = 0});

  static McNowRest fromJson(dynamic json) {
    final m = _map(json);
    return McNowRest(
      finished: _count(m['finished']),
      waitsTest: _count(m['waitsTest']),
      notStarted: _count(m['notStarted']),
      stranded: _count(m['stranded']),
      closedSessions: _count(m['closedSessions']),
    );
  }

  int get total => finished + waitsTest + notStarted + stranded + closedSessions;
}

/// `now` of `GET /api/mc/home` (#662).
class McHomeNow {
  final List<McNowRow> rows;
  final McNowCounts counts;
  final McNowRest rest;
  const McHomeNow({this.rows = const [], this.counts = const McNowCounts(), this.rest = const McNowRest()});

  /// Null when the server sent none (a server older than #662).
  static McHomeNow? fromJson(dynamic json) {
    if (json is! Map<String, dynamic>) return null;
    return McHomeNow(rows: _list(json['rows'], McNowRow.fromJson), counts: McNowCounts.fromJson(json['counts']), rest: McNowRest.fromJson(json['rest']));
  }
}

/// `GET /api/mc/home`. [order]: the ids of the cards that are a real debt to the person, in screen order.
class McHome {
  final List<McHomeProject> projects;
  final List<String> order;
  final List<McMachineSlot> machines;
  final List<McServerState> servers;
  final bool complete;
  final DateTime? generatedAt;

  /// #662 - the work in progress, one row per live item; null from a server older than #662.
  final McHomeNow? now;
  /// #729 - the supervisor's cards and escalated cases that wait on the person, oldest first. Not in
  /// `/api/mc/home`: the feed adds them from `GET /api/supervisor/state` ([withSupervisor]).
  final List<McCard> supervisor;
  const McHome(
      {this.projects = const [],
      this.order = const [],
      this.machines = const [],
      this.servers = const [],
      this.complete = true,
      this.generatedAt,
      this.now,
      this.supervisor = const []});

  /// This home with the supervisor's cards [cards] in it.
  McHome withSupervisor(List<McCard> cards) => McHome(
      projects: projects,
      order: order,
      machines: machines,
      servers: servers,
      complete: complete,
      generatedAt: generatedAt,
      now: now,
      supervisor: cards);

  static McHome fromJson(dynamic json) {
    final m = _map(json);
    final order = <String>[];
    for (final v in m['order'] is List ? m['order'] as List : const []) {
      if (v is String && v.isNotEmpty && !order.contains(v)) order.add(v);
    }
    return McHome(
      projects: _firstOf(_list(m['projects'], McHomeProject.fromJson), (p) => p.id),
      order: order,
      machines: _firstOf(_list(m['machines'], McMachineSlot.fromJson), (x) => x.name),
      servers: _list(m['servers'], McServerState.fromJson),
      complete: m['complete'] != false,
      generatedAt: _at(m['generatedAt']),
      now: McHomeNow.fromJson(m['now']),
    );
  }

  /// The servers that did not answer.
  List<String> get silent => [for (final s in servers) if (!s.ok) s.name];

  /// #649 - every card the home places (a project's loose ones, a mission's and its items'), and #729 the
  /// supervisor's.
  List<McCard> get allCards => [
        for (final p in projects) ...[
          ...p.cards,
          ...p.todo,
          for (final m in p.missions) ...m.allCards,
        ],
        ...supervisor,
      ];

  Set<String> get cardIds => {for (final c in allCards) c.id};

  /// #763 - the requests that wait for the person's Approve, oldest first.
  List<McCard> get requests => [for (final c in supervisor) if (c.isRequest) c];

  /// Every card of the home, flat and each once, in the order Now shows them: the requests that wait for an
  /// Approve (#763: they expire, and a card between others is missed), the owed ones in the
  /// server's [order], then the supervisor's (#729), then the rest (possible asks, maybe-answered) in the
  /// order the home places them.
  List<McCard> get cardsInOrder {
    final all = allCards;
    final byId = <String, McCard>{};
    for (final c in all) {
      byId.putIfAbsent(c.id, () => c);
    }
    final placed = <String>{};
    return [
      for (final c in [...requests, for (final id in order) ?byId[id], ...supervisor, ...all])
        if (placed.add(c.id)) c,
    ];
  }

  /// The home cut to what [query] names: every word of it must be in the text of a thing or of what
  /// holds it, so a match keeps its project and its mission. A project or a mission that matches is
  /// kept whole; else only its items, cards and not-running work that match. [order] keeps only the
  /// cards still shown. A blank query is the home as sent.
  McHome filtered(String query) {
    final words = query.toLowerCase().split(RegExp(r'\s+')).where((w) => w.isNotEmpty).toList();
    if (words.isEmpty) return this;
    bool hit(String text) {
      final t = text.toLowerCase();
      return words.every(t.contains);
    }

    final out = <McHomeProject>[];
    for (final p in projects) {
      final pText = p.name;
      if (hit(pText)) {
        out.add(p);
        continue;
      }
      final missions = <McHomeMission>[];
      for (final m in p.missions) {
        final e = m.effort;
        final mText = [pText, e.name, ?e.doing, ...e.machines, for (final s in e.sessions) s.label].join('\n');
        if (hit(mText)) {
          missions.add(m);
          continue;
        }
        final items = [
          for (final i in m.items)
            if (hit([mText, mcItemSearchText(i.item.ref, i.item.title), for (final c in [...i.cards, ...i.todo]) mcCardSearchText(c)].join('\n')))
              i,
        ];
        final cards = [for (final c in m.cards) if (hit('$mText\n${mcCardSearchText(c)}')) c];
        final todo = [for (final c in m.todo) if (hit('$mText\n${mcCardSearchText(c)}')) c];
        if (items.isEmpty && cards.isEmpty && todo.isEmpty) continue;
        missions.add(McHomeMission(effort: e, project: m.project, owed: m.owed, cards: cards, todo: todo, items: items));
      }
      final cards = [for (final c in p.cards) if (hit('$pText\n${mcCardSearchText(c)}')) c];
      final todo = [for (final c in p.todo) if (hit('$pText\n${mcCardSearchText(c)}')) c];
      final idle = <McIdleGroup>[];
      for (final g in p.notRunning) {
        final gText = [pText, ?g.line?.name].join('\n');
        final items = [for (final i in g.items) if (hit('$gText\n${mcItemSearchText(i.ref, i.title)}')) i];
        if (items.isNotEmpty) idle.add(McIdleGroup(line: g.line, items: items));
      }
      if (missions.isEmpty && cards.isEmpty && todo.isEmpty && idle.isEmpty) continue;
      out.add(McHomeProject(
          id: p.id, name: p.name, owed: p.owed, running: p.running, missions: missions, cards: cards, todo: todo, notRunning: idle));
    }
    final shown = <String>{
      for (final p in out) ...[
        for (final c in [...p.cards, ...p.todo]) c.id,
        for (final m in p.missions) for (final c in m.allCards) c.id,
      ],
    };
    return McHome(
        projects: out,
        order: [for (final id in order) if (shown.contains(id)) id],
        machines: machines,
        servers: servers,
        complete: complete,
        generatedAt: generatedAt,
        now: now == null
            ? null
            : McHomeNow(rows: [for (final r in now!.rows) if (hit(r.searchText)) r], counts: now!.counts, rest: now!.rest),
        supervisor: [for (final c in supervisor) if (hit(mcCardSearchText(c))) c]);
  }
}

/// The words a card is found by: its item, its session, what it waits for, its questions.
String mcCardSearchText(McCard c) => [
      ?c.ref,
      ?c.title,
      ?c.sessionName,
      ?c.what,
      ?c.askId,
      for (final q in c.questions) ...[?q.header, q.text],
    ].join('\n');

/// The words a work item is found by.
String mcItemSearchText(String? ref, String? title) => [?ref, ?title].join('\n');

// --- #567 - the work board (`GET /api/mc/board`) ----------------------------------------------------
//
// Current work in columns, and the next candidates per source. The server owns every rule (which column
// a work item is in, the wait badge - the supervisor's verdict, never worked out here - the candidates'
// order and what they exclude: `lib/mc-board.js`); a column, badge kind or source state this app does not
// know is kept as sent and shown as its own words.

/// The wait badge of a card: `you`, `suspect`, `unknown`, `legit` or `none`, with the supervisor's words.
class McBadge {
  final String kind;
  final String? text;
  final String? rule;
  const McBadge({this.kind = 'none', this.text, this.rule});

  static McBadge fromJson(dynamic json) {
    final m = _map(json);
    return McBadge(kind: _str(m['kind']) ?? 'none', text: _str(m['text']), rule: _str(m['rule']));
  }

  bool get isNone => kind == 'none';
  bool get isYou => kind == 'you';
  bool get isSuspect => kind == 'suspect';

  /// What the badge says: "Needs you", "Valid wait", "Suspect wait", "Unknown wait" (a newer kind: as sent).
  String get label => switch (kind) {
        'you' => 'Needs you',
        'legit' => 'Valid wait',
        'suspect' => 'Suspect wait',
        'unknown' => 'Unknown wait',
        'none' => '',
        _ => kind,
      };
}

/// One session working on a card's item.
class McBoardSession {
  final String id;
  final String? server;
  final String? name;
  final String? status;
  const McBoardSession({required this.id, this.server, this.name, this.status});

  static McBoardSession? fromJson(dynamic json) {
    final m = _map(json);
    final id = _str(m['id']);
    return id == null ? null : McBoardSession(id: id, server: _str(m['server']), name: _str(m['name']), status: _str(m['status']));
  }
}

/// One card of the board: a work item in a column, or a candidate.
class McBoardCard {
  final String key;
  final String? ref;
  final String? title;
  final String? url;

  /// The tracker it lives in: `ado`, `github` or `other`, and its name (the ADO project or the repo).
  final String? sourceKind;
  final String? sourceName;
  final String? project;

  /// An Azure DevOps state (or, on a candidate, the tracker's own); null for a GitHub item.
  final String? station;
  final String? stage;

  /// When it entered its column (a candidate: when it was filed or queued); null: not known.
  final DateTime? since;
  final bool live;
  final McBadge badge;
  final List<McBoardSession> sessions;
  final McLineRef? line;

  /// Candidates only.
  final String? type;
  final int? priority;
  final int? severity;
  final bool handsOff;

  const McBoardCard({
    required this.key,
    this.ref,
    this.title,
    this.url,
    this.sourceKind,
    this.sourceName,
    this.project,
    this.station,
    this.stage,
    this.since,
    this.live = false,
    this.badge = const McBadge(),
    this.sessions = const [],
    this.line,
    this.type,
    this.priority,
    this.severity,
    this.handsOff = false,
  });

  static McBoardCard? fromJson(dynamic json) {
    final m = _map(json);
    final key = _str(m['key']);
    if (key == null) return null;
    final src = _map(m['source']);
    return McBoardCard(
      key: key,
      ref: _str(m['ref']),
      title: _str(m['title']),
      url: _str(m['url']),
      sourceKind: _str(src['kind']),
      sourceName: _str(src['name']),
      project: _str(m['project']),
      station: _str(m['station']),
      stage: _str(m['stage']),
      since: _at(m['since']),
      live: _bool(m['live']),
      badge: McBadge.fromJson(m['badge']),
      sessions: _firstOf(_list(m['sessions'], McBoardSession.fromJson), (s) => s.id),
      line: McLineRef.fromJson(m['line']),
      type: _str(m['type']),
      priority: _int(m['priority']),
      severity: _int(m['severity']),
      handsOff: _bool(m['handsOff']),
    );
  }

  String get refLabel => ref ?? key;

  /// The state the card shows: the ADO station, else the stage.
  String? get stateLabel => station ?? (stage == null ? null : mcStageLabel(stage!));
}

/// One column of current work.
class McBoardColumn {
  final String id;
  final int count;

  /// How many more the server left out (it lists at most 100 a column).
  final int more;
  final List<McBoardCard> cards;
  const McBoardColumn({required this.id, this.count = 0, this.more = 0, this.cards = const []});

  static McBoardColumn? fromJson(dynamic json) {
    final m = _map(json);
    final id = _str(m['id']);
    if (id == null) return null;
    final cards = _firstOf(_list(m['cards'], McBoardCard.fromJson), (c) => c.key);
    return McBoardColumn(id: id, count: _count(m['count']), more: _count(m['more']), cards: cards);
  }

  /// The column's heading.
  String get title => mcBoardColumnTitle(id);
}

/// The heading of a column the server names (a newer column: its id, as sent).
String mcBoardColumnTitle(String id) => switch (id) {
      'in-progress' => 'In progress',
      'pr-review' => 'PR / in review',
      'committed-merged' => 'Committed / merged',
      'ready-for-test' => 'Ready for test',
      _ => id,
    };

/// One place candidates come from, and how its last read went.
class McCandidateSource {
  final String id;
  final String kind;
  final String name;
  final String? project;

  /// This server's own repo.
  final bool own;

  /// The bug hunter's queue: its dispatcher's own order.
  final bool dispatcher;

  /// `ok`, `stale` (the last read failed: the old list), `loading`, `error`, `not-wired`.
  final String state;
  final String? why;
  final DateTime? fetchedAt;
  final int total;
  final bool more;

  /// How many were left out because they already have a card or a live session.
  final int hidden;
  final List<McBoardCard> cards;
  const McCandidateSource({
    required this.id,
    required this.kind,
    required this.name,
    this.project,
    this.own = false,
    this.dispatcher = false,
    this.state = 'ok',
    this.why,
    this.fetchedAt,
    this.total = 0,
    this.more = false,
    this.hidden = 0,
    this.cards = const [],
  });

  static McCandidateSource? fromJson(dynamic json) {
    final m = _map(json);
    final src = _map(m['source']);
    final id = _str(src['id']);
    if (id == null) return null;
    return McCandidateSource(
      id: id,
      kind: _str(src['kind']) ?? 'other',
      name: _str(src['name']) ?? id,
      project: _str(_map(src['project'])['name']),
      own: _bool(src['own']),
      dispatcher: _bool(src['dispatcher']),
      state: _str(m['state']) ?? 'ok',
      why: _str(m['why']),
      fetchedAt: _at(m['fetchedAt']),
      total: _count(m['total']),
      more: _bool(m['more']),
      hidden: _count(m['hidden']),
      cards: _firstOf(_list(m['cards'], McBoardCard.fromJson), (c) => c.key),
    );
  }

  /// "Bug hunter queue" for the bug hunter, else the repo or ADO project's name.
  String get heading => kind == 'bug-hunter' ? 'Bug hunter queue' : name;
}

/// `GET /api/mc/board`.
class McBoard {
  final List<McBoardColumn> columns;
  final List<McCandidateSource> candidates;

  /// False when a server did not answer: a card that shows no session may have one there.
  final bool complete;
  final DateTime? generatedAt;
  final DateTime? refreshedAt;
  const McBoard({this.columns = const [], this.candidates = const [], this.complete = true, this.generatedAt, this.refreshedAt});

  static McBoard fromJson(dynamic json) {
    final m = _map(json);
    return McBoard(
      columns: _firstOf(_list(m['columns'], McBoardColumn.fromJson), (c) => c.id),
      candidates: _firstOf(_list(m['candidates'], McCandidateSource.fromJson), (c) => c.id),
      complete: m['complete'] != false,
      generatedAt: _at(m['generatedAt']),
      refreshedAt: _at(m['refreshedAt']),
    );
  }

  /// Cards in the current-work columns.
  int get workCount => columns.fold(0, (n, c) => n + c.count);

  /// Candidates shown, over every source.
  int get candidateCount => candidates.fold(0, (n, c) => n + c.cards.length);
}

// ---------------------------------------------------------------------------
// #603 - the sessions home (`GET /api/mc/sessions`, `docs/mission-control.md` "Sessions home (#603)").
// The session list as the home: a row per session the person started, what waits for them above it
// with the chain it came down. The SERVER owns every rule (`lib/mc-sessions-home.js`): which row, which
// card waits, what an item counts as, who asks; this reads its answer and decides nothing. A missing
// field is null/empty/0, never an exception.

/// The session a card's mission is led by.
class McMissionRef {
  final String id;
  final String? name;
  final String? server;
  const McMissionRef({required this.id, this.name, this.server});

  static McMissionRef? fromJson(dynamic json) {
    final m = _map(json);
    final id = _str(m['id']);
    return id == null ? null : McMissionRef(id: id, name: _str(m['name']), server: _str(m['server']));
  }
}

/// One step of a card's chain: a session between the mission's lead (not listed) and the asking one.
/// [depth] is its generation: 1 a child, 2 a grandchild.
class McChainStep {
  final String id;
  final String? name;
  final int depth;
  const McChainStep({required this.id, this.name, this.depth = 1});

  static McChainStep? fromJson(dynamic json) {
    final m = _map(json);
    final id = _str(m['id']);
    return id == null ? null : McChainStep(id: id, name: _str(m['name']), depth: _count(m['depth']));
  }
}

/// A tracker item's parent and how many items the server knows under it ("1 of 7 PBIs under Feature X").
class McItemUnder {
  final String? key;
  final String? ref;
  final String? title;
  final String? type;
  final int count;
  const McItemUnder({this.key, this.ref, this.title, this.type, this.count = 0});

  static McItemUnder? fromJson(dynamic json) {
    final m = _map(json);
    if (m.isEmpty) return null;
    return McItemUnder(key: _str(m['key']), ref: _str(m['ref']), title: _str(m['title']), type: _str(m['type']), count: _count(m['count']));
  }
}

/// A tracker item as the sessions home shows it (a card's item, a row's attached or suggested one).
class McItemFace {
  final String key;
  final String? ref;
  final String? title;
  final String? type;
  final String? url;
  final McItemUnder? under;
  const McItemFace({required this.key, this.ref, this.title, this.type, this.url, this.under});

  /// Null when it has no key: an item that cannot be named cannot be attached.
  static McItemFace? fromJson(dynamic json) {
    final m = _map(json);
    final key = _str(m['key']);
    if (key == null) return null;
    return McItemFace(
        key: key, ref: _str(m['ref']), title: _str(m['title']), type: _str(m['type']), url: _str(m['url']), under: McItemUnder.fromJson(m['under']));
  }

  /// What names it on a line: the ref, else the key.
  String get label => ref ?? key;

  /// Its type and ref: "Feature 100".
  String get name => [?type, label].join(' ');
}

/// One waiting card of the sessions home: the existing Answer-now card ([card], answered by the same
/// paths) with the mission it comes from, the [chain] it came down, the item it is about, and whether
/// the person still [owed] an answer (a card that may already be answered is listed after the real ones).
class McSessionsCard {
  final McCard card;
  final McMissionRef mission;
  final List<McChainStep> chain;
  final bool owed;
  final McItemFace? item;
  const McSessionsCard({required this.card, required this.mission, this.chain = const [], this.owed = true, this.item});

  /// #661 - the same place on screen drawing [next], a held card's successor.
  McSessionsCard withCard(McCard next) =>
      identical(next, card) ? this : McSessionsCard(card: next, mission: mission, chain: chain, owed: owed, item: item);

  /// Null when the card has no id, or no mission it belongs to.
  static McSessionsCard? fromJson(dynamic json) {
    final card = McCard.fromJson(json);
    final m = _map(json);
    final mission = McMissionRef.fromJson(m['mission']);
    if (card == null || mission == null) return null;
    return McSessionsCard(
      card: card,
      mission: mission,
      chain: _list(m['chain'], McChainStep.fromJson),
      owed: m['owed'] != false,
      item: McItemFace.fromJson(m['item']),
    );
  }
}

/// Who in a row waits for the person: [count] owed cards, the oldest from [sessionName] at [depth].
class McWaitsYou {
  final int count;
  final int depth;
  final String? sessionId;
  final String? sessionName;
  final String? what;
  const McWaitsYou({this.count = 0, this.depth = 0, this.sessionId, this.sessionName, this.what});

  static McWaitsYou? fromJson(dynamic json) {
    final m = _map(json);
    if (m.isEmpty) return null;
    return McWaitsYou(count: _count(m['count']), depth: _count(m['depth']), sessionId: _str(m['sessionId']), sessionName: _str(m['sessionName']), what: _str(m['what']));
  }
}

/// How many open work items a row has at one [stage].
class McOpenCount {
  final String stage;
  final int count;
  const McOpenCount({required this.stage, this.count = 0});

  static McOpenCount? fromJson(dynamic json) {
    final m = _map(json);
    final stage = _str(m['stage']);
    return stage == null ? null : McOpenCount(stage: stage, count: _count(m['count']));
  }
}

/// A row's finished work items: counted, never listed.
class McFinishedCount {
  final int total;
  final int merged;
  final int tested;
  final int done;
  const McFinishedCount({this.total = 0, this.merged = 0, this.tested = 0, this.done = 0});

  static McFinishedCount fromJson(dynamic json) {
    final m = _map(json);
    return McFinishedCount(total: _count(m['total']), merged: _count(m['merged']), tested: _count(m['tested']), done: _count(m['done']));
  }
}

/// A live session inside a row (a child, a grandchild...), [depth] its generation under the row's lead.
class McSessionKid {
  final String id;
  final String? name;
  final String? server;
  final String? status;
  final int depth;
  final String? parentId;
  final McWait? wait;
  final McVerdict? verdict;
  const McSessionKid({required this.id, this.name, this.server, this.status, this.depth = 1, this.parentId, this.wait, this.verdict});

  static McSessionKid? fromJson(dynamic json) {
    final m = _map(json);
    final id = _str(m['id']);
    if (id == null) return null;
    return McSessionKid(
      id: id,
      name: _str(m['name']),
      server: _str(m['server']),
      status: _str(m['status']),
      depth: _count(m['depth']),
      parentId: _str(m['parentId']),
      wait: McWait.fromJson(m['wait']),
      verdict: McVerdict.fromJson(m['verdict']),
    );
  }

  /// This session asks the person.
  bool get asksYou => wait?.on == 'you';

  String get label => name ?? id;
}

/// One row of the sessions home: a session the person started (a mission when it opened others, a
/// [single] session when it did not).
class McSessionRow {
  final String id;
  final String? name;
  final String? server;
  final List<String> machines;
  final String? state;
  final bool single;
  final String? status;
  final String? doing;
  final McVerdict? verdict;
  final DateTime? startedAt;
  final DateTime? lastActivity;
  final bool partial;
  final McWaitsYou? waitsYou;
  final McItemFace? item;
  final McItemFace? suggest;
  final List<McOpenCount> open;
  final int openTotal;
  final McFinishedCount finished;
  final List<McSessionKid> kids;
  final int closedCount;
  const McSessionRow({
    required this.id,
    this.name,
    this.server,
    this.machines = const [],
    this.state,
    this.single = true,
    this.status,
    this.doing,
    this.verdict,
    this.startedAt,
    this.lastActivity,
    this.partial = false,
    this.waitsYou,
    this.item,
    this.suggest,
    this.open = const [],
    this.openTotal = 0,
    this.finished = const McFinishedCount(),
    this.kids = const [],
    this.closedCount = 0,
  });

  static McSessionRow? fromJson(dynamic json) {
    final m = _map(json);
    final id = _str(m['id']);
    if (id == null) return null;
    final open = _list(m['open'], McOpenCount.fromJson);
    return McSessionRow(
      id: id,
      name: _str(m['name']),
      server: _str(m['server']),
      machines: _strings(m['machines']),
      state: _str(m['state']),
      single: m['single'] != false,
      status: _str(m['status']),
      doing: _str(m['doing']),
      verdict: McVerdict.fromJson(m['verdict']),
      startedAt: _at(m['startedAt']),
      lastActivity: _at(m['lastActivity']),
      partial: _bool(m['partial']),
      waitsYou: McWaitsYou.fromJson(m['waitsYou']),
      item: McItemFace.fromJson(m['item']),
      suggest: McItemFace.fromJson(m['suggest']),
      open: open,
      openTotal: m['openTotal'] == null ? open.fold<int>(0, (n, o) => n + o.count) : _count(m['openTotal']),
      finished: McFinishedCount.fromJson(m['finished']),
      kids: _list(m['kids'], McSessionKid.fromJson),
      closedCount: _count(m['closedCount']),
    );
  }

  /// What the row is called on screen.
  String get label => name ?? id;
}

/// The whole answer: [waiting] cards (the real debts first), the [rows], and what could not be read.
class McSessionsHome {
  final List<McSessionsCard> waiting;
  final int waitingCount;
  final List<McSessionRow> rows;
  final List<McMachineSlot> machines;
  final List<McServerState> servers;
  final bool complete;
  final DateTime? generatedAt;
  const McSessionsHome({
    this.waiting = const [],
    this.waitingCount = 0,
    this.rows = const [],
    this.machines = const [],
    this.servers = const [],
    this.complete = true,
    this.generatedAt,
  });

  static McSessionsHome fromJson(dynamic json) {
    final m = _map(json);
    final waiting = _list(m['waiting'], McSessionsCard.fromJson);
    return McSessionsHome(
      waiting: waiting,
      waitingCount: m['waitingCount'] == null ? waiting.where((w) => w.owed).length : _count(m['waitingCount']),
      rows: _list(m['rows'], McSessionRow.fromJson),
      machines: _list(m['machines'], McMachineSlot.fromJson),
      servers: _list(m['servers'], McServerState.fromJson),
      complete: m['complete'] != false,
      generatedAt: _at(m['generatedAt']),
    );
  }

  /// The servers that did not answer: a card or row they own may be missing.
  List<String> get silent => [for (final s in servers) if (!s.ok) s.name];

  /// #649 - the id of every waiting card.
  Set<String> get cardIds => {for (final w in waiting) w.card.id};

  /// #649 - this answer with [held]'s cards: the cards stay as shown, the sessions are this answer's.
  McSessionsHome withCardsOf(McSessionsHome held) => McSessionsHome(
      waiting: held.waiting,
      waitingCount: held.waitingCount,
      rows: rows,
      machines: machines,
      servers: servers,
      complete: complete,
      generatedAt: generatedAt);

  /// The row led by session [id], or null.
  McSessionRow? rowById(String id) {
    for (final r in rows) {
      if (r.id == id) return r;
    }
    return null;
  }
}
