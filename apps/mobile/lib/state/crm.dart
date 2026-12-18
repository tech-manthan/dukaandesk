import 'dart:async';
import 'dart:convert';
import 'dart:io';

import '../core/api_client.dart';
import 'app_state.dart';

/// What a screen gets back from a write: done on the server, or saved on the
/// phone for the next sync.
class WriteOutcome {
  WriteOutcome(this.row, {this.queued = false, this.extra});
  final Map<String, dynamic> row;
  final bool queued;
  final Map<String, dynamic>? extra;
}

DateTime? parseTime(dynamic v) => v == null ? null : DateTime.tryParse(v.toString())?.toLocal();

/// Business actions. Sync entities are written through the local store +
/// outbox; endpoints that only make sense online (click to call, UPI link,
/// card OCR, voice transcription, WhatsApp) call the API and fall back to an
/// offline-safe alternative where there is one.
class Crm {
  Crm(this.app);
  final AppState app;

  ApiClient get api => app.api;

  void _kick() {
    if (app.sync.online && app.on('languages_offline')) unawaited(app.sync.syncNow(force: true));
  }

  // ---------- contacts / leads ----------

  Future<Map<String, dynamic>> addContact(Map<String, dynamic> data) async {
    final row = await app.store.create('contacts', data, label: 'New ${data['type'] ?? 'lead'} · ${data['name']}');
    _kick();
    return row;
  }

  Future<void> updateContact(String id, Map<String, dynamic> patch, String name) async {
    await app.store.update('contacts', id, patch, label: 'Edit · $name');
    _kick();
  }

  // ---------- tasks ----------

  bool _mine(Map<String, dynamic> t) {
    final me = app.userId;
    final a = t['assignee_id'];
    return a == me || (a == null && t['owner_id'] == me) || t['_local'] == true;
  }

  /// Open follow-ups due today or earlier for me. Refreshes from /tasks/today
  /// when online (it includes tasks someone else made and assigned to me).
  Future<List<Map<String, dynamic>>> myDueTasks({bool refresh = true}) async {
    if (refresh && app.on('followups')) {
      try {
        final res = await api.get('/tasks/today');
        await app.store.putServerRows('tasks', itemsOf(res));
      } on NetworkException {
        // offline: the phone's copy
      } on ApiException {
        // feature off etc.
      }
    }
    final end = DateTime.now();
    final endOfDay = DateTime(end.year, end.month, end.day).add(const Duration(days: 1));
    final rows = await app.store.list('tasks',
        where: (t) =>
            t['status'] == 'open' && _mine(t) && (parseTime(t['due_at'])?.isBefore(endOfDay) ?? false),
        sort: (a, b) => (a['due_at'] ?? '').toString().compareTo((b['due_at'] ?? '').toString()));
    return rows;
  }

  Future<int> tasksDoneToday() async {
    final now = DateTime.now();
    final start = DateTime(now.year, now.month, now.day);
    final rows = await app.store.list('tasks', where: (t) {
      if (t['status'] != 'done' || !_mine(t)) return false;
      final at = parseTime(t['completed_at'] ?? t['updated_at']);
      return at != null && !at.isBefore(start);
    });
    return rows.length;
  }

  Future<Map<String, dynamic>> addTask({required String title, required DateTime dueAt, String? contactId, String? dealId, String? notes}) async {
    final row = await app.store.create(
        'tasks',
        {
          'title': title,
          'due_at': dueAt.toUtc().toIso8601String(),
          'contact_id': ?contactId,
          'deal_id': ?dealId,
          'notes': ?notes,
          'assignee_id': app.userId,
          'status': 'open',
        },
        label: 'Follow-up · $title');
    _kick();
    return row;
  }

  Future<WriteOutcome> markTaskDone(Map<String, dynamic> task) async {
    final id = task['id'].toString();
    final local = {...task, 'status': 'done', 'completed_at': DateTime.now().toUtc().toIso8601String()}..remove('_local');
    if (task['_local'] != true && app.sync.online) {
      try {
        final res = await api.post('/tasks/$id/done');
        if (res is Map) {
          await app.store.putServerRow('tasks', Map<String, dynamic>.from(res));
          return WriteOutcome(Map<String, dynamic>.from(res));
        }
      } on NetworkException {
        // fall through to the outbox
      }
    }
    final row = await app.store.update('tasks', id, {'status': 'done'}, label: 'Done · ${task['title']}');
    _kick();
    return WriteOutcome({...local, ...row}, queued: true);
  }

  // ---------- calls (M02) ----------

