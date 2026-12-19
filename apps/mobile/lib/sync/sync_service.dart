import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math' as math;

import 'package:flutter/foundation.dart';
import 'package:path/path.dart' as p;

import '../core/api_client.dart';
import '../data/local_db.dart';
import '../data/local_store.dart';
import '../data/server_rows.dart';

export '../data/server_rows.dart';

class SyncResult {
  SyncResult({this.pushed = 0, this.failed = 0, this.pulled = 0, this.error, this.offline = false});
  int pushed;
  int failed;
  int pulled;
  String? error;
  bool offline;

  /// Queued changes dropped because another account made them.
  int dropped = 0;

  /// Rows in the pull answer that were refused (bad id, wrong shape, too big).
  int rejected = 0;
  @override
  String toString() =>
      'SyncResult(pushed: $pushed, failed: $failed, pulled: $pulled, offline: $offline, error: $error, dropped: $dropped, rejected: $rejected)';
}

bool _validServerTime(Object? v) => v is String && v.isNotEmpty && v.length <= 64 && DateTime.tryParse(v) != null;

/// Uploads a local file (visit photo) and returns its URL on the server.
typedef FileUploader = Future<String?> Function(String path);

/// Pushes the outbox to POST /api/sync, then pulls GET /api/sync/pull?since=.
///
/// * Ops go in order, in batches. An op that points at a record made offline
///   (a task for a new contact, or an edit of it) waits for the next batch, so
///   the server id is known and swapped in before it is sent (the server makes
///   its own ids; it doesn't keep the phone's).
/// * Resending is safe: the server remembers each op_id and answers with the
///   first result (`duplicate: true`).
/// * No connection / 5xx: ops stay queued and are retried with backoff.
/// * A per-op error (`ok: false`) is final for that op_id on the server, so the
///   op is marked failed; "Retry" queues it again under a new op_id.
class SyncService extends ChangeNotifier {
  SyncService({
    required this.store,
    required this.api,
    Stream<bool>? connectivity,
    this.batchSize = 50,
    this.autoRetry = true,
    Duration Function(int attempts)? backoff,
    FileUploader? uploader,
  }) : _backoff = backoff ?? defaultBackoff {
    _uploader = uploader ?? _uploadViaApi;
    if (connectivity != null) {
      _connSub = connectivity.listen((up) {
        final was = networkUp;
        networkUp = up;
        if (!up) reachable = false;
        notifyListeners();
        if (up && !was) syncNow(force: true);
      });
    }
  }

  final LocalStore store;
  final ApiClient api;
  final int batchSize;
  final bool autoRetry;
  final Duration Function(int attempts) _backoff;
  late final FileUploader _uploader;
  StreamSubscription<bool>? _connSub;
  Timer? _retryTimer;

  LocalDb get db => store.db;

  /// Phone has a network (connectivity_plus).
  bool networkUp = true;

  /// Last request to the server worked.
  bool reachable = true;

  bool get online => networkUp && reachable;
  bool syncing = false;
  DateTime? lastSync;
  String? lastError;

  /// Set when the server says the session is over (401).
  bool sessionExpired = false;

  Future<SyncResult>? _running;
  bool _halted = false;

  /// Stop syncing and wait for a sync in flight (sign-in as someone else, sign-out).
  Future<void> halt() async {
    _halted = true;
    _retryTimer?.cancel();
    final r = _running;
    if (r != null) {
      try {
        await r;
      } catch (_) {}
    }
  }

  void resume() => _halted = false;

  static Duration defaultBackoff(int attempts) {
    final secs = math.min(300, 2 * math.pow(2, math.max(0, attempts - 1)).toInt());
    return Duration(seconds: secs);
  }

  Future<void> loadState() async {
    final s = await db.getKv('last_sync');
    lastSync = s == null ? null : DateTime.tryParse(s);
    await store.refreshCounts();
    notifyListeners();
  }

  /// Push then pull. `force` ignores backoff (the "Sync now" button).
  Future<SyncResult> syncNow({bool force = false, bool pull = true}) {
    if (_halted) return Future.value(SyncResult());
    final r = _running;
    if (r != null) return r;
    final f = _run(force: force, pull: pull).whenComplete(() => _running = null);
    _running = f;
    return f;
  }

