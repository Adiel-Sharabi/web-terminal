// A dead peer and a silent one must both be noticed: an unanswered ping ends the stream, and
// a handshake nobody answers fails at its deadline. Real sockets on loopback, because the
// behaviour under test is dart:io's, not ours.
import 'dart:async';
import 'dart:io';

import 'package:ai_terminal/api/api_client.dart';
import 'package:flutter_test/flutter_test.dart';

/// Completes the upgrade and never reads the socket, so no ping is answered: what a server
/// that lost power looks like. (A server-side WebSocket starts reading at its first listen.)
Future<HttpServer> _muteAfterUpgrade() async {
  final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
  server.listen((r) => unawaited(WebSocketTransformer.upgrade(r)));
  return server;
}

Uri _uri(int port) => Uri.parse('ws://127.0.0.1:$port/ws/notify');

void main() {
  test('a peer that stops answering ends the stream', () async {
    final server = await _muteAfterUpgrade();
    addTearDown(() => server.close(force: true));
    final ch = connectWebSocket(_uri(server.port), pingInterval: const Duration(milliseconds: 100));
    await ch.ready;
    await ch.stream.drain<void>().timeout(const Duration(seconds: 5));
  });

  test('a peer that answers pings is left alone', () async {
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    addTearDown(() => server.close(force: true));
    server.listen((r) async => (await WebSocketTransformer.upgrade(r)).listen((_) {}));
    final ch = connectWebSocket(_uri(server.port), pingInterval: const Duration(milliseconds: 100));
    await ch.ready;
    var ended = false;
    unawaited(ch.stream.drain<void>().whenComplete(() => ended = true));
    await Future<void>.delayed(const Duration(seconds: 1));
    expect(ended, isFalse);
    await ch.sink.close();
  });

  test('a handshake nobody answers fails at the deadline', () async {
    final server = await ServerSocket.bind(InternetAddress.loopbackIPv4, 0);
    addTearDown(server.close);
    final closed = Completer<void>();
    server.listen((s) => s.listen((_) {}, onError: (_) {}, onDone: () {
          if (!closed.isCompleted) closed.complete();
          s.destroy();
        }));
    final ch = connectWebSocket(_uri(server.port), connectTimeout: const Duration(milliseconds: 200));
    await expectLater(ch.ready.timeout(const Duration(seconds: 5)), throwsA(anything));
    // The abandoned attempt is torn down too, not left open on the server.
    await closed.future.timeout(const Duration(seconds: 5));
  });
}