  /// POST /contacts/{id}/call when online: gives the tel: link and starts a call
  /// log. Offline: dial the saved number; the call is logged when saved.
  Future<({String tel, Map<String, dynamic>? call})> startCall(Map<String, dynamic> contact) async {
    final phone = (contact['phone'] ?? '').toString();
    if (contact['_local'] != true && app.sync.online && app.on('calls')) {
      try {
        final res = await api.post('/contacts/${contact['id']}/call');
        if (res is Map) {
          final call = res['call'] is Map ? Map<String, dynamic>.from(res['call'] as Map) : null;
          if (call != null) await app.store.putServerRow('calls', call);
          return (tel: (res['tel'] ?? 'tel:$phone').toString(), call: call);
        }
      } on NetworkException {
        // dial anyway
      }
    }
    return (tel: 'tel:${phone.replaceAll(RegExp(r'[^\d+]'), '')}', call: null);
  }

  /// Save how the call went (calls entity through the outbox), plus the next
  /// follow-up task and a deal stage move.
  Future<void> logCall({
    required Map<String, dynamic> contact,
    Map<String, dynamic>? startedCall,
    required String outcome,
    String notes = '',
    int durationSec = 0,
    DateTime? nextFollowUp,
    Map<String, dynamic>? deal,
    String? moveToStage,
  }) async {
    final name = contact['name'];
    final data = {'outcome': outcome, 'notes': notes, 'duration_sec': durationSec};
    if (startedCall != null && startedCall['id'] != null) {
      await app.store.update('calls', startedCall['id'].toString(), data, label: 'Call · $name · $outcome');
    } else {
      await app.store.create(
          'calls',
          {
            ...data,
            'contact_id': contact['id'],
            'direction': 'out',
            'user_id': app.userId,
            'started_at': DateTime.now().toUtc().toIso8601String(),
          },
          label: 'Call · $name · $outcome');
    }
    if (nextFollowUp != null) {
      await app.store.create(
          'tasks',
          {
            'title': 'Call $name',
            'due_at': nextFollowUp.toUtc().toIso8601String(),
            'contact_id': contact['id'],
            'deal_id': ?deal?['id'],
            'assignee_id': app.userId,
            'status': 'open',
            if (notes.isNotEmpty) 'notes': notes,
          },
          label: 'Follow-up · $name');
    }
    if (deal != null && moveToStage != null && moveToStage != deal['stage']) {
      final status = moveToStage == 'won' ? 'won' : (moveToStage == 'lost' ? 'lost' : null);
      await app.store.update('deals', deal['id'].toString(), {'stage': moveToStage, 'status': ?status},
          label: 'Deal · ${deal['title']} → $moveToStage');
    }
    _kick();
  }

  // ---------- field visits (M03) ----------

  Future<Map<String, dynamic>?> openVisit() async {
    final rows = await app.store.list('visits',
        where: (v) => v['check_out_at'] == null && v['check_in_at'] != null && (v['user_id'] == app.userId || v['owner_id'] == app.userId || v['_local'] == true),
        sort: (a, b) => (b['check_in_at'] ?? '').toString().compareTo((a['check_in_at'] ?? '').toString()));
    return rows.isEmpty ? null : rows.first;
  }

  Future<List<Map<String, dynamic>>> todaysVisits() async {
    final now = DateTime.now();
    final start = DateTime(now.year, now.month, now.day);
    return app.store.list('visits',
        where: (v) => (parseTime(v['check_in_at'])?.isAfter(start) ?? false) && (v['user_id'] == app.userId || v['owner_id'] == app.userId || v['_local'] == true),
        sort: (a, b) => (b['check_in_at'] ?? '').toString().compareTo((a['check_in_at'] ?? '').toString()));
  }

  /// POST /visits/checkin when online; otherwise a visit create in the outbox.
  Future<WriteOutcome> checkIn({String? contactId, String? purpose, double? lat, double? lng}) async {
    final body = {
      'contact_id': ?contactId,
      if (purpose != null && purpose.isNotEmpty) 'purpose': purpose,
      'check_in_lat': ?lat,
      'check_in_lng': ?lng,
    };
    final contactIsLocal = contactId != null && (await app.store.get('contacts', contactId))?['_local'] == true;
    if (app.sync.online && !contactIsLocal) {
      try {
        final res = await api.post('/visits/checkin', body);
        if (res is Map) {
          final row = Map<String, dynamic>.from(res);
          await app.store.putServerRow('visits', row);
          return WriteOutcome(row);
        }
      } on NetworkException {
        // queue it
      }
    }
    final row = await app.store.create(
        'visits', {...body, 'user_id': app.userId, 'check_in_at': DateTime.now().toUtc().toIso8601String()},
        label: 'Visit check-in${purpose == null || purpose.isEmpty ? '' : ' · $purpose'}');
    _kick();
    return WriteOutcome(row, queued: true);
  }