  Future<SyncResult> _run({required bool force, required bool pull}) async {
    final result = SyncResult();
    syncing = true;
    notifyListeners();
    try {
      await _pushAll(result, force: force);
      if (pull && !result.offline && result.error == null) {
        result.pulled = await pullChanges(result: result);
      }
      if (!result.offline && result.error == null) {
        reachable = true;
        lastSync = DateTime.now();
        await db.setKv('last_sync', lastSync!.toUtc().toIso8601String());
        lastError = null;
      } else {
        lastError = result.error;
      }
    } on NetworkException {
      result.offline = true;
      reachable = false;
    } on ApiException catch (e) {
      result.error = e.message;
      lastError = e.message;
      if (e.isAuth) sessionExpired = true;
    } catch (_) {
      // An answer of the wrong shape (or a local database error) must not take the app down.
      result.error = 'Sync stopped: the server sent an answer the app could not use.';
      lastError = result.error;
    } finally {
      syncing = false;
      await store.refreshCounts();
      store.changed();
      notifyListeners();
      _scheduleRetry();
    }
    return result;
  }

  void _scheduleRetry() {
    _retryTimer?.cancel();
    if (!autoRetry || sessionExpired || _halted) return;
    () async {
      final ops = await db.ops(status: 'pending');
      if (ops.isEmpty) return;
      final now = DateTime.now();
      var wait = const Duration(minutes: 5);
      for (final o in ops) {
        final at = o.nextAttemptAt;
        final d = at == null ? Duration.zero : at.difference(now);
        if (d < wait) wait = d;
      }
      if (wait < const Duration(seconds: 1)) wait = const Duration(seconds: 1);
      _retryTimer = Timer(wait, () => syncNow());
    }();
  }

  // ---- push ----

  Future<void> _pushAll(SyncResult result, {required bool force}) async {
    final uid = db.currentUserId;
    if (uid == null || uid.isEmpty) return; // nobody signed in: send nothing
    // Changes stamped with another account (or none) never go out under this session.
    result.dropped += await db.dropOpsNotOwnedBy(uid);
    final tried = <String>{}; // each op goes out at most once per run
    for (var round = 0; round < 1000; round++) {
      final sent = await _pushBatch(result, force: force, tried: tried);
      if (sent == 0 || result.offline || result.error != null) return;
    }
  }

  /// Sends one batch. Returns how many ops went out.
  Future<int> _pushBatch(SyncResult result, {required bool force, required Set<String> tried}) async {
    final now = DateTime.now().toUtc();
    final all = await db.ops();
    final pendingCreates = {for (final o in all) if (o.action == 'create' && o.recordId != null) o.recordId!};
    final ready = all
        .where((o) => !o.failed && !tried.contains(o.opId) && (force || o.nextAttemptAt == null || !o.nextAttemptAt!.isAfter(now)))
        .toList();
    if (ready.isEmpty) return 0;

    final idMap = await db.idMap();
    final batch = <OutboxOp>[];
    final createdHere = <String>{};
    for (final op in ready) {
      final refs = _referencedIds(op).where(pendingCreates.contains).toSet();
      if (op.action == 'create') refs.remove(op.recordId);
      if (refs.any(createdHere.contains)) break; // needs the server id first
      batch.add(op);
      if (op.action == 'create' && op.recordId != null) createdHere.add(op.recordId!);
      if (batch.length >= batchSize) break;
    }
    if (batch.isEmpty) return 0;

    // Upload photos taken offline before the op that uses them.
    for (var i = 0; i < batch.length; i++) {
      final op = batch[i];
      final local = op.data['_photos_local'];
      if (local is List && local.isNotEmpty) {
        try {
          final data = Map<String, dynamic>.from(op.data);
          final urls = [...((data['photos'] as List?) ?? const []).map((e) => e.toString())];
          for (final path in local.map((e) => e.toString())) {
            final url = await _uploader(path); // null: the file is gone, skip it
            if (url != null) urls.add(url);
          }
          data['photos'] = urls;
          data.remove('_photos_local');
          await db.updateOp(op.opId, data: data);
          batch[i] = OutboxOp(
              seq: op.seq, opId: op.opId, entity: op.entity, action: op.action, recordId: op.recordId, data: data,
              label: op.label, status: op.status, attempts: op.attempts, createdAt: op.createdAt);
        } on NetworkException {
          await _markRetry(batch);
          result.offline = true;
          reachable = false;
          return 0;
        }
      }
    }

    tried.addAll(batch.map((o) => o.opId));
    final wire = [for (final op in batch) _resolve(op, idMap)];
    dynamic res;
    try {
      res = await api.post('/sync', {'ops': wire});
    } on NetworkException {
      await _markRetry(batch);
      result.offline = true;
      reachable = false;
      return 0;
    } on ApiException catch (e) {
      if (e.isTransient) {
        await _markRetry(batch, error: e.message);
        result.error = e.message;
        return 0;
      }
      rethrow; // 401 / feature_off / bad request: stop syncing, keep ops
    }
    reachable = true;

    final results = <String, Map<String, dynamic>>{};
    final sentIds = {for (final o in batch) o.opId};
    if (res is Map && res['results'] is List) {
      for (final r in res['results'] as List) {
        if (r is Map && r['op_id'] is String && sentIds.contains(r['op_id'])) {
          results[r['op_id'] as String] = Map<String, dynamic>.from(r);
        }
      }
    }
    for (final op in batch) {
      final r = results[op.opId];
      if (r == null) {
        await _markRetry([op], error: 'No answer for this change');
        continue;
      }
      if (r['ok'] == true) {
        if (await _applyOk(op, r['record'], idMap)) {
          result.pushed++;
        } else {
          await db.updateOp(op.opId, status: 'failed', attempts: op.attempts + 1, lastError: 'The server sent an unexpected answer');
          result.failed++;
        }
      } else {
        final err = r['error'];
        final msg = err is String && err.isNotEmpty ? (err.length > 300 ? err.substring(0, 300) : err) : 'Failed';
        await db.updateOp(op.opId, status: 'failed', attempts: op.attempts + 1, lastError: msg);
        result.failed++;
      }
    }
    return batch.length;
  }

