import 'dart:convert';
import 'dart:io';

import 'package:dukaandesk/core/api_client.dart';
import 'package:dukaandesk/core/i18n.dart';
import 'package:dukaandesk/core/token_store.dart';
import 'package:dukaandesk/data/local_db.dart';
import 'package:dukaandesk/data/local_store.dart';
import 'package:dukaandesk/state/app_state.dart';
import 'package:dukaandesk/sync/sync_service.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

const meUserId = 'user-rahul';

/// An in-memory stand-in for the Go API's sync endpoints (same rules: the
/// server makes its own ids, remembers each op_id's first result, and stores
/// failures too).
class FakeServer {
  bool offline = false;
  int fail5xx = 0; // next N requests to /api/sync answer 500
  bool loseNextSyncResponse = false; // apply ops, then drop the connection
  final Set<String> failOps = {}; // op_ids to reject (ok:false)
  final Map<String, Map<String, dynamic>> opResults = {};
  final Map<String, Map<String, Map<String, dynamic>>> tables = {for (final e in syncEntities) e: {}};
  final List<List<Map<String, dynamic>>> syncBatches = [];
  final List<String> requests = [];
  Map<String, dynamic> pullExtra = {};

  /// Extra endpoints for a test: 'POST /api/auth/login' -> handler.
  final Map<String, http.Response Function(http.Request)> routes = {};

  /// Replaces the whole /api/sync/pull answer (raw text) when set.
  String? pullBody;
  int _next = 1;
  String serverTime = '2026-12-18T10:00:00Z';
  Map<String, dynamic> flags = {
    'contacts': true, 'pipeline': true, 'followups': true, 'calls': true, 'field_visits': true, 'whatsapp': true,
    'payments': true, 'khata': true, 'languages_offline': true, 'voice_notes': true, 'card_scanner': true, 'catalogue': true,
  };
  List<Map<String, dynamic>> tasksToday = [];
  List<Map<String, dynamic>> dues = [];
  List<Map<String, dynamic>> inbox = [];

  String newId() => 'srv-${_next++}';

  Map<String, dynamic> me() => {
        'user': {'id': meUserId, 'name': 'Rahul Verma', 'email': 'rahul@gupta.demo', 'role': 'sales', 'language': 'en'},
        'tenant': {'id': 't1', 'name': 'Gupta Electronics', 'settings': {'upi_vpa': 'guptaelectronics@okaxis'}},
        'flags': flags,
        'permissions': {},
        'catalog': {'features': [], 'plans': []},
      };

  Future<http.Response> handle(http.Request req) async {
    requests.add('${req.method} ${req.url.path}');
    if (offline) throw http.ClientException('Network is unreachable', req.url);
    final path = req.url.path;
    final route = routes['${req.method} $path'];
    if (route != null) return route(req);
    Map<String, dynamic> body() => req.body.isEmpty ? {} : Map<String, dynamic>.from(jsonDecode(req.body) as Map);
    http.Response json(Object o, [int status = 200]) =>
        http.Response(jsonEncode(o), status, headers: {'content-type': 'application/json; charset=utf-8'});

    if (path == '/api/sync' && req.method == 'POST') {
      if (fail5xx > 0) {
        fail5xx--;
        return json({'error': 'internal', 'message': 'db down'}, 500);
      }
      final ops = [for (final o in body()['ops'] as List) Map<String, dynamic>.from(o as Map)];
      syncBatches.add(ops);
      final results = <Map<String, dynamic>>[];
      for (final op in ops) {
        final id = op['op_id'] as String;
        if (opResults.containsKey(id)) {
          results.add({...opResults[id]!, 'duplicate': true});
          continue;
        }
        Map<String, dynamic> res;
        if (failOps.contains(id)) {
          res = {'op_id': id, 'ok': false, 'error': 'due_at is required'};
        } else {
          res = _apply(op);
        }
        opResults[id] = res;
        results.add(res);
      }
      if (loseNextSyncResponse) {
        loseNextSyncResponse = false;
        throw http.ClientException('Connection reset by peer', req.url);
      }
      return json({'results': results, 'server_time': serverTime});
    }
    if (path == '/api/sync/pull') {
      if (pullBody != null) return http.Response(pullBody!, 200, headers: {'content-type': 'application/json; charset=utf-8'});
      final out = <String, dynamic>{'server_time': serverTime};
      for (final e in syncEntities) {
        out[e] = [...tables[e]!.values];
      }
      out.addAll(pullExtra);
      return json(out);
    }
    if (path == '/api/me') return json(me());
    if (path == '/api/tasks/today') return json(tasksToday);
    if (path == '/api/dues') return json(dues);
    if (path == '/api/inbox') return json(inbox);
    if (path == '/api/staff') return json([{'id': meUserId, 'name': 'Rahul Verma', 'target_paise': 50000000}]);
    if (path == '/api/pipelines') return json({'items': [], 'total': 0});
    if (path.startsWith('/api/i18n/')) {
      return json({'lang': path.split('/').last, 'strings': {'nav.today': path.endsWith('hi') ? 'आज' : 'Today'}});
    }
    if (path == '/api/files') return json({'url': '/api/files/t1/${newId()}.jpg'});
    return json({'error': 'not_found', 'message': 'Not found'}, 404);
  }