  /// Photos are uploaded first (POST /files), then POST /visits/{id}/checkout.
  /// Offline (or a visit made offline): an update op carries the photo paths and
  /// the sync service uploads them before sending it.
  Future<WriteOutcome> checkOut(Map<String, dynamic> visit, {String notes = '', List<String> photoPaths = const []}) async {
    final id = visit['id'].toString();
    final existing = [...((visit['photos'] as List?) ?? const []).map((e) => e.toString())];
    if (visit['_local'] != true && app.sync.online) {
      try {
        final urls = <String>[...existing];
        for (final p in photoPaths) {
          final u = await uploadFile(p);
          if (u != null) urls.add(u);
        }
        final res = await api.post('/visits/$id/checkout', {'notes': notes, if (urls.isNotEmpty) 'photos': urls});
        if (res is Map) {
          final row = Map<String, dynamic>.from(res);
          await app.store.putServerRow('visits', row);
          return WriteOutcome(row);
        }
      } on NetworkException {
        // queue it
      }
    }
    final row = await app.store.update(
        'visits',
        id,
        {
          'check_out_at': DateTime.now().toUtc().toIso8601String(),
          'notes': notes,
          if (existing.isNotEmpty || photoPaths.isNotEmpty) 'photos': existing,
          if (photoPaths.isNotEmpty) '_photos_local': photoPaths,
        },
        label: 'Visit check-out${photoPaths.isEmpty ? '' : ' · ${photoPaths.length} photo(s)'}');
    _kick();
    return WriteOutcome(row, queued: true);
  }

  Future<String?> uploadFile(String path) async {
    final f = File(path);
    if (!await f.exists()) return null;
    final bytes = await f.readAsBytes();
    var name = path.split(Platform.pathSeparator).last;
    if (!name.contains('.')) name = '$name.jpg';
    final res = await api.post('/files', {'name': name, 'base64': base64Encode(bytes)});
    return res is Map ? (res['url'] ?? res['location'])?.toString() : null;
  }

  // ---------- voice notes (M04) ----------

  /// Online: POST /voice-notes (audio + transcript_hint). Offline: the typed
  /// text becomes a note on the contact via the outbox ("notes" entity).
  Future<Map<String, dynamic>> voiceNote({String? audioPath, String? mime, String text = '', String? contactId}) async {
    if (app.sync.online) {
      try {
        String? b64;
        if (audioPath != null) {
          final f = File(audioPath);
          if (await f.exists()) b64 = base64Encode(await f.readAsBytes());
        }
        final cid = contactId == null ? null : await app.store.resolveId(contactId);
        final cidOk = cid != null && (await app.store.get('contacts', cid))?['_local'] != true;
        final res = await api.post('/voice-notes', {
          'audio_base64': ?b64,
          if (b64 != null) 'mime': mime ?? 'audio/mp4',
          if (text.trim().isNotEmpty) 'transcript_hint': text.trim(),
          if (cidOk) 'contact_id': cid,
          'language': app.strings.lang,
        });
        final out = res is Map ? Map<String, dynamic>.from(res) : <String, dynamic>{};
        if (out['task'] is Map) await app.store.putServerRow('tasks', Map<String, dynamic>.from(out['task'] as Map));
        if (out['contact'] is Map) await app.store.putServerRow('contacts', Map<String, dynamic>.from(out['contact'] as Map));
        return out;
      } on NetworkException {
        // fall back below
      }
    }
    if (text.trim().isEmpty || contactId == null) {
      throw ApiException(0, 'offline', app.strings.t(text.trim().isEmpty ? 'voice.offline' : 'voice.need_contact_offline'));
    }
    await app.store.queue('notes', 'create', {'contact_id': contactId, 'body': text.trim()}, label: 'Note · ${text.trim()}');
    _kick();
    return {'transcript': text.trim(), 'note': 'queued', 'queued': true};
  }

  // ---------- card scanner (M05) ----------

  Future<Map<String, dynamic>> scanCard(String imagePath) async {
    final bytes = await File(imagePath).readAsBytes();
    final lower = imagePath.toLowerCase();
    final mime = lower.endsWith('.png') ? 'image/png' : 'image/jpeg';
    final res = await api.post('/card-scan', {'image_base64': base64Encode(bytes), 'mime': mime, 'preview': true});
    return res is Map ? Map<String, dynamic>.from(res) : {};
  }

  // ---------- WhatsApp (M07) ----------

  Future<List<Map<String, dynamic>>> messages(String contactId) async {
    final key = 'msgs:$contactId';
    try {
      final res = await api.get('/contacts/$contactId/messages');
      final rows = itemsOf(res);
      await app.db.setJson(key, rows);
      return rows;
    } on NetworkException {
      final cached = await app.db.getJson(key);
      return cached is List ? [for (final r in cached) if (r is Map) Map<String, dynamic>.from(r)] : [];
    }
  }

  Future<Map<String, dynamic>> sendMessage(String contactId, String body) async {
    final res = await api.post('/contacts/$contactId/messages', {'body': body});
    return res is Map ? Map<String, dynamic>.from(res) : {};
  }