  Future<void> _markRetry(List<OutboxOp> ops, {String? error}) async {
    final now = DateTime.now();
    for (final op in ops) {
      final n = op.attempts + 1;
      await db.updateOp(op.opId, attempts: n, nextAttemptAt: now.add(_backoff(n)), lastError: error ?? 'Waiting for internet');
    }
  }

  Set<String> _referencedIds(OutboxOp op) {
    final out = <String>{};
    if (op.recordId != null) out.add(op.recordId!);
    void walk(dynamic v) {
      if (v is String) {
        out.add(v);
      } else if (v is List) {
        v.forEach(walk);
      } else if (v is Map) {
        v.values.forEach(walk);
      }
    }

    walk(op.data);
    return out;
  }

  Map<String, dynamic> _resolve(OutboxOp op, Map<String, String> idMap) {
    dynamic sub(dynamic v) {
      if (v is String) return idMap[v] ?? v;
      if (v is List) return v.map(sub).toList();
      if (v is Map) return v.map((k, x) => MapEntry(k, sub(x)));
      return v;
    }

    final w = op.toWire();
    if (w['id'] is String) w['id'] = idMap[w['id']] ?? w['id'];
    final data = Map<String, dynamic>.from(sub(w['data']) as Map)..removeWhere((k, _) => k.startsWith('_'));
    w['data'] = data;
    return w;
  }

  /// Stores what the server answered for a sent op. False when a create came back
  /// without a usable server id (the op is then kept as failed, not silently lost).
  Future<bool> _applyOk(OutboxOp op, dynamic record, Map<String, String> idMap) async {
    final tracked = syncEntities.contains(op.entity);
    final row = tracked ? cleanServerRow(record) : null;
    if (tracked && op.action == 'create' && op.recordId != null && row == null) return false;
    await db.removeOp(op.opId);
    if (!tracked) return true;
    switch (op.action) {
      case 'create':
        final localId = op.recordId;
        if (localId != null && row != null) {
          final serverId = row['id'] as String;
          final localRow = await db.getRow(op.entity, localId);
          if (localId != serverId) {
            await db.mapId(localId, serverId);
            await _swapId(localId, serverId);
            await db.deleteRow(op.entity, localId);
          }
          final pending = await db.pendingKeys();
          if (!pending.contains('${op.entity}:$serverId')) {
            await db.putRow(op.entity, row);
          } else {
            // Later edits are still queued: keep what the phone shows, under the server id.
            final merged = {...row, ...?localRow, 'id': serverId}..remove('_local');
            await db.putRow(op.entity, merged);
          }
        }
      case 'update':
        // Only the record this op changed; an answer naming another id is ignored.
        final target = op.recordId == null ? null : (idMap[op.recordId] ?? op.recordId);
        final pending = await db.pendingKeys();
        if (row != null && row['id'] == target && !pending.contains('${op.entity}:$target')) {
          await db.putRow(op.entity, row);
        }
      case 'delete':
        if (op.recordId != null) await db.deleteRow(op.entity, op.recordId!);
    }
    return true;
  }

