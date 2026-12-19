import 'dart:convert';
import 'dart:io';
import 'dart:math';

import 'package:dukaandesk/core/api_client.dart';
import 'package:dukaandesk/core/i18n.dart';
import 'package:dukaandesk/core/token_store.dart';
import 'package:dukaandesk/data/local_db.dart';
import 'package:dukaandesk/data/local_store.dart';
import 'package:dukaandesk/data/secure_db.dart';
import 'package:dukaandesk/state/app_state.dart';
import 'package:dukaandesk/sync/sync_service.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:path/path.dart' as p;
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

import 'fake_cipher.dart';
import 'helpers.dart';

void main() {
  late Directory dir;
  late String path;
  late String legacy;

  setUpAll(sqfliteFfiInit);
  setUp(() async {
    dir = await Directory.systemTemp.createTemp('dd-secure-');
    path = p.join(dir.path, 'dukaandesk-secure.db');
    legacy = p.join(dir.path, 'dukaandesk.db');
  });
  tearDown(() async {
    if (await dir.exists()) await dir.delete(recursive: true);
  });

  Future<LocalDb> openSecure(DbKeyStore keys, {FakeCipherEngine? engine}) =>
      LocalDb.openSecure(engine: engine ?? FakeCipherEngine(), keys: keys, path: path, legacyPlainPath: legacy);

  group('key', () {
    test('a key is 32 random bytes as 64 hex characters, different every time', () {
      final a = newDbKey();
      final b = newDbKey();
      expect(a, matches(RegExp(r'^[0-9a-f]{64}$')));
      expect(isValidDbKey(a), isTrue);
      expect(a, isNot(b));
      expect(newDbKey(Random(1)), newDbKey(Random(1)), reason: 'only the source of randomness decides');
      expect(isValidDbKey('abc'), isFalse);
      expect(isValidDbKey("${'a' * 63}'"), isFalse);
    });

    test('first start makes a key and stores it; the next start opens the same data with it', () async {
      final keys = MemoryDbKeyStore();
      final engine = FakeCipherEngine();
      var db = await openSecure(keys, engine: engine);
      expect(isValidDbKey(keys.key), isTrue);
      expect(keys.written, hasLength(1));
      expect(db.encrypted, isTrue);
      expect(db.dataLost, isFalse);
      await db.putRow('contacts', {'id': 'c1', 'name': 'Anjali'});
      await db.close();

      db = await openSecure(keys, engine: engine);
      expect(keys.written, hasLength(1), reason: 'no new key');
      expect(engine.keysUsed.toSet(), {keys.key});
      expect((await db.getRow('contacts', 'c1'))?['name'], 'Anjali');
      await db.close();
    });

    test('sign-out deletes the database and the key, and starts over under a new key', () async {
      final keys = MemoryDbKeyStore();
      final db = await openSecure(keys);
      final first = keys.key;
      db.currentUserId = meUserId;
      await db.putRow('contacts', {'id': 'c1', 'name': 'Anjali'});
      await db.addOp(opId: 'op1', entity: 'contacts', action: 'create', recordId: 'c1', data: {'name': 'Anjali'});

      await db.destroy();
      expect(keys.deletes, 1);
      expect(keys.key, isNot(first));
      expect(isValidDbKey(keys.key), isTrue);
      expect(db.currentUserId, isNull);
      expect(await db.rows('contacts'), isEmpty);
      expect(await db.ops(), isEmpty);
      // the old key no longer opens anything
      await db.close();
      await expectLater(FakeCipherEngine().open(path, key: first, options: OpenDatabaseOptions()), throwsA(anything));
    });

    test('AppState.logout rotates the key and leaves a working, empty database', () async {
      final keys = MemoryDbKeyStore();
      final db = await openSecure(keys);
      final first = keys.key;
      final srv = FakeServer();
      final api = ApiClient(baseUrl: 'http://test.local', client: srv.client());
      final store = LocalStore(db);
      final sync = SyncService(store: store, api: api, autoRetry: false);
      final tokens = MemoryTokenStore('tok');
      var cleared = 0;
      final app = AppState(
          db: db, tokens: tokens, prefs: MemoryPrefs(), api: api, store: store, sync: sync, strings: AppStrings(), clearLocalFiles: () async => cleared++);
      await db.setJson('me', srv.me());
      await app.boot();
      expect(app.signedIn, isTrue);
      expect(db.currentUserId, meUserId);
      await store.create('contacts', {'name': 'Offline lead'});

      await app.logout();
      expect(cleared, 1, reason: 'photos / voice notes waiting in the temp folder go too');
      expect(tokens.token, isNull);
      expect(keys.key, isNot(first));
      expect(store.pendingCount, 0);
      expect(await db.rows('contacts'), isEmpty);
      expect(await db.getJson('me'), isNull);
      await db.setKv('still', 'works');
      expect(await db.getKv('still'), 'works');
      sync.dispose();
      await db.close();
    });
  });

  group('migration from the unencrypted database', () {
    test('rows are copied in, old changes keep their owner, and the plaintext file is deleted', () async {
      await writeLegacyPlainDb(
        legacy,
        meJson: jsonEncode({'user': {'id': meUserId, 'name': 'Rahul'}}),
        records: [
          {'entity': 'contacts', 'id': 'c1', 'data': jsonEncode({'id': 'c1', 'name': 'Patel Kirana'}), 'updated_at': '2026-12-01', 'local': 0},
          {'entity': 'contacts', 'id': 'l1', 'data': jsonEncode({'id': 'l1', 'name': 'Made offline'}), 'updated_at': '2026-12-02', 'local': 1},
        ],
        outbox: [
          {'op_id': 'op-a', 'entity': 'contacts', 'action': 'create', 'record_id': 'l1', 'data': jsonEncode({'name': 'Made offline'}), 'label': 'New lead', 'status': 'pending', 'attempts': 0, 'created_at': '2026-12-02T00:00:00Z'},
        ],
      );
      for (final s in ['-journal', '-wal']) {
        await File('$legacy$s').writeAsString('leftover');
      }

      final keys = MemoryDbKeyStore();
      final db = await openSecure(keys);
      expect(db.migratedFromPlaintext, isTrue);
      expect(db.dataLost, isFalse);
      expect(await File(legacy).exists(), isFalse, reason: 'plaintext copy deleted');
      expect(await File('$legacy-journal').exists(), isFalse);
      expect(await File('$legacy-wal').exists(), isFalse);
      expect((await db.getRow('contacts', 'c1'))?['name'], 'Patel Kirana');
      expect((await db.getRow('contacts', 'l1'))?['_local'], isTrue);
      final ops = await db.ops();
      expect(ops.single.opId, 'op-a');
      expect(ops.single.userId, meUserId, reason: 'v1 changes belong to whoever was signed in');
      expect(((await db.getJson('me')) as Map)['user']['id'], meUserId);
      await db.close();

      // A second start doesn't migrate again.
      final again = await openSecure(keys);
      expect(again.migratedFromPlaintext, isFalse);
      expect(await again.rows('contacts'), hasLength(2));
      await again.close();
    });

    test('a damaged plaintext file is deleted, and the user is told data may be lost', () async {
      await File(legacy).writeAsString('this is not sqlite');
      final db = await openSecure(MemoryDbKeyStore());
      expect(await File(legacy).exists(), isFalse);
      expect(db.dataLost, isTrue);
      expect(await db.rows('contacts'), isEmpty);
      await db.close();
    });
  });

  group('key lost', () {
    test('the unreadable file is moved aside, the app starts empty and says so', () async {
      final keys = MemoryDbKeyStore();
      var db = await openSecure(keys);
      await db.setJson('me', FakeServer().me());
      await db.putRow('contacts', {'id': 'c1', 'name': 'Anjali'});
      await db.close();

      keys.key = null; // e.g. the Keystore entry was wiped
      db = await openSecure(keys);
      expect(db.dataLost, isTrue);
      expect(isValidDbKey(keys.key), isTrue);
      expect(await db.rows('contacts'), isEmpty);
      expect(await File('$path.unreadable').exists(), isTrue);

      final srv = FakeServer();
      final api = ApiClient(baseUrl: 'http://test.local', client: srv.client());
      final store = LocalStore(db);
      final sync = SyncService(store: store, api: api, autoRetry: false);
      final app = AppState(db: db, tokens: MemoryTokenStore('tok'), prefs: MemoryPrefs(), api: api, store: store, sync: sync, strings: AppStrings());
      await app.boot();
      expect(app.storageReset, isTrue);
      expect(app.signedIn, isFalse, reason: 'the cached session went with the data: sign in again');
      app.dismissStorageReset();
      expect(app.storageReset, isFalse);
      // still usable
      await db.putRow('contacts', {'id': 'c2', 'name': 'New'});
      expect(await db.rows('contacts'), hasLength(1));
      sync.dispose();
      await db.close();
    });

    test('a malformed key in storage is replaced', () async {
      final keys = MemoryDbKeyStore("x'; drop table records; --");
      final db = await openSecure(keys);
      expect(isValidDbKey(keys.key), isTrue);
      await db.close();
    });

    test('secure storage that throws on read is treated as a lost key, not a crash', () async {
      final db = await openSecure(_ThrowingKeys());
      expect(db.encrypted, isTrue);
      await db.putRow('contacts', {'id': 'c1'});
      await db.close();
    });
  });
}

class _ThrowingKeys implements DbKeyStore {
  @override
  Future<String?> read() async => throw StateError('keystore unavailable');
  @override
  Future<void> write(String key) async => throw StateError('keystore unavailable');
  @override
  Future<void> delete() async {}
}
