import 'package:ai_terminal/api/models.dart';
import 'package:flutter_test/flutter_test.dart';

const _server =
    ServerConfig(name: 'Home', baseUrl: 'http://x:7785', bearerToken: 'tok');

void main() {
  group('Session.fromJson', () {
    test('parses a full record', () {
      final s = Session.fromJson(_server, {
        'id': 'abc12345-6789',
        'name': 'my-project',
        'cwd': '/home/x/proj',
        'status': 'working',
        'claudeSessionId': 'claude-1',
        'lastActivity': 1720000000000,
        'notifyLevel': 'all',
      });
      expect(s.id, 'abc12345-6789');
      expect(s.name, 'my-project');
      expect(s.status, 'working');
      expect(s.claudeSessionId, 'claude-1');
      expect(s.lastActivity, 1720000000000);
      expect(s.notifyLevel, 'all');
      expect(s.server, _server);
      expect(s.shortId, 'abc12345');
    });

    test('parses autoCommand (server sends it per session)', () {
      final s = Session.fromJson(_server, {
        'id': 'x',
        'autoCommand': 'claude --dangerously-skip-permissions',
      });
      expect(s.autoCommand, 'claude --dangerously-skip-permissions');
    });

    test('applies defaults for missing fields', () {
      final s = Session.fromJson(_server, {'id': 'x'});
      expect(s.name, '');
      expect(s.status, 'idle');
      expect(s.claudeSessionId, isNull);
      expect(s.lastActivity, isNull);
      expect(s.notifyLevel, 'important');
      expect(s.autoCommand, '');
      // An older server sends no such field — nothing running, no badge.
      expect(s.backgroundTasks, isEmpty);
    });

    test('parses backgroundTasks, preferring the human description', () {
      final s = Session.fromJson(_server, {
        'id': 'x',
        'backgroundTasks': [
          {'id': 'bzsosbai7', 'description': 'Launch host unit-test gate', 'startedAt': 1},
          // A tail that lost the launching tool_use leaves description empty —
          // fall back to the id rather than rendering a blank chip.
          {'id': 'bht81bbyu', 'description': '', 'startedAt': 2},
        ],
      });
      expect(s.backgroundTasks, ['Launch host unit-test gate', 'bht81bbyu']);
    });

    test('a malformed backgroundTasks field degrades to empty, never throws', () {
      expect(Session.fromJson(_server, {'id': 'x', 'backgroundTasks': 'nope'}).backgroundTasks,
          isEmpty);
      expect(Session.fromJson(_server, {'id': 'x', 'backgroundTasks': [{}, 7]}).backgroundTasks,
          isEmpty);
    });

    test('coerces a numeric-string lastActivity', () {
      final s = Session.fromJson(_server, {'id': 'x', 'lastActivity': '42'});
      expect(s.lastActivity, 42);
    });

    test('parses the agent id when the server reports one', () {
      final s = Session.fromJson(_server, {'id': 'x', 'agent': 'codex'});
      expect(s.agent, 'codex');
    });

    test('agent is null for a plain shell, NOT defaulted to "claude"', () {
      final s = Session.fromJson(_server, {'id': 'x'});
      expect(s.agent, isNull);
    });

    test('parses favorite + favoriteRank (#60)', () {
      final s = Session.fromJson(_server, {
        'id': 'x',
        'favorite': true,
        'favoriteRank': 4,
      });
      expect(s.favorite, isTrue);
      expect(s.favoriteRank, 4);
    });

    test('defaults to not-favorited, null rank when absent', () {
      final s = Session.fromJson(_server, {'id': 'x'});
      expect(s.favorite, isFalse);
      expect(s.favoriteRank, isNull);
    });

    test('favorite false is never coerced true by a stray favoriteRank', () {
      final s = Session.fromJson(_server, {'id': 'x', 'favoriteRank': 2});
      expect(s.favorite, isFalse);
    });

    test('parses compacting + compactingSince (#65)', () {
      final s = Session.fromJson(_server, {
        'id': 'x',
        'compacting': true,
        'compactingSince': 1720000000000,
      });
      expect(s.compacting, isTrue);
      expect(s.compactingSince, 1720000000000);
    });

    test('defaults to not-compacting, null since when absent', () {
      final s = Session.fromJson(_server, {'id': 'x'});
      expect(s.compacting, isFalse);
      expect(s.compactingSince, isNull);
    });
  });

  group('Session.pinnedOrder (#60)', () {
    Session mk(String id, {bool favorite = false, int? rank}) => Session(
          id: id,
          name: id,
          cwd: '/x',
          status: 'idle',
          claudeSessionId: null,
          lastActivity: 1,
          notifyLevel: 'important',
          server: _server,
          favorite: favorite,
          favoriteRank: rank,
        );

    test('pinnedOrder keeps only favorited sessions, sorted by rank', () {
      final sessions = [
        mk('a', favorite: true, rank: 2),
        mk('b'),
        mk('c', favorite: true, rank: 0),
      ];
      expect(Session.pinnedOrder(sessions).map((s) => s.id), ['c', 'a']);
    });

    test('pinnedOrder ties (equal/absent rank) break on id', () {
      final sessions = [
        mk('b', favorite: true),
        mk('a', favorite: true),
      ];
      expect(Session.pinnedOrder(sessions).map((s) => s.id), ['a', 'b']);
    });
  });

  group('AttentionInfo.fromJson', () {
    test('surfaces an uncleared event', () {
      final a = AttentionInfo.fromJson({
        'id': 's1',
        'serverName': 'Home',
        'kind': 'approval',
        'reason': 'Running: npm install',
        'name': 'proj',
        'at': 1720000000000,
        'cleared': false,
        'lastMessage': 'hi',
      });
      expect(a.kind, 'approval');
      expect(a.cleared, false);
      expect(a.hasAttention, isTrue);
      expect(a.serverName, 'Home');
    });

    test('empty state → all null event fields, no attention', () {
      final a = AttentionInfo.fromJson({
        'id': 's1',
        'serverName': 'Home',
        'kind': null,
        'reason': null,
        'name': null,
        'at': null,
        'cleared': null,
        'lastMessage': '',
      });
      expect(a.kind, isNull);
      expect(a.cleared, isNull);
      expect(a.hasAttention, isFalse);
    });

    test('cleared event does not count as active attention', () {
      final a = AttentionInfo.fromJson({
        'serverName': 'Home',
        'kind': 'apierror',
        'cleared': true,
      });
      expect(a.hasAttention, isFalse);
    });
  });

  group('NotifyEvent.fromJson', () {
    test('unwraps the {notification: {...}} envelope', () {
      final e = NotifyEvent.fromJson({
        'notification': {
          'type': 'approval_needed',
          'message': 'proj: run cmd',
          'sessionId': 's9',
          'status': 'waiting',
        }
      });
      expect(e.type, 'approval_needed');
      expect(e.sessionId, 's9');
      expect(e.status, 'waiting');
      expect(e.apiError, isFalse);
    });

    test('reads the apiError flag from an api_error frame', () {
      final e = NotifyEvent.fromJson({
        'notification': {
          'type': 'api_error',
          'sessionId': 's9',
          'status': 'api_error',
          'apiError': true,
        }
      });
      expect(e.apiError, isTrue);
    });

    test('accepts a bare notification object', () {
      final e = NotifyEvent.fromJson({'type': 'idle', 'sessionId': 's'});
      expect(e.type, 'idle');
      expect(e.message, '');
    });

    test('parses the extended api-error fields on an api_error frame', () {
      final e = NotifyEvent.fromJson({
        'notification': {
          'type': 'api_error',
          'sessionId': 's9',
          'apiError': true,
          'apiErrorText': 'overloaded_error',
          'transient': true,
          'autoContinue': 0,
          'action': 'retry',
          'replayText': '\r',
        }
      });
      expect(e.apiError, isTrue);
      expect(e.apiErrorText, 'overloaded_error');
      expect(e.transient, isTrue);
      expect(e.autoContinue, 0);
      expect(e.action, 'retry');
      expect(e.replayText, '\r');
      expect(e.cleared, isFalse);
      expect(e.hasApiErrorSignal, isTrue);
    });

    test('coerces a numeric-string autoContinue', () {
      final e = NotifyEvent.fromJson({
        'notification': {'sessionId': 's', 'apiError': true, 'autoContinue': '3'}
      });
      expect(e.autoContinue, 3);
    });

    test('a recovery frame carries the api-error signal with apiError false',
        () {
      // The server signals recovery with type:'status', apiError:false — it must
      // still be recognisable as an api-error frame so the UI can clear.
      final e = NotifyEvent.fromJson({
        'notification': {
          'type': 'status',
          'sessionId': 's9',
          'apiError': false,
          'apiErrorText': '',
        }
      });
      expect(e.apiError, isFalse);
      expect(e.hasApiErrorSignal, isTrue);
    });

    test('an ordinary status frame carries NO api-error signal', () {
      final e = NotifyEvent.fromJson({
        'notification': {
          'type': 'status',
          'sessionId': 's9',
          'status': 'working',
        }
      });
      expect(e.apiError, isFalse);
      expect(e.hasApiErrorSignal, isFalse);
      expect(e.apiErrorText, isNull);
      expect(e.autoContinue, 0);
    });

    test('parses a compacting frame, whose session id key is "id" not '
        '"sessionId" (#65)', () {
      final e = NotifyEvent.fromJson({
        'notification': {
          'type': 'compacting',
          'id': 's9',
          'compacting': true,
          'since': 1720000000000,
        }
      });
      expect(e.type, 'compacting');
      expect(e.sessionId, 's9');
      expect(e.compacting, isTrue);
      expect(e.compactingSince, 1720000000000);
      expect(e.hasCompactingSignal, isTrue);
      // Independent of the api-error signal.
      expect(e.hasApiErrorSignal, isFalse);
    });

    test('a compacting-cleared frame reports compacting false, still signalled',
        () {
      final e = NotifyEvent.fromJson({
        'notification': {
          'type': 'compacting',
          'id': 's9',
          'compacting': false,
          'since': null,
        }
      });
      expect(e.compacting, isFalse);
      expect(e.compactingSince, isNull);
      expect(e.hasCompactingSignal, isTrue);
    });

    test('an ordinary status frame carries NO compacting signal', () {
      final e = NotifyEvent.fromJson({
        'notification': {
          'type': 'status',
          'sessionId': 's9',
          'status': 'working',
        }
      });
      expect(e.compacting, isFalse);
      expect(e.hasCompactingSignal, isFalse);
      expect(e.compactingSince, isNull);
    });

    // #179 — the server's report that a client submit produced no agent
    // activity within the timeout (`lib/submit-confirm.js`). Also keyed on
    // `id`, mirroring the compacting frame above.
    test('parses a submitUnconfirmed frame, keyed on "id" not "sessionId"',
        () {
      final e = NotifyEvent.fromJson({
        'notification': {
          'type': 'submitUnconfirmed',
          'id': 's9',
          'at': 1720000000000,
        }
      });
      expect(e.type, 'submitUnconfirmed');
      expect(e.sessionId, 's9');
      expect(e.submitUnconfirmed, isTrue);
      expect(e.submitUnconfirmedAt, 1720000000000);
      // Independent of the other two signals.
      expect(e.hasApiErrorSignal, isFalse);
      expect(e.hasCompactingSignal, isFalse);
    });

    test('an ordinary status frame carries NO submitUnconfirmed signal', () {
      final e = NotifyEvent.fromJson({
        'notification': {
          'type': 'status',
          'sessionId': 's9',
          'status': 'working',
        }
      });
      expect(e.submitUnconfirmed, isFalse);
      expect(e.submitUnconfirmedAt, isNull);
    });
  });

  group('ApiErrorInfo', () {
    test('defaults', () {
      const info = ApiErrorInfo(active: true);
      expect(info.active, isTrue);
      expect(info.text, isNull);
      expect(info.transient, isFalse);
      expect(info.autoContinue, 0);
      expect(info.action, isNull);
    });
  });

  group('CompactingInfo (#65)', () {
    test('defaults', () {
      const info = CompactingInfo(active: true);
      expect(info.active, isTrue);
      expect(info.since, isNull);
    });
  });

  group('ServerRuntimeConfig.fromJson', () {
    test('parses the four fields, ignoring the rest', () {
      final c = ServerRuntimeConfig.fromJson({
        'defaultCwd': r'C:\dev',
        'defaultCommand': 'claude',
        'scanFolders': [r'C:\dev', r'C:\work'],
        'serverName': 'Home',
        // Ignored keys:
        'password': '***',
        'port': 7785,
        'cluster': [],
      });
      expect(c.defaultCwd, r'C:\dev');
      expect(c.defaultCommand, 'claude');
      expect(c.scanFolders, [r'C:\dev', r'C:\work']);
      expect(c.serverName, 'Home');
    });

    test('applies defaults for missing / wrongly-typed fields', () {
      final c = ServerRuntimeConfig.fromJson({'scanFolders': 'not-a-list'});
      expect(c.defaultCwd, '');
      expect(c.defaultCommand, '');
      expect(c.scanFolders, isEmpty);
      expect(c.serverName, '');
    });
  });

  group('ServerInfo.fromJson', () {
    test('parses capabilities list', () {
      final v = ServerInfo.fromJson({
        'version': '1.19.0',
        'serverName': 'Shadow',
        'capabilities': ['attention', 'clear', 'fcm'],
      });
      expect(v.version, '1.19.0');
      expect(v.serverName, 'Shadow');
      expect(v.has('fcm'), isTrue);
      expect(v.has('nope'), isFalse);
    });

    test('missing capabilities → empty list', () {
      final v = ServerInfo.fromJson({'version': '1', 'serverName': 'x'});
      expect(v.capabilities, isEmpty);
    });

    // #152/#165 — the free machine reading rides this SAME `/api/version`
    // answer (server-side: `resources: _resourceSampler.read()`), so it must
    // be parsed here, using the existing MachineResources shape rather than a
    // second one.
    test('parses the free machine reading (#152/#165)', () {
      final v = ServerInfo.fromJson({
        'version': '1',
        'serverName': 'x',
        'resources': {
          'cpuPct': 33,
          'windowMs': 5000,
          'memory': {
            'usedBytes': 30064771072,
            'totalBytes': 68501942272,
            'availBytes': 38437171200,
            'usedPct': 44,
          },
          'ts': 1,
        },
      });
      expect(v.resources!.cpuPct, 33);
      expect(v.resources!.memAvailBytes, 38437171200);
      expect(v.resources!.memUsedPct, 44);
    });

    test('a server too old for the field, or a malformed one, reads null — '
        'never a fabricated zero', () {
      expect(ServerInfo.fromJson({'version': '1', 'serverName': 'x'}).resources,
          isNull);
      expect(
          ServerInfo.fromJson({
            'version': '1',
            'serverName': 'x',
            'resources': 'not-an-object',
          }).resources,
          isNull);
    });
  });

  group('ScrollbackChunk.fromJson', () {
    test('parses numeric fields, incl. numeric strings', () {
      final c = ScrollbackChunk.fromJson({
        'data': 'hello',
        'total': 100,
        'offset': '10',
        'limit': 5,
      });
      expect(c.data, 'hello');
      expect(c.total, 100);
      expect(c.offset, 10);
      expect(c.limit, 5);
    });
  });

  group('SessionMetrics', () {
    test('parsed from a session record with metrics', () {
      final s = Session.fromJson(_server, {
        'id': 'x',
        'name': 'n',
        'cwd': '/p',
        'status': 'working',
        'metrics': {'ctx': 42.6, 'fiveH': 18, 'sevenD': 63, 'model': 'Opus'},
      });
      expect(s.metrics, isNotNull);
      expect(s.metrics!.ctx, 43); // rounded
      expect(s.metrics!.fiveH, 18);
      expect(s.metrics!.sevenD, 63);
      expect(s.metrics!.model, 'Opus');
      expect(s.metrics!.hasAny, isTrue);
    });

    test('null when metrics absent', () {
      final s = Session.fromJson(_server, {'id': 'x', 'name': 'n', 'cwd': '/p'});
      expect(s.metrics, isNull);
    });

    // Was: 'null when no numeric metric present', asserting a model-only report
    // parsed to null. That rule predated the meta bar rendering the model, and
    // its rationale ("model is not renderable") is what this change makes false:
    // a status line pushed before the session's first API call carries the
    // STABLE fields only, so the old gate blanked the model chip on exactly the
    // fresh sessions where the model is least obvious.
    test('a model-only report is renderable — it is not a number, but it is shown', () {
      final m = SessionMetrics.fromJson({'model': 'Opus'});
      expect(m, isNotNull);
      expect(m!.model, 'Opus');
      expect(m.ctx, isNull);
    });

    // Still true, and the reason the gate is not simply "any field at all":
    // ctxWindow says how big the window is, not how much of it is used, and
    // nothing renders it on its own.
    test('null when only ctxWindow is present', () {
      expect(SessionMetrics.fromJson({'ctxWindow': 200000}), isNull);
    });

    test('clamps out-of-range percentages', () {
      final m = SessionMetrics.fromJson({'ctx': 150, 'fiveH': -5, 'sevenD': 0});
      expect(m, isNotNull);
      expect(m!.ctx, 100);
      expect(m.fiveH, 0);
      expect(m.sevenD, 0);
    });

    // #71 — the context window is SERVED, never assumed here.
    test('ctxWindow is read from the server', () {
      final m = SessionMetrics.fromJson({'ctx': 45, 'ctxWindow': 1000000});
      expect(m!.ctxWindow, 1000000);
    });

    test('ctxWindow is a token count, NOT a percentage — never clamped to 100', () {
      // The percentage parser would have turned 1000000 into 100, silently
      // recreating the very bug this field exists to kill.
      final m = SessionMetrics.fromJson({'ctx': 45, 'ctxWindow': 1000000});
      expect(m!.ctxWindow, isNot(100));
    });

    test('absent/invalid ctxWindow is null — no denominator, no guess', () {
      expect(SessionMetrics.fromJson({'ctx': 45})!.ctxWindow, isNull);
      expect(SessionMetrics.fromJson({'ctx': 45, 'ctxWindow': 0})!.ctxWindow, isNull);
      expect(SessionMetrics.fromJson({'ctx': 45, 'ctxWindow': -1})!.ctxWindow, isNull);
    });

    test('ctxWindow alone is not a renderable reading', () {
      // It says how big the window is, not how much of it is used.
      expect(SessionMetrics.fromJson({'ctxWindow': 1000000}), isNull);
    });

    // The estimate's arithmetic, pinned against the exact numbers from #71.
    // The old client divided by a hardcoded 200000; these show why that had to go.
    test('a 1M-context session at 450k tokens estimates 45%, not 100%', () {
      int estimate(int tokens, int window) =>
          ((tokens / window) * 100).round().clamp(0, 100);
      expect(estimate(450000, 1000000), 45);
      expect(estimate(450000, 200000), 100); // the old hardcoded denominator
      expect(estimate(100000, 200000), 50);  // a 200k session is unaffected
    });
  });

  group('ToolUse.fromJson', () {
    test('parses id, structured input, and result; back-compat defaults', () {
      final t = ToolUse.fromJson({
        'name': 'Bash',
        'inputPreview': '{"command":"npm test"}',
        'id': 'tu_1',
        'input': {'command': 'npm test'},
        'result': 'PASS',
      });
      expect(t.name, 'Bash');
      expect(t.id, 'tu_1');
      expect(t.input['command'], 'npm test');
      expect(t.result, 'PASS');

      // Old-server payload (no id/input/result) → safe defaults.
      final old = ToolUse.fromJson({'name': 'Read', 'inputPreview': '{"file":"a"}'});
      expect(old.id, '');
      expect(old.input, isEmpty);
      expect(old.result, isNull);
    });
  });

  group('TranscriptTurn.ctxTokens', () {
    test('parsed when present and positive', () {
      final t = TranscriptTurn.fromJson(
          {'role': 'assistant', 'text': 'hi', 'ctxTokens': 42000});
      expect(t.ctxTokens, 42000);
    });

    test('null when absent or non-positive', () {
      expect(TranscriptTurn.fromJson({'role': 'assistant', 'text': 'hi'}).ctxTokens,
          isNull);
      expect(
          TranscriptTurn.fromJson({'role': 'user', 'text': 'x', 'ctxTokens': 0})
              .ctxTokens,
          isNull);
    });
  });

  group('TranscriptTurn.userKind (#163)', () {
    test('the server\'s verdict is carried across the wire verbatim', () {
      // Not re-derived, not normalised: the mapping onto a render treatment
      // belongs to conversation_view.dart, so an unrecognised future kind can
      // still reach it and fall back cleanly.
      expect(
          TranscriptTurn.fromJson(
              {'role': 'user', 'text': '# Example skill', 'userKind': 'meta'}).userKind,
          'meta');
      expect(
          TranscriptTurn.fromJson(
              {'role': 'user', 'text': 'fix it', 'userKind': 'human'}).userKind,
          'human');
    });

    test('absent stays null — an older server sent no verdict at all', () {
      // The whole backward-compatibility story, same rule as typedText: null
      // means "nobody said", never "not a human".
      expect(TranscriptTurn.fromJson({'role': 'user', 'text': 'fix it'}).userKind,
          isNull);
    });
  });

  group('AgentInfo.composerMarker (#210)', () {
    // Built from code points, never typed - a literal U+00A0 is invisible in a diff
    // and normalises to an ordinary space, which would make the negative case below
    // pass for the wrong reason.
    final caret = String.fromCharCode(0x276F);
    final nbsp = String.fromCharCode(0x00A0);

    test('the marker survives the wire and compiles to the measured pair', () {
      final a = AgentInfo.fromJson({
        'id': 'claude',
        'label': 'Claude Code',
        'color': '#d97757',
        'composerMarker': '$caret$nbsp',
      });
      expect(a.composerPattern, isNotNull);
      expect(a.composerPattern!.hasMatch('| $caret$nbsp   |'), isTrue);
      // THE LOAD-BEARING NEGATIVE, mirroring tests/agents-api.spec.js's. An ordinary
      // space is Claude's TRUST DIALOG, where hiding the strip loses the one screen it
      // exists for.
      expect(a.composerPattern!.hasMatch('$caret regular space'), isFalse);
    });

    test('a provider declaring none FAILS OPEN, and never matches the word "null"', () {
      // JSON null must land as '', not as the STRING "null" - which would compile to a
      // regex matching that literal word and fire on ordinary agent output.
      final a = AgentInfo.fromJson({'id': 'codex', 'composerMarker': null});
      expect(a.composerMarker, '');
      expect(a.composerPattern, isNull);
    });

    test('an absent field is the same fail-open answer', () {
      expect(AgentInfo.fromJson({'id': 'x'}).composerPattern, isNull);
    });

    test('a marker this Dart cannot compile fails OPEN rather than throwing', () {
      // Server and client are different regex dialects on different release cycles.
      // An uncaught throw here would land inside Terminal.write's listener, which is
      // #81's recorded route from a small bug to a blank terminal in release.
      final a = AgentInfo.fromJson({'id': 'x', 'composerMarker': '('});
      expect(a.composerPattern, isNull);
    });

    test('compiles once per source, however often it is asked', () {
      final a = AgentInfo.fromJson({'id': 'claude', 'composerMarker': '$caret$nbsp'});
      final b = AgentInfo.fromJson({'id': 'other', 'composerMarker': '$caret$nbsp'});
      expect(identical(a.composerPattern, b.composerPattern), isTrue);
    });
  });

  group('AgentInfo.fromJson', () {
    test('parses id, label and color', () {
      final a = AgentInfo.fromJson({
        'id': 'codex',
        'label': 'Codex',
        'color': '#10a37f',
      });
      expect(a.id, 'codex');
      expect(a.label, 'Codex');
      expect(a.color, '#10a37f');
    });

    test('applies defaults for missing fields', () {
      final a = AgentInfo.fromJson({});
      expect(a.id, '');
      expect(a.label, '');
      expect(a.color, '');
    });
  });

  group('ServerConfig', () {
    test('copyWith replaces only the given field', () {
      final c = _server.copyWith(name: 'Renamed');
      expect(c.name, 'Renamed');
      expect(c.baseUrl, _server.baseUrl);
      expect(c.bearerToken, _server.bearerToken);
    });

    test('value equality', () {
      expect(
        _server,
        const ServerConfig(
            name: 'Home', baseUrl: 'http://x:7785', bearerToken: 'tok'),
      );
    });
  });

  // #124 — withFavoriteRank is deliberately NOT a general copyWith, but it still
  // hand-lists every field, so this pins that a reorder cannot silently drop one.
  // Every field is given a distinctive value.
  //
  // "Distinctive" is the whole method, and #147 x #137 is why it is worth spelling
  // out: `agentReady` defaults to TRUE and `usageLimit` to null, so a dropped line
  // does not throw, does not warn, and hands back a plausible object. A test that
  // left them at their defaults would pass against the drop. `agentReady: false`
  // here is therefore load-bearing — it is the value that cannot be reached by
  // accident, and the one whose loss opens the client's #147 submit gate on a
  // session whose agent is still booting.
  group('Session.withFavoriteRank', () {
    test('changes the rank and preserves every other field', () {
      const server = ServerConfig(
          name: 'Office', baseUrl: 'http://o:7681', bearerToken: 'tok');
      final original = Session(
        id: 'sess-1',
        name: 'my-project',
        cwd: r'C:\dev\p',
        status: 'working',
        claudeSessionId: 'claude-abc',
        lastActivity: 1234567,
        notifyLevel: 'all',
        server: server,
        autoCommand: 'claude --resume abc',
        agent: 'claude',
        agentSessionId: 'conv-9',
        favorite: true,
        favoriteRank: 111,
        compacting: true,
        compactingSince: 42,
        apiError: true,
        apiErrorText: 'API Error: 529',
        backgroundTasks: const ['t1', 't2'],
        waitingFor: 'question',
        agentReady: false,
        usageLimit: const UsageLimit(
          waiting: true,
          armed: true,
          enabled: false,
          resetAt: 1700000000000,
          resumeAt: 1700000060000,
        ),
        brief: const SessionBrief(headline: 'h'),
        reason: const SessionReason(kind: 'you', text: 'x'),
        backgroundSince: 77,
        backgroundStale: true,
        handoff: const SessionHandoff(suggest: true, ctxTokens: 612000),
        checkIn: const SessionCheckIn(sentAt: 1700000000000, idleMin: 95, state: 'done'),
        parentId: 'parent-7',
        replaces: const ['old-1'],
        role: 'supervisor',
      );

      final moved = original.withFavoriteRank(999);
      expect(moved.role, 'supervisor', reason: '#475: a dropped role puts the dispatcher back in the session list');

      expect(moved.favoriteRank, 999);
      expect(moved.id, original.id);
      expect(moved.name, original.name);
      expect(moved.cwd, original.cwd);
      expect(moved.status, original.status);
      expect(moved.claudeSessionId, original.claudeSessionId);
      expect(moved.lastActivity, original.lastActivity);
      expect(moved.notifyLevel, original.notifyLevel);
      expect(moved.server, original.server);
      expect(moved.autoCommand, original.autoCommand);
      expect(moved.metrics, original.metrics);
      expect(moved.agent, original.agent);
      expect(moved.agentSessionId, original.agentSessionId);
      expect(moved.favorite, original.favorite);
      expect(moved.compacting, original.compacting);
      expect(moved.compactingSince, original.compactingSince);
      expect(moved.apiError, original.apiError);
      expect(moved.apiErrorText, original.apiErrorText);
      expect(moved.backgroundTasks, original.backgroundTasks);
      expect(moved.waitingFor, original.waitingFor);
      expect(moved.agentReady, isFalse, reason: 'a dropped agentReady silently reverts to the true default and opens the #147 submit gate');
      expect(moved.usageLimit, same(original.usageLimit));
      expect(moved.brief, same(original.brief), reason: 'a dropped brief blanks the card on the sessions dashboard until the next poll');
      expect(moved.reason, same(original.reason), reason: 'a dropped reason flips the row back to a bare status word');
      expect(moved.backgroundSince, 77);
      expect(moved.backgroundStale, isTrue);
      expect(moved.handoff, same(original.handoff), reason: 'a dropped handoff hides the Hand off button until the next poll (#340)');
      expect(moved.checkIn, same(original.checkIn), reason: 'a dropped checkIn hides the check-in marker until the next poll (#443)');
      expect(moved.parentId, 'parent-7', reason: 'a dropped parentId moves a child session to top level until the next poll (#374)');
      expect(moved.replaces, ['old-1'], reason: 'a dropped replaces orphans the helpers of a handed-off parent (#374)');
    });
  });

  group('Session.parentId (#374)', () {
    const server = ServerConfig(name: 'Home', baseUrl: 'http://h:7681', bearerToken: 't');
    Session parse(Object? spawn) => Session.fromJson(server, {'id': 'c', 'spawn': ?spawn});
    test('read from spawn.parentId', () {
      expect(parse({'by': 'agent', 'parentId': 'p-1'}).parentId, 'p-1');
    });
    test('spawn.replaces: strings only, empty when absent', () {
      expect(parse({'by': null, 'replaces': ['a', 7, '', 'b']}).replaces, ['a', 'b']);
      expect(parse({'by': 'agent'}).replaces, isEmpty);
      expect(parse(null).replaces, isEmpty);
    });
    test('absent everywhere an older server or an unnamed session leaves it', () {
      expect(parse(null).parentId, isNull);
      expect(parse({'by': 'agent', 'parentId': null}).parentId, isNull);
      expect(parse({'by': 'agent'}).parentId, isNull);
      expect(parse({'by': 'agent', 'parentId': ''}).parentId, isNull);
      expect(parse({'by': 'agent', 'parentId': 7}).parentId, isNull);
      expect(parse('junk').parentId, isNull);
    });
  });

  group('Session.handoff (#340)', () {
    test('absent or null: the agent has no hand-off, so the row offers none', () {
      expect(Session.fromJson(_server, {'id': 'x'}).handoff, isNull);
      expect(Session.fromJson(_server, {'id': 'x', 'handoff': null}).handoff, isNull);
      expect(Session.fromJson(_server, {'id': 'x', 'handoff': 'yes'}).handoff, isNull);
    });

    test('a candidate carries its size and no run', () {
      final h = Session.fromJson(_server, {
        'id': 'x',
        'handoff': {'suggest': true, 'ctxTokens': 612000, 'why': null, 'run': null},
      }).handoff!;
      expect(h.suggest, isTrue);
      expect(h.ctxTokens, 612000);
      expect(h.why, isNull);
      expect(h.run, isNull);
    });

    test('suggest is true only for true; a bad size is dropped, never zero', () {
      final h = Session.fromJson(_server, {
        'id': 'x',
        'handoff': {'suggest': 'true', 'ctxTokens': 0, 'why': ' too small '},
      }).handoff!;
      expect(h.suggest, isFalse);
      expect(h.ctxTokens, isNull);
      expect(h.why, 'too small');
    });

    test('a run in flight reads every field', () {
      final run = Session.fromJson(_server, {
        'id': 'x',
        'handoff': {
          'suggest': false,
          'run': {'state': 'verifying', 'startedAt': 1000, 'at': 2000, 'successorId': 'n1', 'successorName': 'proj 2'},
        },
      }).handoff!.run!;
      expect(run.state, 'verifying');
      expect(run.active, isTrue);
      expect(run.cancellable, isTrue);
      expect((run.startedAt, run.at), (1000, 2000));
      expect((run.successorId, run.successorName), ('n1', 'proj 2'));
      expect(run.reason, isNull);
    });

    test('closing is in flight and can still be cancelled (it waits for the old turn to end)', () {
      final run = HandoffRun.fromJson({'state': 'closing'})!;
      expect(run.active, isTrue);
      expect(run.cancellable, isTrue);
    });

    test('kept carries the agent\'s own reason; failed carries a code; neither is active', () {
      final kept = HandoffRun.fromJson({'state': 'kept', 'reason': 'unsaved-work', 'keptBecause': ' two files uncommitted '})!;
      expect(kept.active, isFalse);
      expect(kept.reason, 'unsaved-work');
      expect(kept.keptBecause, 'two files uncommitted');
      final failed = HandoffRun.fromJson({'state': 'failed', 'reason': 'no-brief'})!;
      expect(failed.active, isFalse);
      expect(failed.cancellable, isFalse);
      expect(failed.reason, 'no-brief');
    });

    test('an unknown state from a newer server is no run, not a guess', () {
      expect(HandoffRun.fromJson({'state': 'teleporting'}), isNull);
      expect(HandoffRun.fromJson({'reason': 'x'}), isNull);
      expect(HandoffRun.fromJson('wrapping'), isNull);
      expect(Session.fromJson(_server, {'id': 'x', 'handoff': {'suggest': true, 'run': {'state': 'teleporting'}}}).handoff!.run, isNull);
    });
  });

  // #722: moved from the retired inbox's decision-card test; Mission Control reads the same field.
  group('BriefDecision parsing', () {
    Map<String, dynamic> decision({Object? recommended = 1, List<Object?>? options}) => {
          'question': 'Which cache size?',
          'context': 'First paragraph of context.\nSecond paragraph of context.',
          'options': options ??
              [
                {'label': 'Small (64 MB)', 'consequence': 'Evicts often.'},
                {'label': 'Large (512 MB)', 'consequence': 'Uses more disk.'},
                {'label': 'Ask me later'},
              ],
          'recommended': ?recommended,
        };
    SessionBrief? brief(Object? d, {String on = 'you'}) => SessionBrief.fromJson({
          'wait': {'on': on, 'what': 'x', 'at': 1, 'decision': d},
        });

    test('a full decision parses; recommended is the server index', () {
      final d = brief(decision())!.decision!;
      expect(d.question, 'Which cache size?');
      expect(d.context, contains('Second paragraph'));
      expect(d.options.map((o) => o.label), ['Small (64 MB)', 'Large (512 MB)', 'Ask me later']);
      expect(d.options[0].consequence, 'Evicts often.');
      expect(d.options[2].consequence, isNull);
      expect(d.recommended, 1);
    });

    test('absent wait, absent decision, or a wait that is not on you: null', () {
      expect(SessionBrief.fromJson({'items': []})!.decision, isNull);
      expect(SessionBrief.fromJson({
        'wait': {'on': 'you', 'what': 'x'}
      })!.decision, isNull);
      expect(brief(decision(), on: 'self')!.decision, isNull);
    });

    test('junk is dropped, never thrown', () {
      for (final bad in <Object?>[
        'text',
        5,
        [],
        {'question': 3, 'options': []},
        {'question': 'q'},
        {'question': '  ', 'options': []},
        {'question': 'q', 'options': 'x'},
        {
          'question': 'q',
          'options': [
            {'label': 'only one'}
          ]
        },
        {
          'question': 'q',
          'options': [
            {'label': 'a'},
            7,
            {'label': ''}
          ]
        },
      ]) {
        expect(brief(bad)!.decision, isNull, reason: '$bad');
      }
    });

    test('recommended out of range or not an int: null', () {
      for (final r in <Object?>[-1, 3, 9, '1', 1.5, null]) {
        expect(brief(decision(recommended: r))!.decision!.recommended, isNull, reason: '$r');
      }
    });

    test('a dropped junk option keeps no (shifted) recommendation', () {
      final d = brief(decision(recommended: 1, options: [
        {'label': 'A'},
        4,
        {'label': 'B'},
        {'label': 'C'},
      ]))!.decision!;
      expect(d.options.map((o) => o.label), ['A', 'B', 'C']);
      expect(d.recommended, isNull);
    });
  });
}