  /// Point everything that still uses the local id at the server id.
  Future<void> _swapId(String localId, String serverId) async {
    for (final op in await db.ops()) {
      var changed = false;
      dynamic sub(dynamic v) {
        if (v == localId) {
          changed = true;
          return serverId;
        }
        if (v is List) return v.map(sub).toList();
        if (v is Map) return v.map((k, x) => MapEntry(k, sub(x)));
        return v;
      }

      final data = Map<String, dynamic>.from(sub(op.data) as Map);
      final rid = op.recordId == localId ? serverId : null;
      if (changed || rid != null) await db.updateOp(op.opId, data: data, recordId: rid);
    }
    // Rows that link to it (a task for a contact made offline). Values are swapped in
    // the decoded JSON, never by editing the text, so an id can't change the JSON's shape.
    final rows = await db.db.query('records', where: 'instr(data, ?) > 0', whereArgs: [localId]);
    for (final r in rows) {
      final entity = r['entity'] as String;
      final id = r['id'] as String;
      if (id == localId) continue;
      dynamic sub(dynamic v) {
        if (v == localId) return serverId;
        if (v is List) return v.map(sub).toList();
        if (v is Map) return v.map((k, x) => MapEntry(k, sub(x)));
        return v;
      }

      final dynamic decoded;
      try {
        decoded = jsonDecode(r['data'] as String);
      } catch (_) {
        continue;
      }
      await db.db.update('records', {'data': jsonEncode(sub(decoded))}, where: 'entity = ? and id = ?', whereArgs: [entity, id]);
    }
  }

  // ---- pull ----

  /// Merge server changes since the last pull. Rows with unsynced changes on
  /// the phone are left alone until their ops are through.
  ///
  /// Only the entities in [syncEntities] are read from the answer, each row goes
  /// through [cleanServerRow], and `server_time` must be a date: anything else in the
  /// answer is ignored, so it can't reach the outbox, id map or settings tables.
  Future<int> pullChanges({SyncResult? result}) async {
    final uid = db.currentUserId;
    if (uid == null || uid.isEmpty) return 0;
    final since = await db.getKv('last_pull') ?? '1970-01-01T00:00:00Z';
    final res = await api.get('/sync/pull', query: {'since': since});
    if (res is! Map) return 0;
    final pending = await db.pendingKeys();
    var n = 0;
    var rejected = 0;
    await db.db.transaction((tx) async {
      for (final entity in syncEntities) {
        final list = res[entity];
        if (list is! List) continue;
        for (final raw in list) {
          final row = cleanServerRow(raw);
          if (row == null) {
            rejected++;
            continue;
          }
          final id = row['id'] as String;
          if (pending.contains('$entity:$id')) continue;
          if (row['deleted_at'] != null) {
            await db.deleteRow(entity, id, tx: tx);
          } else {
            await db.putRow(entity, row, tx: tx);
          }
          n++;
        }
      }
    });
    result?.rejected += rejected;
    final st = res['server_time'];
    if (_validServerTime(st)) await db.setKv('last_pull', st as String);
    return n;
  }

  // ---- failed ops ----

  /// Queue a failed op again under a new op_id (the old one is final on the server).
  Future<void> retry(OutboxOp op) async {
    await db.updateOp(op.opId, newOpId: store.newId(), status: 'pending', attempts: 0, lastError: '', clearNext: true);
    await store.refreshCounts();
    if (online) unawaited(syncNow(force: true));
  }

  /// Drop a change. A record made offline that never reached the server is removed too.
  Future<void> discard(OutboxOp op) async {
    await db.removeOp(op.opId);
    if (op.action == 'create' && op.recordId != null) {
      final r = await db.getRow(op.entity, op.recordId!);
      if (r != null && r['_local'] == true) await db.deleteRow(op.entity, op.recordId!);
    }
    await store.refreshCounts();
    store.changed();
    notifyListeners();
  }

  Future<String?> _uploadViaApi(String path) async {
    final f = File(path);
    if (!await f.exists()) return null;
    final bytes = await f.readAsBytes();
    var name = p.basename(path);
    if (!name.contains('.')) name = '$name.jpg';
    final res = await api.post('/files', {'name': name, 'base64': base64Encode(bytes)});
    if (res is Map) return (res['url'] ?? res['location'])?.toString();
    return null;
  }

  @override
  void dispose() {
    _retryTimer?.cancel();
    _connSub?.cancel();
    super.dispose();
  }
}
