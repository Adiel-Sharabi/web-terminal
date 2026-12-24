// One server under two names: the authority names a peer as its cluster config does (`acme-xps`),
// this app as the server names itself (`XPS`). SYNTHETIC servers.
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/util/supervisor_session.dart';
import 'package:flutter_test/flutter_test.dart';

const _xps = ServerConfig(name: 'XPS', baseUrl: 'https://acme-xps.tail.test', bearerToken: 'a');
const _home = ServerConfig(name: 'Home', baseUrl: 'https://acme-home.tail.test', bearerToken: 'b');
const _id = '11111111-2222-4333-8444-555555555555';

void main() {
  test('a server is found by its own name, else by the machine its address starts with', () {
    expect(serverNamed([_home, _xps], 'xps'), _xps);
    expect(serverNamed([_home, _xps], 'Acme-XPS'), _xps);
    expect(serverNamed([_home, _xps], 'acme'), isNull, reason: 'a part of a machine name is no name');
    expect(serverNamed([_home, _xps], null), isNull);
    // A name always wins over an address.
    const named = ServerConfig(name: 'acme-xps', baseUrl: 'https://other.tail.test', bearerToken: 'c');
    expect(serverNamed([_xps, named], 'acme-xps'), named);
    // Two servers on one machine: never a guess.
    const second = ServerConfig(name: 'XPS 2', baseUrl: 'https://acme-xps.tail.test:8443', bearerToken: 'd');
    expect(serverNamed([_xps, second], 'acme-xps'), isNull);
  });

  test('a supervised session on a server the authority names otherwise opens on that server', () {
    final s = supervisedSession(id: _id, server: 'acme-xps', servers: const [_home, _xps], current: const []);
    expect(s?.server, _xps);
    expect(supervisedSession(id: _id, server: 'office', servers: const [_home, _xps], current: const []), isNull);
  });
}
