// A stand-in for a server's /api/cloud routes (#975), shared by the cloud tests.
import 'dart:async';
import 'dart:convert';

import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/models.dart';

const cloudTestServer = ServerConfig(name: 'Home', baseUrl: 'http://home.example:7681', bearerToken: 't');

/// A second server with the same cloud sessions (#988).
const cloudTestPeer = ServerConfig(name: 'Lab', baseUrl: 'http://lab.example:7681', bearerToken: 't');

Map<String, dynamic> cloudJson({
  String id = 'local-1',
  String title = 'Fix the build',
  String state = 'finished',
  String? environment = 'Default',
  String? url = 'https://claude.ai/code/session_made-up',
  String? stateReason,
  int? readAt,
  bool reading = false,
  String? readError,
  String? prompt,
  int createdAt = 1000,
  bool copy = false,
  Object? waiting,
}) =>
    {
      'id': id,
      'title': title,
      'project': 'demo',
      'environment': environment,
      'createdAt': createdAt,
      'url': url,
      'state': state,
      'stateReason': stateReason,
      'readAt': readAt,
      'reading': reading,
      'readError': readError,
      'lastText': null,
      'prompt': ?prompt,
      'waiting': ?waiting,
      if (copy) 'copy': true,
    };

Map<String, dynamic> turn(String role, String text) => {'role': role, 'text': text, 'toolUses': <Object>[], 'ts': null};

/// Records every request; each route's answer is a field a test may change at any moment.
class FakeCloud {
  final List<http.Request> requests = [];

  List<Map<String, dynamic>> projects = [
    {'name': 'demo', 'environment': 'Default'},
    {'name': 'plain', 'environment': null},
  ];
  List<String> environments = ['Default', 'Other'];
  List<Map<String, dynamic>> sessions = [];

  /// The hosts that do not answer at all.
  final Set<String> down = {};
  List<String> removed = [];

  Map<String, dynamic> session = cloudJson(state: 'running');
  List<Map<String, dynamic>> messages = [turn('user', 'hello cloud'), turn('assistant', 'hello back')];

  /// Non-null: what a newer server (#985) names [messages] with; a request that has it gets none.
  String? revision;

  /// Non-null: the transcript route answers with this failure.
  http.Response? transcriptFailure;
  FutureOr<http.Response> Function(http.Request)? onStart;
  FutureOr<http.Response> Function(http.Request)? onMessage;

  List<Map<String, dynamic>> bodies(String suffix) => [
        for (final r in requests)
          if (r.method == 'POST' && r.url.path.endsWith(suffix)) jsonDecode(r.body) as Map<String, dynamic>,
      ];

  int get reads => requests.where((r) => r.url.path.endsWith('/transcript')).length;

  static http.Response json(Object body, [int status = 200]) =>
      http.Response(jsonEncode(body), status, headers: {'content-type': 'application/json; charset=utf-8'});

  Future<http.Response> handle(http.Request r) async {
    requests.add(r);
    if (down.contains(r.url.host)) throw http.ClientException('no route', r.url);
    final path = r.url.path;
    if (path == '/api/cloud') {
      return json({'projects': projects, 'environments': environments, 'sessions': sessions, 'removed': removed});
    }
    if (path == '/api/cloud/sessions') {
      return onStart != null ? await onStart!(r) : json({'session': cloudJson(state: 'starting', url: null)}, 202);
    }
    if (path.endsWith('/message')) {
      return onMessage != null ? await onMessage!(r) : json({'ok': true, 'session': cloudJson(state: 'running')});
    }
    if (path.endsWith('/transcript')) {
      final unchanged = revision != null && r.url.queryParameters['have'] == revision;
      return transcriptFailure ??
          json({'messages': unchanged ? const <Object>[] : messages, 'revision': ?revision, 'unchanged': unchanged, 'agent': 'claude', 'cursor': null, 'hasMore': false, 'taskList': null, 'session': session});
    }
    if (r.method == 'DELETE') return json({'ok': true});
    return json({'error': 'not found'}, 404);
  }

  ApiClient client(ServerConfig server) => ApiClient(server, httpClient: MockClient(handle));
}