  Future<List<Map<String, dynamic>>> inbox() async {
    try {
      final rows = itemsOf(await api.get('/inbox'));
      await app.db.setJson('inbox', rows);
      return rows;
    } on NetworkException {
      final cached = await app.db.getJson('inbox');
      return cached is List ? [for (final r in cached) if (r is Map) Map<String, dynamic>.from(r)] : [];
    }
  }

  Future<String?> aiReply(String contactId) async {
    final res = await api.post('/ai/reply', {'contact_id': contactId, 'language': app.strings.lang});
    return res is Map ? res['text']?.toString() : null;
  }

  // ---------- money (M08) ----------

  Future<List<Map<String, dynamic>>> dues() async {
    try {
      final rows = itemsOf(await api.get('/dues'));
      await app.db.setJson('dues', rows);
      return rows;
    } on NetworkException {
      final cached = await app.db.getJson('dues');
      return cached is List ? [for (final r in cached) if (r is Map) Map<String, dynamic>.from(r)] : [];
    }
  }

  Future<Map<String, dynamic>> paymentLink(String documentId) async {
    final res = await api.post('/documents/$documentId/payment-link');
    return res is Map ? Map<String, dynamic>.from(res) : {};
  }

  /// Cash/cheque against an invoice (POST /payments). The reference makes a
  /// resend after a dropped connection fail instead of paying twice.
  Future<Map<String, dynamic>> recordPayment({required String documentId, required int amountPaise, required String method, String? reference}) async {
    final res = await api.post('/payments', {
      'document_id': documentId,
      'amount_paise': amountPaise,
      'method': method,
      'reference': reference ?? app.store.newId(),
    });
    return res is Map ? Map<String, dynamic>.from(res) : {};
  }

  // ---------- khata ----------

  Future<Map<String, dynamic>> addKhata({required String contactId, required String kind, required int amountPaise, String note = '', String contactName = ''}) async {
    final today = DateTime.now();
    final d = '${today.year.toString().padLeft(4, '0')}-${today.month.toString().padLeft(2, '0')}-${today.day.toString().padLeft(2, '0')}';
    final row = await app.store.create(
        'khata',
        {'contact_id': contactId, 'kind': kind, 'amount_paise': amountPaise, if (note.isNotEmpty) 'note': note, 'entry_date': d},
        label: 'Khata · $contactName · ${kind == 'gave' ? 'gave' : 'got'} ${(amountPaise / 100).toStringAsFixed(0)}');
    _kick();
    return row;
  }

  /// Balance from the phone's khata copy: positive = they owe you.
  Future<int> khataBalance(String contactId) async {
    final rows = await app.store.list('khata', where: (k) => k['contact_id'] == contactId);
    var bal = 0;
    for (final k in rows) {
      final a = (k['amount_paise'] as num?)?.toInt() ?? 0;
      bal += k['kind'] == 'gave' ? a : -a;
    }
    return bal;
  }

  // ---------- target ----------

  /// (won this month, target) in paise. Target from GET /staff (cached).
  Future<(int, int)> monthTarget() async {
    var target = 0;
    try {
      final staff = itemsOf(await api.get('/staff'));
      final mine = staff.where((s) => s['id'] == app.userId).toList();
      target = mine.isEmpty ? 0 : ((mine.first['target_paise'] as num?)?.toInt() ?? 0);
      await app.db.setKv('target_paise', '$target');
    } catch (_) {
      target = int.tryParse(await app.db.getKv('target_paise') ?? '') ?? 0;
    }
    final now = DateTime.now();
    final start = DateTime(now.year, now.month);
    final won = await app.store.list('deals',
        where: (d) => d['status'] == 'won' && d['owner_id'] == app.userId && (parseTime(d['closed_at'] ?? d['updated_at'])?.isAfter(start) ?? false));
    final sum = won.fold<int>(0, (a, d) => a + ((d['value_paise'] as num?)?.toInt() ?? 0));
    return (sum, target);
  }

  // ---------- pipelines ----------

  Future<List<Map<String, dynamic>>> stagesFor(String? pipelineId) async {
    List<Map<String, dynamic>> pipes = [];
    try {
      pipes = itemsOf(await api.get('/pipelines'));
      await app.db.setJson('pipelines', pipes);
    } catch (_) {
      final c = await app.db.getJson('pipelines');
      if (c is List) pipes = [for (final r in c) if (r is Map) Map<String, dynamic>.from(r)];
    }
    for (final p in pipes) {
      if (pipelineId == null || p['id'] == pipelineId) {
        final st = p['stages'];
        if (st is List) return [for (final s in st) if (s is Map) Map<String, dynamic>.from(s)];
      }
    }
    return [];
  }
}
