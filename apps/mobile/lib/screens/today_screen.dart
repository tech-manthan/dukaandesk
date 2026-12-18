import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../core/format.dart';
import '../core/money.dart';
import '../data/local_store.dart';
import '../state/app_state.dart';
import '../state/crm.dart';
import '../sync/sync_service.dart';
import '../theme/dukaandesk_theme.dart';
import '../widgets/common.dart';
import 'card_scan_screen.dart';
import 'collect_payment_screen.dart';
import 'contact_detail_screen.dart';
import 'chat_screen.dart';
import 'sync_screen.dart';
import 'visit_screen.dart';
import 'voice_note_screen.dart';

class TodayData {
  List<Map<String, dynamic>> tasks = [];
  int doneToday = 0;
  List<Map<String, dynamic>> visits = [];
  Map<String, dynamic>? openVisit;
  int callsToday = 0;
  List<Map<String, dynamic>> dues = [];
  List<Map<String, dynamic>> unreadChats = [];
  Map<String, Map<String, dynamic>> contacts = {};
  int wonPaise = 0;
  int targetPaise = 0;
}

/// M01 Today (and M09 when the language is Hindi): my follow-ups due/overdue,
/// today's visits, money to collect, unread chats, sync state, quick actions,
/// target progress.
class TodayScreen extends StatefulWidget {
  const TodayScreen({super.key});
  @override
  State<TodayScreen> createState() => _TodayScreenState();
}

