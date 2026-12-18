import 'package:flutter_test/flutter_test.dart';

import 'helpers.dart';

void main() {
  late Harness h;

  setUp(() async {
    h = await makeHarness();
  });
  tearDown(() => h.close());

  group('outbox', () {
    test('a write offline shows at once and waits in the outbox', () async {
      h.server.offline = true;
      final row = await h.store.create('contacts', {'name': 'Anjali Desai', 'phone': '+919826100001'}, label: 'New lead');

      final local = await h.store.list('contacts');
      expect(local.single['name'], 'Anjali Desai');
      expect(local.single['_local'], isTrue);
      expect(h.store.pendingCount, 1);

      final ops = await h.db.ops();
      expect(ops.single.entity, 'contacts');
      expect(ops.single.action, 'create');
      expect(ops.single.recordId, row['id']);
      expect(ops.single.opId, matches(RegExp(r'^[0-9a-f-]{36}$')));

      final r = await h.sync.syncNow();
      expect(r.offline, isTrue);
      expect(h.sync.online, isFalse);
      final after = await h.db.ops();
      expect(after.single.attempts, 1);
      expect(after.single.nextAttemptAt, isNotNull);
      expect(h.server.tables['contacts'], isEmpty);
    });

    test('sync pushes, swaps the local id for the server id and clears the outbox', () async {
      final row = await h.store.create('contacts', {'name': 'Vijay Rao'});
      final r = await h.sync.syncNow();
      expect(r.pushed, 1);
      expect(h.store.pendingCount, 0);
      final rows = await h.store.list('contacts');
      expect(rows.single['id'], startsWith('srv-'));
      expect(rows.single['_local'], isNull);
      // a screen still holding the old local id finds the server row
      final viaOld = await h.store.get('contacts', row['id'] as String);
      expect(viaOld?['id'], rows.single['id']);
    });

    test('a task for a contact made offline is sent after the contact, with the server id', () async {
      h.server.offline = true;
      final c = await h.store.create('contacts', {'name': 'Mehta Traders'});
      await h.store.create('tasks', {'title': 'Call Mehta', 'due_at': '2026-12-19T05:30:00Z', 'contact_id': c['id']});
      h.server.offline = false;

      final r = await h.sync.syncNow(force: true);
      expect(r.pushed, 2);
      expect(h.server.syncBatches.length, 2, reason: 'the task waits for the contact\'s server id');
      final contactId = h.server.tables['contacts']!.keys.single;
      final task = h.server.tables['tasks']!.values.single;
      expect(task['contact_id'], contactId);
      final localTask = (await h.store.list('tasks')).single;
      expect(localTask['contact_id'], contactId);
    });

    test('edits to a record not sent yet fold into its create op', () async {
      h.server.offline = true;
      final c = await h.store.create('contacts', {'name': 'Patel Kirana'});
      await h.store.update('contacts', c['id'] as String, {'city': 'Indore'});
      final ops = await h.db.ops();
      expect(ops.length, 1);
      expect(ops.single.data['city'], 'Indore');
    });

    test('deleting a record that never reached the server just forgets it', () async {
      h.server.offline = true;
      final c = await h.store.create('contacts', {'name': 'Oops'});
      await h.store.remove('contacts', c['id'] as String);
      expect(await h.db.ops(), isEmpty);
      expect(await h.store.list('contacts'), isEmpty);
    });
  });

  group('resend is idempotent', () {
    test('a lost response is resent with the same op_id and applied once', () async {
      await h.store.create('khata', {'contact_id': 'srv-x', 'kind': 'got', 'amount_paise': 800000});
      h.server.tables['contacts']!['srv-x'] = {'id': 'srv-x', 'name': 'Patel Kirana'};
      h.server.loseNextSyncResponse = true;

      final first = await h.sync.syncNow();
      expect(first.offline, isTrue);
      final opId = (await h.db.ops()).single.opId;
      expect(h.server.tables['khata']!.length, 1, reason: 'the server did apply it');

      final second = await h.sync.syncNow(force: true);
      expect(second.pushed, 1);
      expect(h.server.syncBatches.last.single['op_id'], opId);
      expect(h.server.tables['khata']!.length, 1, reason: 'no double entry');
      expect(await h.db.ops(), isEmpty);
      expect((await h.store.list('khata')).single['id'], h.server.tables['khata']!.keys.single);
    });

    test('pressing Sync now twice at once sends one batch', () async {
      await h.store.create('contacts', {'name': 'A'});
      final a = h.sync.syncNow();
      final b = h.sync.syncNow();
      await Future.wait([a, b]);
      expect(h.server.syncBatches.length, 1);
    });
  });

  group('failures', () {
    test('5xx keeps the op and retries with backoff; it goes through once the server is back', () async {
      await h.store.create('contacts', {'name': 'Ravi'});
      h.server.fail5xx = 2;

      final r1 = await h.sync.syncNow();
      expect(r1.error, isNotNull);
      var op = (await h.db.ops()).single;
      expect(op.attempts, 1);
      expect(op.nextAttemptAt!.isAfter(DateTime.now()), isTrue);

      // not due yet: an automatic run skips it
      final r2 = await h.sync.syncNow();
      expect(r2.pushed, 0);
      expect(h.server.fail5xx, 1, reason: 'nothing was sent while backing off');

      final r3 = await h.sync.syncNow(force: true);
      expect(r3.error, isNotNull);
      op = (await h.db.ops()).single;
      expect(op.attempts, 2);

      final r4 = await h.sync.syncNow(force: true);
      expect(r4.pushed, 1);
      expect(await h.db.ops(), isEmpty);
    });

    test('backoff grows and is capped', () {
      expect(SyncServiceBackoff.of(1), const Duration(seconds: 2));
      expect(SyncServiceBackoff.of(2), const Duration(seconds: 4));
      expect(SyncServiceBackoff.of(5), const Duration(seconds: 32));
      expect(SyncServiceBackoff.of(30), const Duration(minutes: 5));
    });

    test('a rejected op is marked failed; Retry sends it again under a new op_id', () async {
      final t = await h.store.create('tasks', {'title': 'Call', 'due_at': '2026-12-19T05:30:00Z'});
      final opId = (await h.db.ops()).single.opId;
      h.server.failOps.add(opId);

      final r = await h.sync.syncNow();
      expect(r.failed, 1);
      var op = (await h.db.ops()).single;
      expect(op.failed, isTrue);
      expect(op.lastError, 'due_at is required');
      expect(h.store.failedCount, 1);

      // automatic runs leave failed ops alone (the server would repeat its answer)
      await h.sync.syncNow(force: true);
      expect(h.server.syncBatches.length, 1);

      await h.sync.retry(op);
      op = (await h.db.ops()).single;
      expect(op.opId, isNot(opId));
      expect(op.failed, isFalse);
      final r2 = await h.sync.syncNow(force: true);
      expect(r2.pushed, 1);
      expect(h.server.tables['tasks']!.length, 1);
      expect((await h.store.list('tasks')).single['id'], isNot(t['id']));
    });

    test('Discard drops a failed create and its local row', () async {
      await h.store.create('tasks', {'title': 'No due'});
      await h.sync.syncNow();
      final op = (await h.db.ops()).single;
      expect(op.failed, isTrue);
      await h.sync.discard(op);
      expect(await h.db.ops(), isEmpty);
      expect(await h.store.list('tasks'), isEmpty);
    });
  });

  group('pull', () {
    test('pull merges server rows, removes deleted ones and keeps unsynced local edits', () async {
      h.server.tables['contacts']!['c1'] = {'id': 'c1', 'name': 'Server Name', 'updated_at': '2026-12-18T09:00:00Z', 'deleted_at': null};
      h.server.tables['contacts']!['c2'] = {'id': 'c2', 'name': 'Will be deleted', 'deleted_at': null};
      h.server.tables['products']!['p1'] = {'id': 'p1', 'name': 'LG fridge', 'price_paise': 2849000, 'deleted_at': null};
      await h.sync.syncNow();
      expect((await h.store.list('contacts')).length, 2);
      expect(await h.db.count('products'), 1);
      expect(await h.db.getKv('last_pull'), h.server.serverTime);

      // phone edits c1 while offline; server also changes it and deletes c2
      h.server.offline = true;
      await h.store.update('contacts', 'c1', {'name': 'Phone Name'});
      h.server.offline = false;
      h.server.failOps.add((await h.db.ops()).single.opId); // keep the edit pending
      h.server.tables['contacts']!['c1']!['name'] = 'Changed on server';
      h.server.tables['contacts']!['c2']!['deleted_at'] = '2026-12-18T09:30:00Z';
      h.server.serverTime = '2026-12-18T11:00:00Z';

      await h.sync.syncNow(force: true);
      final rows = await h.store.list('contacts');
      expect(rows.single['id'], 'c1');
      expect(rows.single['name'], 'Phone Name', reason: 'a change still on the phone is not overwritten');
      expect(h.server.requests.where((r) => r == 'GET /api/sync/pull').length, 2);
      expect(await h.db.getKv('last_pull'), '2026-12-18T11:00:00Z');
    });

    test('pull asks only for changes since the last server time', () async {
      await h.sync.syncNow();
      h.server.serverTime = '2026-12-18T12:00:00Z';
      await h.sync.syncNow();
      expect(await h.db.getKv('last_pull'), '2026-12-18T12:00:00Z');
    });
  });

  test('visit photos taken offline are uploaded before the check-out op', () async {
    h.server.tables['visits']!['v1'] = {'id': 'v1', 'purpose': 'Delivery', 'photos': <String>[], 'deleted_at': null};
    await h.sync.syncNow();
    h.server.offline = true;
    await h.store.update('visits', 'v1', {'check_out_at': '2026-12-18T07:00:00Z', 'photos': <String>[], '_photos_local': ['/does/not/exist.jpg']});
    h.server.offline = false;
    final uploads = <String>[];
    final h2 = h; // same db, custom uploader
    final s2 = SyncServiceWithUploader.make(h2, (p) async {
      uploads.add(p);
      return '/api/files/t1/abc.jpg';
    });
    final r = await s2.syncNow(force: true);
    expect(r.pushed, 1);
    expect(uploads, ['/does/not/exist.jpg']);
    final sent = h.server.syncBatches.last.single['data'] as Map;
    expect(sent['photos'], ['/api/files/t1/abc.jpg']);
    expect(sent.containsKey('_photos_local'), isFalse);
    s2.dispose();
  });
}
