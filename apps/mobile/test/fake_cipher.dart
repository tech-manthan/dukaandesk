import 'dart:io';

import 'package:dukaandesk/data/secure_db.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

/// Stands in for SQLCipher, which can't load on the test host: the database is plain
/// sqflite_common_ffi, and a `<path>.fakecipher` file records the key it was created
/// with. Opening it with any other key (or none) fails like SQLCipher's
/// "file is not a database". It checks the app's key handling, not the cipher itself.
class FakeCipherEngine implements DbEngine {
  FakeCipherEngine({this.noIsolate = false});
  final bool noIsolate;
  final List<String?> keysUsed = [];

  DatabaseFactory get _factory => noIsolate ? databaseFactoryFfiNoIsolate : databaseFactoryFfi;

  @override
  Future<Database> open(String path, {String? key, required OpenDatabaseOptions options}) async {
    keysUsed.add(key);
    final marker = File('$path.fakecipher');
    final existed = await File(path).exists();
    if (existed) {
      final stored = await marker.exists() ? await marker.readAsString() : null;
      if (stored != key) throw StateError('file is not a database');
    }
    final db = await _factory.openDatabase(path, options: OpenDatabaseOptions(
      version: options.version,
      onCreate: options.onCreate,
      onUpgrade: options.onUpgrade,
      singleInstance: false,
    ));
    if (!existed) {
      if (key == null) {
        if (await marker.exists()) await marker.delete();
      } else {
        await marker.writeAsString(key);
      }
    }
    return db;
  }
}

/// Writes a database the way the app did before encryption (schema v1, no user_id).
Future<void> writeLegacyPlainDb(String path, {required String meJson, List<Map<String, Object?>> records = const [], List<Map<String, Object?>> outbox = const []}) async {
  sqfliteFfiInit();
  final db = await databaseFactoryFfi.openDatabase(path, options: OpenDatabaseOptions(
    version: 1,
    singleInstance: false,
    onCreate: (db, v) async {
      await db.execute('''create table records(
            entity text not null, id text not null, data text not null,
            updated_at text, local integer not null default 0,
            primary key(entity, id))''');
      await db.execute('create index records_entity on records(entity)');
      await db.execute('''create table outbox(
            seq integer primary key autoincrement, op_id text not null unique,
            entity text not null, action text not null, record_id text, data text not null,
            label text, status text not null default 'pending', attempts integer not null default 0,
            last_error text, created_at text not null, next_attempt_at text)''');
      await db.execute('create table id_map(local_id text primary key, server_id text not null)');
      await db.execute('create table kv(key text primary key, value text)');
    },
  ));
  await db.insert('kv', {'key': 'me', 'value': meJson});
  for (final r in records) {
    await db.insert('records', r);
  }
  for (final o in outbox) {
    await db.insert('outbox', o);
  }
  await db.close();
}
