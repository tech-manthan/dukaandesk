import 'dart:convert';

import 'package:dukaandesk/core/api_client.dart';
import 'package:dukaandesk/sync/sync_service.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

import 'helpers.dart';

http.Response _json(Object o, [int status = 200]) =>
    http.Response(jsonEncode(o), status, headers: {'content-type': 'application/json; charset=utf-8'});

void main() {
  late Harness h;
  setUp(() async => h = await makeHarness());
  tearDown(() => h.close());

  group('hostile pull answers', () {
    test('only the app\'s entities are read, bad rows are refused, good rows land', () async {
      Object nested(int n) => n == 0 ? 'x' : [nested(n - 1)];
      h.server.pullBody = jsonEncode({
        'server_time': '2026-12-18T10:00:00Z',
        'contacts': [
          {'id': 'c-ok', 'name': 'Good row'},
          {'id': 'c-local', 'name': 'Pretends to be unsynced', '_local': true, '_photos_local': ['/etc/passwd']},
          {'id': 'x","evil":"1', 'name': 'Quote in the id'},
          {'id': "1' or '1'='1", 'name': 'SQL in the id'},
          {'id': '../../databases/dukaandesk', 'name': 'Path in the id'},
          {'id': 'c-${'a' * 100}', 'name': 'Id too long'},
          {'name': 'No id'},
          {'id': 42, 'name': 'Numeric id is fine'},
          {'id': 'c-deep', 'tags': nested(50)},
          {'id': 'c-huge', 'note': 'x' * (maxRowJsonBytes + 1)},
          'not an object',
          17,
          null,
        ],
        'deals': 'not a list',
        'tasks': {'id': 't1'},
        // Not entities the phone syncs: must never reach these tables.
        'outbox': [
          {'id': 'o1', 'op_id': 'evil', 'entity': 'contacts', 'action': 'delete'},
        ],
        'kv': [
          {'id': 'me', 'value': '{"user":{"id":"attacker"}}'},
        ],
        'id_map': [
          {'id': 'x', 'server_id': 'y'},
        ],
        'records': [
          {'id': 'r1'},
        ],
      });

      final r = await h.sync.syncNow(force: true);
      expect(r.error, isNull);
      expect(r.pulled, 3);
      expect(r.rejected, 10);
      final ids = (await h.db.rows('contacts')).map((e) => e['id']).toSet();
      expect(ids, {'c-ok', 'c-local', '42'});
      final local = await h.db.getRow('contacts', 'c-local');
      expect(local!.containsKey('_local'), isFalse, reason: 'the phone\'s own markers are not taken from the server');
      expect(local.containsKey('_photos_local'), isFalse);
      expect(await h.db.ops(), isEmpty);
      expect(await h.db.idMap(), isEmpty);
      expect(((await h.db.getJson('me')) as Map)['user']['id'], meUserId);
      expect(await h.db.getKv('last_pull'), '2026-12-18T10:00:00Z');
    });

    test('a garbage server_time is not stored as the next "since"', () async {
      await h.db.setKv('last_pull', '2026-12-01T00:00:00Z');
      for (final bad in ['not a date', 12345, '', '2026-12-18T10:00:00Z${' ' * 100}', null]) {
        h.server.pullBody = jsonEncode({'server_time': bad, 'contacts': []});
        final r = await h.sync.syncNow(force: true);
        expect(r.error, isNull);
        expect(await h.db.getKv('last_pull'), '2026-12-01T00:00:00Z', reason: 'server_time=$bad');
      }
    });

    test('an answer of the wrong shape or not JSON at all is an error, not a crash', () async {
      for (final body in ['[]', '"hello"', '<html>oops</html>', '{"contacts": [', 'null', '{"contacts": [{"id": {"nested": true}}]}']) {
        h.server.pullBody = body;
        final r = await h.sync.syncNow(force: true);
        expect(r.pulled, 0, reason: body);
        expect(h.sync.syncing, isFalse);
      }
      expect(await h.db.rows('contacts'), isEmpty);
    });

    test('an answer bigger than the limit is refused before it is decoded', () async {
      final api = ApiClient(baseUrl: 'http://test.local', client: h.server.client(), maxResponseBytes: 64 * 1024);
      final sync = SyncService(store: h.store, api: api, autoRetry: false);
      h.server.pullBody = jsonEncode({
        'server_time': '2026-12-18T10:00:00Z',
        'contacts': [for (var i = 0; i < 2000; i++) {'id': 'c$i', 'name': 'Contact number $i with a long-ish name'}],
      });
      final r = await sync.syncNow(force: true);
      expect(r.error, contains('more data'));
      expect(await h.db.rows('contacts'), isEmpty);
      expect(await h.db.getKv('last_pull'), isNull);
      sync.dispose();
    });

    test('a streamed answer without Content-Length is cut off at the limit too', () async {
      var sent = 0;
      final client = MockClient.streaming((req, body) async {
        Stream<List<int>> chunks() async* {
          for (var i = 0; i < 1000; i++) {
            sent++;
            yield List.filled(1024, 0x20);
          }
        }

        return http.StreamedResponse(chunks(), 200);
      });
      final api = ApiClient(baseUrl: 'http://test.local', client: client, maxResponseBytes: 16 * 1024);
      await expectLater(api.get('/sync/pull'), throwsA(isA<ApiException>().having((e) => e.code, 'code', 'response_too_large')));
      expect(sent, lessThan(100), reason: 'stopped reading early');
    });
  });

  group('hostile push answers', () {
    test('a create answered with a bad server id is kept as failed; no id is swapped in', () async {
      h.server.routes['POST /api/sync'] = (req) {
        final ops = (jsonDecode(req.body) as Map)['ops'] as List;
        return _json({
          'results': [
            for (final o in ops) {'op_id': (o as Map)['op_id'], 'ok': true, 'record': {'id': 'x","contact_id":"pwned', 'name': 'n'}},
          ],
        });
      };
      final c = await h.store.create('contacts', {'name': 'Mehta Traders'});
      await h.db.putRow('tasks', {'id': 't1', 'title': 'Call', 'contact_id': c['id']});
      final r = await h.sync.syncNow(force: true, pull: false);
      expect(r.pushed, 0);
      expect(r.failed, 1);
      final op = (await h.db.ops()).single;
      expect(op.failed, isTrue);
      expect(await h.db.idMap(), isEmpty);
      final task = await h.db.getRow('tasks', 't1');
      expect(task!['contact_id'], c['id'], reason: 'linked rows untouched and still valid JSON');
    });

    test('ids are swapped in decoded JSON, never by editing the text', () async {
      // A task whose title merely contains the local id as text keeps its title.
      final c = await h.store.create('contacts', {'name': 'Vijay'});
      final local = c['id'] as String;
      await h.db.putRow('tasks', {'id': 't1', 'title': 'About $local', 'contact_id': local});
      await h.sync.syncNow(force: true, pull: false);
      final server = await h.store.resolveId(local);
      final task = await h.db.getRow('tasks', 't1');
      expect(task!['contact_id'], server);
      expect(task['title'], 'About $local');
    });

    test('an update answer naming another record does not overwrite it', () async {
      await h.db.putRow('contacts', {'id': 'a', 'name': 'Alpha'});
      await h.db.putRow('contacts', {'id': 'b', 'name': 'Bravo'});
      h.server.routes['POST /api/sync'] = (req) {
        final ops = (jsonDecode(req.body) as Map)['ops'] as List;
        return _json({
          'results': [
            for (final o in ops) {'op_id': (o as Map)['op_id'], 'ok': true, 'record': {'id': 'b', 'name': 'Overwritten'}},
          ],
        });
      };
      await h.store.update('contacts', 'a', {'name': 'Alpha 2'});
      final r = await h.sync.syncNow(force: true, pull: false);
      expect(r.pushed, 1);
      expect((await h.db.getRow('contacts', 'b'))!['name'], 'Bravo');
      expect((await h.db.getRow('contacts', 'a'))!['name'], 'Alpha 2');
    });

    test('results for op_ids the phone did not send are ignored', () async {
      h.server.routes['POST /api/sync'] = (req) {
        final ops = (jsonDecode(req.body) as Map)['ops'] as List;
        return _json({
          'results': [
            {'op_id': 'not-mine', 'ok': true, 'record': {'id': 'zzz'}},
            for (final o in ops) {'op_id': (o as Map)['op_id'], 'ok': false, 'error': 'x' * 5000},
          ],
        });
      };
      await h.store.create('contacts', {'name': 'Kept'});
      final r = await h.sync.syncNow(force: true, pull: false);
      expect(r.failed, 1);
      final op = (await h.db.ops()).single;
      expect(op.lastError!.length, lessThanOrEqualTo(300));
    });

    test('a push answer of the wrong shape leaves the op queued and does not crash', () async {
      h.server.routes['POST /api/sync'] = (req) => _json({'results': 'nope'});
      await h.store.create('contacts', {'name': 'Kept'});
      final r = await h.sync.syncNow(force: true, pull: false);
      expect(r.pushed, 0);
      final ops = await h.db.ops();
      expect(ops.single.failed, isFalse);
      expect(ops.single.attempts, 1, reason: 'retried later with backoff, not resent in a loop');
      expect(h.server.requests.where((x) => x == 'POST /api/sync'), hasLength(1));
    });
  });

  group('no replay under another account', () {
    test('ops are stamped with the user who made them', () async {
      await h.store.create('contacts', {'name': 'Mine'});
      expect((await h.db.ops()).single.userId, meUserId);
    });

    test('an op made by another account is dropped, never sent', () async {
      h.server.offline = true;
      await h.store.create('contacts', {'name': 'Rahul\'s offline lead'});
      h.server.offline = false;
      h.db.currentUserId = 'user-priya'; // someone else's session on this phone
      final r = await h.sync.syncNow(force: true, pull: false);
      expect(r.dropped, 1);
      expect(h.server.syncBatches, isEmpty);
      expect(await h.db.ops(), isEmpty);
    });

    test('with nobody signed in nothing is sent or pulled', () async {
      await h.store.create('contacts', {'name': 'Queued'});
      h.db.currentUserId = null;
      final r = await h.sync.syncNow(force: true);
      expect(r.pushed, 0);
      expect(h.server.requests.where((x) => x.contains('/api/sync')), isEmpty);
      expect(await h.db.ops(), hasLength(1));
    });

    test('sign-out, then another user signs in: the old outbox is gone and nothing replays', () async {
      h.server.offline = true;
      await h.store.create('contacts', {'name': 'Queued by Rahul'});
      await h.store.create('khata', {'kind': 'got', 'amount_paise': 500000});
      expect(h.store.pendingCount, 2);
      h.server.offline = false;
      await h.app.logout();
      expect(await h.db.ops(), isEmpty);

      h.server.routes['POST /api/auth/login'] = (req) => _json({
            'token': 'priya-token',
            'user': {'id': 'user-priya', 'name': 'Priya Sharma'},
          });
      await h.app.login('priya@gupta.demo', 'demo12345');
      await h.app.idle();
      await h.sync.syncNow(force: true);
      expect(h.server.syncBatches, isEmpty);
      expect(h.db.currentUserId, 'user-priya');
    });

    test('while sync is halted (switching accounts) nothing runs', () async {
      await h.store.create('contacts', {'name': 'Queued'});
      await h.sync.halt();
      final r = await h.sync.syncNow(force: true);
      expect(r.pushed, 0);
      expect(h.server.syncBatches, isEmpty);
      h.sync.resume();
      final r2 = await h.sync.syncNow(force: true);
      expect(r2.pushed, 1);
    });
  });
}
