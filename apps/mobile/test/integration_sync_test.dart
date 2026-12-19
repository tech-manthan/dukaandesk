// Runs against the real local API (apps/api on localhost:8080 with the demo seed).
// Excluded from a plain `flutter test` by dart_test.yaml; run it with:
//   flutter test --tags integration
// Override the server with --dart-define=IT_API_URL=http://host:8080
@Tags(['integration'])
library;

import 'package:dukaandesk/core/api_client.dart';
import 'package:dukaandesk/data/local_db.dart';
import 'package:dukaandesk/data/local_store.dart';
import 'package:dukaandesk/sync/sync_service.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

const _base = String.fromEnvironment('IT_API_URL', defaultValue: 'http://localhost:8080');

void main() {
  test('offline contact + dependent task sync to the real API, ids are swapped, pull agrees', () async {
    sqfliteFfiInit();
    final client = http.Client();
    final login = ApiClient(baseUrl: _base, client: client);
    final res = await login.post('/auth/login', {'email': 'rahul@gupta.demo', 'password': 'demo12345'});
    final token = (res as Map)['token'] as String;
    final userId = (res['user'] as Map)['id'] as String;

    final db = await LocalDb.open(factory: databaseFactoryFfi, path: inMemoryDatabasePath, singleInstance: false);
    db.currentUserId = userId; // ops are stamped with, and only sent for, the signed-in user
    final api = ApiClient(baseUrl: _base, client: client, tokenGetter: () async => token);
    final store = LocalStore(db);
    final sync = SyncService(store: store, api: api, autoRetry: false);
    addTearDown(() async {
      sync.dispose();
      await db.close();
      client.close();
    });

    final stamp = DateTime.now().millisecondsSinceEpoch;
    final contact = await store.create('contacts', {'name': 'IT Sync $stamp', 'phone': '9${(stamp % 1000000000).toString().padLeft(9, '0')}'});
    final localId = contact['id'] as String;
    final task = await store.create('tasks', {
      'title': 'IT follow-up $stamp',
      'contact_id': localId,
      'due_at': DateTime.now().add(const Duration(days: 1)).toUtc().toIso8601String(),
    });
    expect(store.pendingCount, 2);

    await sync.syncNow(force: true);
    expect(store.pendingCount, 0, reason: 'last error: ${sync.lastError}');

    final serverId = await store.resolveId(localId);
    expect(serverId, isNot(localId));
    final serverTaskId = await store.resolveId(task['id'] as String);
    final row = await store.get('tasks', serverTaskId);
    expect(row?['contact_id'], serverId);

    final pulled = await api.get('/contacts/$serverId');
    expect((pulled as Map)['name'], 'IT Sync $stamp');

    // Clean up the demo data. The task goes through the outbox; a sales user may not
    // delete contacts (the server says "Your role can't delete"), so the owner does that.
    await store.remove('tasks', serverTaskId);
    await sync.syncNow(force: true);
    final left = await db.ops();
    expect(left, isEmpty, reason: left.map((o) => '${o.entity} ${o.action} ${o.recordId}: ${o.lastError}').join('; '));
    final own = await login.post('/auth/login', {'email': 'owner@gupta.demo', 'password': 'demo12345'});
    final ownerApi = ApiClient(baseUrl: _base, client: client, tokenGetter: () async => (own as Map)['token'] as String);
    await ownerApi.delete('/contacts/$serverId');
  }, timeout: const Timeout(Duration(minutes: 1)));
}