class _TodayScreenState extends State<TodayScreen> {
  TodayData? data;
  LocalStore? _store;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final st = context.read<LocalStore>();
    if (_store != st) {
      _store?.removeListener(_reloadLocal);
      _store = st..addListener(_reloadLocal);
      _load(refresh: true);
    }
  }

  @override
  void dispose() {
    _store?.removeListener(_reloadLocal);
    super.dispose();
  }

  void _reloadLocal() => _load(refresh: false);

  bool _loading = false;
  Future<void> _load({required bool refresh}) async {
    if (_loading) return;
    _loading = true;
    try {
      final app = context.read<AppState>();
      final crm = context.read<Crm>();
      final d = TodayData();
      if (app.on('followups')) {
        d.tasks = await crm.myDueTasks(refresh: refresh);
        d.doneToday = await crm.tasksDoneToday();
      }
      if (app.on('field_visits')) {
        d.visits = await crm.todaysVisits();
        d.openVisit = await crm.openVisit();
      }
      if (app.on('calls')) {
        final now = DateTime.now();
        final start = DateTime(now.year, now.month, now.day);
        d.callsToday = (await app.store.list('calls',
                where: (c) => (parseTime(c['started_at'] ?? c['created_at'])?.isAfter(start) ?? false) && (c['user_id'] == app.userId || c['owner_id'] == app.userId || c['_local'] == true)))
            .length;
      }
      if (app.on('payments')) {
        d.dues = refresh ? await crm.dues() : _cachedDues(await app.db.getJson('dues'));
      }
      if (app.on('whatsapp')) {
        final chats = refresh ? await crm.inbox() : _cachedDues(await app.db.getJson('inbox'));
        d.unreadChats = chats.where((c) => ((c['unread'] as num?) ?? 0) > 0).toList();
      }
      for (final c in await app.store.list('contacts')) {
        d.contacts[c['id'].toString()] = c;
      }
      if (app.on('pipeline')) {
        final (won, target) = refresh ? await crm.monthTarget() : (data?.wonPaise ?? 0, data?.targetPaise ?? 0);
        d.wonPaise = won;
        d.targetPaise = target;
      }
      if (mounted) setState(() => data = d);
    } catch (e) {
      if (mounted) setState(() => data ??= TodayData());
    } finally {
      _loading = false;
    }
  }

  List<Map<String, dynamic>> _cachedDues(dynamic j) => j is List ? [for (final r in j) if (r is Map) Map<String, dynamic>.from(r)] : [];

  Future<void> _open(Widget page) async {
    await Navigator.of(context).push(MaterialPageRoute(builder: (_) => page));
    if (mounted) _load(refresh: false);
  }

  @override
  Widget build(BuildContext context) {
    final app = context.watch<AppState>();
    final s = context.s;
    final store = context.watch<LocalStore>();
    final sync = context.watch<SyncService>();
    final lang = s.lang;
    final now = DateTime.now();
    final greetKey = now.hour < 12 ? 'today.greet_morning' : (now.hour < 17 ? 'today.greet_afternoon' : 'today.greet_evening');
    final d = data;
    final branch = (app.tenant['name'] ?? '').toString();

    return Scaffold(
      appBar: AppBar(
        toolbarHeight: 68,
        titleSpacing: 16,
        title: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Text(s(greetKey, {'name': app.firstName}), style: Theme.of(context).textTheme.titleLarge?.copyWith(fontSize: 20, fontWeight: FontWeight.w600)),
          Text('${formatDayHeader(now, lang)}${branch.isEmpty ? '' : ' · $branch'}', style: const TextStyle(fontSize: 12, color: DD.muted)),
        ]),
        actions: [
          if (app.on('languages_offline'))
            Padding(
              padding: const EdgeInsets.only(right: 6),
              child: OutlinedButton(
                key: const Key('lang-toggle'),
                style: OutlinedButton.styleFrom(minimumSize: const Size(44, 34), shape: const StadiumBorder(), padding: const EdgeInsets.symmetric(horizontal: 10)),
                onPressed: () => app.setLanguage(lang == 'hi' ? 'en' : 'hi'),
                child: Text(lang == 'hi' ? 'English' : 'हिंदी', style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 12)),
              ),
            ),
          Padding(padding: const EdgeInsets.only(right: 16), child: Avatar(app.userName)),
        ],
      ),
      body: Column(children: [
        const OfflineBanner(),
        Expanded(
          child: d == null
              ? Center(child: Text(s('common.loading')))
              : RefreshIndicator(
                  onRefresh: () async {
                    if (app.on('languages_offline')) await sync.syncNow(force: true);
                    await _load(refresh: true);
                  },
                  child: ListView(padding: const EdgeInsets.all(16), children: _items(context, app, d, store, lang)),
                ),
        ),
      ]),
    );
  }

  List<Widget> _items(BuildContext context, AppState app, TodayData d, LocalStore store, String lang) {
    final s = context.s;
    final duesTotal = d.dues.fold<int>(0, (a, r) => a + ((r['due_paise'] as num?)?.toInt() ?? 0));
    final total = d.tasks.length + d.doneToday;
    final out = <Widget>[
      Row(children: [
        if (app.on('field_visits'))
          StatTile(key: const Key('stat-visits'), value: '${d.visits.length}', label: s('today.visits'), onTap: () => _open(const VisitScreen())),
        if (app.on('field_visits') && (app.on('calls') || app.on('payments'))) const SizedBox(width: 8),
        if (app.on('calls')) StatTile(key: const Key('stat-calls'), value: '${d.callsToday}', label: s('today.calls')),
        if (app.on('calls') && app.on('payments')) const SizedBox(width: 8),
        if (app.on('payments'))
          StatTile(key: const Key('stat-collect'), value: formatINRShort(duesTotal), label: s('today.collect'), onTap: () => _open(const CollectPaymentScreen())),
      ]),
      const SizedBox(height: 14),
      SectionTitle(s('today.your_day'), trailing: total == 0 ? null : s('today.left', {'n': d.tasks.length, 'total': total})),
    ];

    final dayStart = DateTime(DateTime.now().year, DateTime.now().month, DateTime.now().day);
    for (final t in d.tasks) {
      final due = parseTime(t['due_at']);
      final overdue = due != null && due.isBefore(dayStart);
      final c = d.contacts[t['contact_id']?.toString()];
      final name = (c?['name'] ?? t['contact_name'] ?? '').toString();
      final title = (t['title'] ?? '').toString();
      final sub = [if (name.isNotEmpty && !title.contains(name)) name, if (due != null) formatClock(due, lang)].join(' · ');
      out.add(Padding(
        padding: const EdgeInsets.only(bottom: 8),
        child: ItemTile(
          key: Key('task-${t['id']}'),
          icon: Icons.phone_outlined,
          iconColor: DD.teal,
          title: title,
          subtitle: sub,
          trailing: Pill(overdue ? s('today.overdue') : s('today.due'), tone: overdue ? PillTone.danger : PillTone.warning),
          onTap: () => _openTask(t, c),
        ),
      ));
    }

    if (d.openVisit != null) {
      final v = d.openVisit!;
      final c = d.contacts[v['contact_id']?.toString()];
      out.add(Padding(
        padding: const EdgeInsets.only(bottom: 8),
        child: ItemTile(
          icon: Icons.place_outlined,
          iconColor: DD.rani,
          title: s('today.at_x', {'name': c?['name'] ?? v['purpose'] ?? ''}),
          subtitle: [if (v['purpose'] != null) v['purpose'].toString(), if (parseTime(v['check_in_at']) != null) formatClock(parseTime(v['check_in_at'])!, lang)].join(' · '),
          trailing: Pill(s('visit.open'), tone: PillTone.teal),
          onTap: () => _open(VisitScreen(visitId: v['id'].toString())),
        ),
      ));
    } else if (app.on('field_visits')) {
      for (final v in d.visits.take(2)) {
        final c = d.contacts[v['contact_id']?.toString()];
        out.add(Padding(
          padding: const EdgeInsets.only(bottom: 8),
          child: ItemTile(
            icon: Icons.place_outlined,
            iconColor: DD.rani,
            title: s('today.visit_x', {'name': c?['name'] ?? v['purpose'] ?? ''}),
            subtitle: [if (v['purpose'] != null) v['purpose'].toString(), if (parseTime(v['check_in_at']) != null) formatClock(parseTime(v['check_in_at'])!, lang)].join(' · '),
            onTap: () => _open(VisitScreen(visitId: v['id'].toString())),
          ),
        ));
      }
    }

    if (app.on('payments') && d.dues.isNotEmpty) {
      final top = d.dues.first;
      final dueDate = top['due_date'] == null ? null : DateTime.tryParse(top['due_date'].toString());
      out.add(Padding(
        padding: const EdgeInsets.only(bottom: 8),
        child: ItemTile(
          key: const Key('due-top'),
          icon: Icons.currency_rupee,
          iconColor: DD.success,
          title: s('today.collect_x', {'amount': formatINR(top['due_paise'] as num? ?? 0, decimals: false)}),
          subtitle: [top['contact_name']?.toString() ?? '', if (dueDate != null) s('today.due_on', {'date': formatShortDate(dueDate, lang)})].join(' · '),
          onTap: () => _open(CollectPaymentScreen(documentId: top['id']?.toString())),
        ),
      ));
    }

    for (final c in d.unreadChats.take(2)) {
      out.add(Padding(
        padding: const EdgeInsets.only(bottom: 8),
        child: ItemTile(
          icon: Icons.chat_bubble_outline,
          iconColor: DD.success,
          title: s('today.reply_x', {'name': c['name'] ?? ''}),
          subtitle: [(c['last_body'] ?? '').toString(), s('today.unread', {'n': c['unread']})].where((x) => x.isNotEmpty).join(' · '),
          trailing: Pill('${c['unread']}', tone: PillTone.success),
          onTap: () => _open(ChatScreen(contactId: c['contact_id'].toString(), name: (c['name'] ?? '').toString())),
        ),
      ));
    }

    if (store.pendingCount > 0) {
      out.add(Padding(
        padding: const EdgeInsets.only(bottom: 8),
        child: ItemTile(
          key: const Key('pending-sync'),
          icon: Icons.sync,
          iconColor: DD.warningInk,
          title: s('offline.pending', {'n': store.pendingCount}),
          subtitle: s('today.saved_offline'),
          onTap: () => _open(const SyncScreen()),
        ),
      ));
    }

    if (d.tasks.isEmpty && d.visits.isEmpty && d.dues.isEmpty && d.unreadChats.isEmpty) {
      out.add(Padding(padding: const EdgeInsets.symmetric(vertical: 12), child: Text(s('today.nothing'), style: const TextStyle(color: DD.muted))));
    }

    if (app.on('pipeline') && d.targetPaise > 0) {
      final pct = (d.wonPaise / d.targetPaise).clamp(0.0, 1.0);
      out.add(Card(
        key: const Key('target'),
        child: Padding(
          padding: const EdgeInsets.all(12),
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Row(children: [
              Expanded(child: Text(s('today.target'), style: const TextStyle(fontWeight: FontWeight.w600))),
              Text('${(pct * 100).round()}%', style: const TextStyle(fontWeight: FontWeight.w700, color: DD.teal)),
            ]),
            const SizedBox(height: 8),
            ClipRRect(
              borderRadius: BorderRadius.circular(99),
              child: LinearProgressIndicator(value: pct, minHeight: 8, color: DD.teal, backgroundColor: DD.tealTint),
            ),
            const SizedBox(height: 6),
            Text(s('today.target_of', {'done': formatINRShort(d.wonPaise), 'target': formatINRShort(d.targetPaise)}), style: const TextStyle(fontSize: 12, color: DD.muted)),
          ]),
        ),
      ));
    }

    out.add(const SizedBox(height: 14));
    out.add(Row(children: [
      if (app.on('voice_notes'))
        Expanded(
          child: FilledButton.icon(
            key: const Key('qa-voice'),
            style: FilledButton.styleFrom(backgroundColor: DD.marigold, foregroundColor: DD.ink),
            onPressed: () => _open(const VoiceNoteScreen()),
            icon: const Icon(Icons.mic_none),
            label: Text(s('action.voice'), style: const TextStyle(fontWeight: FontWeight.w700)),
          ),
        ),
      if (app.on('voice_notes') && app.on('card_scanner')) const SizedBox(width: 8),
      if (app.on('card_scanner'))
        Expanded(
          child: OutlinedButton.icon(
            key: const Key('qa-scan'),
            style: OutlinedButton.styleFrom(foregroundColor: DD.ink, backgroundColor: Colors.white),
            onPressed: () => _open(const CardScanScreen()),
            icon: const Icon(Icons.photo_camera_outlined),
            label: Text(s('action.scan'), style: const TextStyle(fontWeight: FontWeight.w700)),
          ),
        ),
    ]));
    if (lang == 'hi') {
      out.add(Padding(
        padding: const EdgeInsets.only(top: 12),
        child: Text('${s('common.also_ready')}: मराठी, ગુજરાતી, தமிழ், বাংলা', textAlign: TextAlign.center, style: const TextStyle(fontSize: 12, color: DD.muted)),
      ));
    }
    return out;
  }

  void _openTask(Map<String, dynamic> t, Map<String, dynamic>? c) {
    final cid = t['contact_id']?.toString();
    if (cid != null && cid.isNotEmpty) {
      _open(ContactDetailScreen(contactId: cid, task: t));
    } else {
      showModalBottomSheet(
        context: context,
        builder: (ctx) => SafeArea(
          child: ListTile(
            leading: const Icon(Icons.check_circle_outline),
            title: Text(context.tr('action.mark_done')),
            subtitle: Text((t['title'] ?? '').toString()),
            onTap: () async {
              Navigator.pop(ctx);
              final r = await context.read<Crm>().markTaskDone(t);
              if (mounted) _load(refresh: false);
              if (r.queued && mounted) toast(context, context.tr('today.saved_offline'));
            },
          ),
        ),
      );
    }
  }
}
