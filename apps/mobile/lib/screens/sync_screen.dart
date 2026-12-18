import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../core/format.dart';
import '../data/local_db.dart';
import '../data/local_store.dart';
import '../state/app_state.dart';
import '../sync/sync_service.dart';
import '../theme/dukaandesk_theme.dart';
import '../widgets/common.dart';

/// M06 Offline and sync: status, the changes waiting to sync (outbox),
/// what's stored on the phone, and "Sync now".
class SyncScreen extends StatefulWidget {
  const SyncScreen({super.key, this.embedded = false});
  final bool embedded;
  @override
  State<SyncScreen> createState() => _SyncScreenState();
}

class _SyncScreenState extends State<SyncScreen> {
  List<OutboxOp> ops = [];
  int contacts = 0;
  int products = 0;
  LocalStore? _store;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final st = context.read<LocalStore>();
    if (_store != st) {
      _store?.removeListener(_load);
      _store = st..addListener(_load);
      _load();
    }
  }

  @override
  void dispose() {
    _store?.removeListener(_load);
    super.dispose();
  }

  Future<void> _load() async {
    final db = _store!.db;
    final o = await db.ops();
    final c = await db.count('contacts');
    final p = await db.count('products');
    if (mounted) {
      setState(() {
        ops = o;
        contacts = c;
        products = p;
      });
    }
  }

  Future<void> _syncNow() async {
    final sync = context.read<SyncService>();
    final strings = context.read<AppState>().strings;
    final r = await sync.syncNow(force: true);
    if (!mounted) return;
    if (r.offline) {
      toast(context, strings.t('offline.no_internet'));
    } else if (r.error != null) {
      toast(context, r.error!);
    } else {
      toast(context, r.pushed > 0 ? strings.t('offline.synced_n', {'n': r.pushed}) : strings.t('offline.all_synced'));
    }
    _load();
  }

  @override
  Widget build(BuildContext context) {
    final s = context.s;
    final sync = context.watch<SyncService>();
    final app = context.watch<AppState>();
    final lang = s.lang;
    final online = sync.online;
    final last = sync.lastSync;
    String lastText;
    if (last == null) {
      lastText = s('offline.never');
    } else {
      final now = DateTime.now();
      final sameDay = last.year == now.year && last.month == now.month && last.day == now.day;
      lastText = '${sameDay ? s('common.today') : formatShortDate(last, lang)} ${formatClock(last, lang)}';
    }
    return Scaffold(
      appBar: AppBar(
        automaticallyImplyLeading: !widget.embedded,
        title: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Text(online ? s('offline.online_title') : s('offline.title')),
          Text(s('offline.everything'), style: const TextStyle(fontSize: 12, color: DD.muted)),
        ]),
      ),
      body: ListView(padding: const EdgeInsets.all(16), children: [
        Card(
          key: const Key('sync-status'),
          color: online ? DD.successTint : DD.warningTint,
          child: Padding(
            padding: const EdgeInsets.all(14),
            child: Row(children: [
              Icon(online ? Icons.cloud_done_outlined : Icons.cloud_off, color: online ? DD.success : DD.warningInk),
              const SizedBox(width: 12),
              Expanded(
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Text(online ? s('offline.online') : s('offline.no_internet'), style: const TextStyle(fontWeight: FontWeight.w700)),
                  Text(sync.sessionExpired || app.sessionExpired ? s('offline.session_expired') : s('offline.explain'), style: const TextStyle(fontSize: 12)),
                  if (sync.lastError != null && sync.lastError!.isNotEmpty)
                    Text(sync.lastError!, style: const TextStyle(fontSize: 12, color: DD.error)),
                ]),
              ),
            ]),
          ),
        ),
        const SizedBox(height: 14),
        SectionTitle(s('offline.waiting'), trailing: '${ops.length}'),
        if (ops.isEmpty) Padding(padding: const EdgeInsets.only(bottom: 8), child: Text(s('offline.all_synced'), key: const Key('all-synced'), style: const TextStyle(color: DD.muted))),
        for (final op in ops)
          Padding(
            padding: const EdgeInsets.only(bottom: 8),
            child: Card(
              key: Key('op-${op.seq}'),
              child: Padding(
                padding: const EdgeInsets.all(12),
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Row(children: [
                    Icon(op.failed ? Icons.error_outline : Icons.schedule, size: 18, color: op.failed ? DD.error : DD.warningInk),
                    const SizedBox(width: 8),
                    Expanded(child: Text(op.label.isEmpty ? '${op.entity} · ${op.action}' : op.label, style: const TextStyle(fontWeight: FontWeight.w600))),
                  ]),
                  Padding(
                    padding: const EdgeInsets.only(left: 26, top: 2),
                    child: Text(
                      [
                        s('offline.saved_at', {'time': formatClock(op.createdAt, lang)}),
                        if (op.failed) '${s('offline.failed')}: ${op.lastError ?? ''}',
                        if (!op.failed && op.attempts > 0) '×${op.attempts}',
                      ].join(' · '),
                      style: TextStyle(fontSize: 12, color: op.failed ? DD.error : DD.muted),
                    ),
                  ),
                  if (op.failed)
                    Row(mainAxisAlignment: MainAxisAlignment.end, children: [
                      TextButton(onPressed: () async {
                            await sync.discard(op);
                            _load();
                          }, child: Text(s('action.discard'))),
                      TextButton(onPressed: () async {
                            await sync.retry(op);
                            _load();
                          }, child: Text(s('action.retry'))),
                    ]),
                ]),
              ),
            ),
          ),
        const SizedBox(height: 10),
        SectionTitle(s('offline.ready')),
        Card(
          child: Column(children: [
            ListTile(dense: true, title: Text(s('offline.contacts')), trailing: Text('$contacts', key: const Key('count-contacts'), style: const TextStyle(fontWeight: FontWeight.w700))),
            const Divider(height: 1),
            ListTile(dense: true, title: Text(s('offline.products')), trailing: Text(s('offline.items', {'n': products}), style: const TextStyle(fontWeight: FontWeight.w700))),
            const Divider(height: 1),
            ListTile(dense: true, title: Text(s('offline.last_sync')), trailing: Text(lastText, style: const TextStyle(fontWeight: FontWeight.w700))),
          ]),
        ),
        const SizedBox(height: 16),
        FilledButton.icon(
          key: const Key('btn-sync-now'),
          onPressed: sync.syncing || !app.on('languages_offline') ? null : _syncNow,
          icon: sync.syncing ? const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2)) : const Icon(Icons.sync),
          label: Text(sync.syncing ? s('offline.syncing') : s('offline.try')),
        ),
        if (!app.on('languages_offline')) Padding(padding: const EdgeInsets.only(top: 12), child: FeatureOff('languages_offline')),
      ]),
    );
  }
}