  Map<String, dynamic> _apply(Map<String, dynamic> op) {
    final entity = op['entity'] as String;
    final data = Map<String, dynamic>.from((op['data'] as Map?) ?? {});
    final id = op['op_id'];
    if (entity == 'notes') return {'op_id': id, 'ok': true, 'record': {'contact_id': data['contact_id']}};
    final t = tables[entity];
    if (t == null) return {'op_id': id, 'ok': false, 'error': 'unknown entity $entity'};
    switch (op['action']) {
      case 'create':
        if (entity == 'tasks' && data['due_at'] == null) return {'op_id': id, 'ok': false, 'error': 'due_at is required'};
        for (final v in data.values) {
          if (v is String && v.length == 36 && v.contains('-') && !t.containsKey(v)) {
            // a phone-made uuid the server never saw (contact_id of an unsynced contact)
            final known = tables.values.any((m) => m.containsKey(v));
            if (!known) return {'op_id': id, 'ok': false, 'error': 'no rows in result set'};
          }
        }
        final row = {...data, 'id': newId(), 'owner_id': meUserId, 'created_at': serverTime, 'updated_at': serverTime, 'deleted_at': null};
        t[row['id'] as String] = row;
        return {'op_id': id, 'ok': true, 'record': row};
      case 'update':
        final cur = t[op['id']];
        if (cur == null) return {'op_id': id, 'ok': false, 'error': 'no rows in result set'};
        cur.addAll(data);
        cur['updated_at'] = serverTime;
        return {'op_id': id, 'ok': true, 'record': cur};
      case 'delete':
        t.remove(op['id']);
        return {'op_id': id, 'ok': true, 'record': {'id': op['id']}};
    }
    return {'op_id': id, 'ok': false, 'error': 'unknown action'};
  }

  http.Client client() => MockClient(handle);
}

class Harness {
  Harness(this.server, this.db, this.api, this.store, this.sync, this.app);
  final FakeServer server;
  final LocalDb db;
  final ApiClient api;
  final LocalStore store;
  final SyncService sync;
  final AppState app;

  Future<void> close() async {
    await app.idle();
    await sync.halt();
    sync.dispose();
    await db.close();
  }
}

/// A fresh in-memory database + services against a FakeServer.
/// `noIsolate`: use for widget tests (DB work completes inside the fake clock).
Future<Harness> makeHarness({FakeServer? server, bool noIsolate = false, bool signedIn = true, String lang = 'en'}) async {
  sqfliteFfiInit();
  final srv = server ?? FakeServer();
  final factory = noIsolate ? databaseFactoryFfiNoIsolate : databaseFactoryFfi;
  final db = await LocalDb.open(factory: factory, path: inMemoryDatabasePath, singleInstance: false);
  final api = ApiClient(baseUrl: 'http://test.local', client: srv.client());
  final store = LocalStore(db);
  final sync = SyncService(store: store, api: api, autoRetry: false, backoff: (n) => Duration(seconds: n * 10));
  final prefs = MemoryPrefs()..m['lang'] = lang;
  final tokens = MemoryTokenStore(signedIn ? 'test-token' : null);
  final app = AppState(db: db, tokens: tokens, prefs: prefs, api: api, store: store, sync: sync, strings: AppStrings(cache: DbStringsCache(db)));
  if (signedIn) {
    await db.setJson('me', srv.me());
    db.currentUserId = meUserId;
  }
  return Harness(srv, db, api, store, sync, app);
}

/// Used where a test wants a real socket error type.
Never socketError() => throw const SocketException('down');

class SyncServiceBackoff {
  static Duration of(int n) => SyncService.defaultBackoff(n);
}

class SyncServiceWithUploader {
  static SyncService make(Harness h, FileUploader up) => SyncService(store: h.store, api: h.api, autoRetry: false, uploader: up);
}
