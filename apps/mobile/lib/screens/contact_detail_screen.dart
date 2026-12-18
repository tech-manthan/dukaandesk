import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';
import 'package:url_launcher/url_launcher.dart';

import '../core/api_client.dart';
import '../core/format.dart';
import '../core/money.dart';
import '../data/local_store.dart';
import '../state/app_state.dart';
import '../state/crm.dart';
import '../theme/dukaandesk_theme.dart';
import '../widgets/common.dart';
import 'chat_screen.dart';
import 'collect_payment_screen.dart';
import 'khata_screen.dart';
import 'visit_screen.dart';
import 'voice_note_screen.dart';

/// M02 Lead detail + click to call + log the outcome.
class ContactDetailScreen extends StatefulWidget {
  const ContactDetailScreen({super.key, required this.contactId, this.task});
  final String contactId;
  final Map<String, dynamic>? task;
  @override
  State<ContactDetailScreen> createState() => _ContactDetailScreenState();
}

class _ContactDetailScreenState extends State<ContactDetailScreen> with WidgetsBindingObserver {
  Map<String, dynamic>? contact;
  Map<String, dynamic>? deal;
  List<Map<String, dynamic>> stages = [];
  bool loaded = false;

  // call state
  bool callOpen = false;
  Map<String, dynamic>? startedCall;
  DateTime? callStartedAt;
  int callSeconds = 0;
  String outcome = 'interested';
  String next = 'tomorrow';
  String? moveTo;
  final note = TextEditingController();
  bool saving = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _load();
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    note.dispose();
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed && callStartedAt != null && callSeconds == 0) {
      setState(() => callSeconds = DateTime.now().difference(callStartedAt!).inSeconds);
    }
  }

  Future<void> _load() async {
    final store = context.read<LocalStore>();
    final crm = context.read<Crm>();
    final api = context.read<AppState>().api;
    var c = await store.get('contacts', widget.contactId);
    if (c == null) {
      try {
        final res = await api.get('/contacts/${widget.contactId}');
        if (res is Map) {
          c = Map<String, dynamic>.from(res);
          await store.putServerRow('contacts', c);
        }
      } catch (_) {}
    }
    Map<String, dynamic>? dl;
    if (c != null) {
      final cid = c['id'];
      final deals = await store.list('deals',
          where: (d) => d['contact_id'] == cid && d['status'] == 'open',
          sort: (a, b) => (b['updated_at'] ?? '').toString().compareTo((a['updated_at'] ?? '').toString()));
      dl = deals.isEmpty ? null : deals.first;
    }
    final st = dl == null ? <Map<String, dynamic>>[] : await crm.stagesFor(dl['pipeline_id']?.toString());
    if (!mounted) return;
    setState(() {
      contact = c;
      deal = dl;
      stages = st;
      loaded = true;
    });
  }

  Future<void> _call() async {
    final c = contact!;
    if ((c['phone'] ?? '').toString().isEmpty) {
      toast(context, context.tr('contact.no_phone'));
      return;
    }
    final crm = context.read<Crm>();
    final r = await crm.startCall(c);
    setState(() {
      callOpen = true;
      startedCall = r.call;
      callStartedAt = DateTime.now();
      callSeconds = 0;
    });
    final uri = Uri.parse(r.tel);
    if (uri.scheme == 'tel') {
      try {
        await launchUrl(uri);
      } catch (_) {}
    }
  }

  DateTime? _nextTime() {
    final now = DateTime.now();
    switch (next) {
      case 'tomorrow':
        final t = now.add(const Duration(days: 1));
        return DateTime(t.year, t.month, t.day, 11);
      case 'monday':
        return nextWeekday(now, DateTime.monday);
      case 'week':
        final t = now.add(const Duration(days: 7));
        return DateTime(t.year, t.month, t.day, 11);
    }
    return null;
  }

  Future<void> _saveCall() async {
    setState(() => saving = true);
    final crm = context.read<Crm>();
    try {
      final secs = callSeconds > 0 ? callSeconds : (callStartedAt == null ? 0 : DateTime.now().difference(callStartedAt!).inSeconds);
      await crm.logCall(
        contact: contact!,
        startedCall: startedCall,
        outcome: outcome,
        notes: note.text.trim(),
        durationSec: secs,
        nextFollowUp: outcome == 'wrong_number' ? null : _nextTime(),
        deal: deal,
        moveToStage: moveTo,
      );
      if (widget.task != null && widget.task!['status'] == 'open') {
        await crm.markTaskDone(widget.task!);
      }
      if (!mounted) return;
      toast(context, context.tr('call.saved'));
      Navigator.of(context).pop();
    } catch (e) {
      if (mounted) toast(context, e is ApiException ? e.message : context.tr('error.generic'));
    } finally {
      if (mounted) setState(() => saving = false);
    }
  }

  Future<void> _open(Widget page) async {
    await Navigator.of(context).push(MaterialPageRoute(builder: (_) => page));
    if (mounted) _load();
  }

  @override
  Widget build(BuildContext context) {
    final s = context.s;
    final app = context.watch<AppState>();
    final c = contact;
    if (!loaded) return Scaffold(appBar: AppBar(), body: Center(child: Text(s('common.loading'))));
    if (c == null) return Scaffold(appBar: AppBar(), body: Center(child: Text(s('contact.not_found'))));
    final name = (c['name'] ?? '').toString();
    final type = (c['type'] ?? 'lead').toString();
    final score = (c['score'] as num?)?.toInt() ?? 0;
    final custom = (c['custom'] as Map?) ?? const {};
    final needs = (custom['interested_in'] ?? c['notes'] ?? '').toString();
    final budget = (c['budget_paise'] as num?) ?? (deal?['value_paise'] as num?);
    final stageName = deal == null ? null : (stages.firstWhere((x) => x['key'] == deal!['stage'], orElse: () => {'name': deal!['stage']})['name'] ?? '').toString();

    return Scaffold(
      appBar: AppBar(
        title: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Text(name, style: Theme.of(context).textTheme.titleLarge?.copyWith(fontSize: 18)),
          Text([s('contact.$type'), if ((c['city'] ?? '').toString().isNotEmpty) c['city']].join(' · '), style: const TextStyle(fontSize: 12, color: DD.muted)),
        ]),
      ),
      body: Column(children: [
        const OfflineBanner(),
        Expanded(
          child: ListView(padding: const EdgeInsets.all(16), children: [
            Card(
              child: Padding(
                padding: const EdgeInsets.all(14),
                child: Column(children: [
                  Row(children: [
                    Avatar(name, size: 48),
                    const SizedBox(width: 12),
                    Expanded(
                      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                        Text(name, style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 16)),
                        Text([c['phone'] ?? '', if (c['source'] != null) 'from ${c['source']}'].join(' · '), style: const TextStyle(fontSize: 12, color: DD.muted)),
                      ]),
                    ),
                    if (app.on('lead_scoring') && type == 'lead') Pill(s('contact.score', {'n': score}), tone: score >= 60 ? PillTone.danger : PillTone.neutral),
                    if (c['_local'] == true) ...[const SizedBox(width: 6), const Icon(Icons.cloud_upload_outlined, size: 18, color: DD.warningInk)],
                  ]),
                  const SizedBox(height: 12),
                  Row(children: [
                    if (app.on('calls'))
                      Expanded(
                        child: FilledButton.icon(key: const Key('btn-call'), onPressed: _call, icon: const Icon(Icons.call), label: Text(s('action.call'))),
                      ),
                    if (app.on('calls') && app.on('whatsapp')) const SizedBox(width: 8),
                    if (app.on('whatsapp'))
                      Expanded(
                        child: OutlinedButton.icon(
                          onPressed: c['_local'] == true ? null : () => _open(ChatScreen(contactId: c['id'].toString(), name: name)),
                          icon: const Icon(Icons.chat_bubble_outline, color: DD.success),
                          label: Text(s('action.whatsapp')),
                        ),
                      ),
                  ]),
                ]),
              ),
            ),
            const SizedBox(height: 10),
            Row(children: [
              _fact(s('contact.needs'), needs.isEmpty ? '—' : needs),
              const SizedBox(width: 8),
              _fact(s('contact.budget'), budget == null ? '—' : formatINR(budget, decimals: false)),
              const SizedBox(width: 8),
              _fact(s('contact.stage'), stageName ?? '—'),
            ]),
            if (callOpen) ..._callForm(context),
            const SizedBox(height: 14),
            Wrap(spacing: 8, runSpacing: 8, children: [
              if (app.on('voice_notes'))
                ActionChip(avatar: const Icon(Icons.mic_none, size: 18), label: Text(s('action.voice')), onPressed: () => _open(VoiceNoteScreen(contactId: c['id'].toString(), contactName: name))),
              if (app.on('field_visits'))
                ActionChip(avatar: const Icon(Icons.place_outlined, size: 18), label: Text(s('action.check_in')), onPressed: () => _open(VisitScreen(contactId: c['id'].toString()))),
              if (app.on('payments') && c['_local'] != true)
                ActionChip(avatar: const Icon(Icons.currency_rupee, size: 18), label: Text(s('action.collect')), onPressed: () => _open(CollectPaymentScreen(contactId: c['id'].toString()))),
              if (app.on('khata'))
                ActionChip(avatar: const Icon(Icons.menu_book_outlined, size: 18), label: Text(s('action.khata')), onPressed: () => _open(KhataScreen(contactId: c['id'].toString()))),
              if (widget.task != null && widget.task!['status'] == 'open')
                ActionChip(
                  avatar: const Icon(Icons.check_circle_outline, size: 18),
                  label: Text(s('action.mark_done')),
                  onPressed: () async {
                    await context.read<Crm>().markTaskDone(widget.task!);
                    if (context.mounted) Navigator.of(context).pop();
                  },
                ),
            ]),
          ]),
        ),
      ]),
    );
  }

  Widget _fact(String label, String value) => Expanded(
        child: Card(
          child: Padding(
            padding: const EdgeInsets.all(10),
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(label, style: const TextStyle(fontSize: 11, color: DD.muted)),
              Text(value, style: const TextStyle(fontWeight: FontWeight.w600, fontSize: 13), maxLines: 2, overflow: TextOverflow.ellipsis),
            ]),
          ),
        ),
      );

  List<Widget> _callForm(BuildContext context) {
    final s = context.s;
    String dur(int secs) => '${secs ~/ 60} min ${secs % 60} s';
    final outcomes = {'interested': s('call.interested'), 'call_back': s('call.call_back'), 'not_now': s('call.not_now'), 'wrong_number': s('call.wrong')};
    final nexts = {'tomorrow': s('call.tomorrow'), 'monday': s('call.monday'), 'week': s('call.week'), 'none': s('call.none')};
    return [
      const SizedBox(height: 14),
      Card(
        key: const Key('call-form'),
        child: Padding(
          padding: const EdgeInsets.all(14),
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text('${s('call.ended')}${callSeconds > 0 ? ' · ${dur(callSeconds)}' : ''}', style: const TextStyle(fontSize: 12, color: DD.muted)),
            const SizedBox(height: 6),
            Text(s('call.how'), style: Theme.of(context).textTheme.titleMedium),
            const SizedBox(height: 6),
            Wrap(spacing: 8, runSpacing: 4, children: [
              for (final e in outcomes.entries)
                ChoiceChip(label: Text(e.value), selected: outcome == e.key, onSelected: (_) => setState(() => outcome = e.key)),
            ]),
            const SizedBox(height: 10),
            TextField(controller: note, minLines: 2, maxLines: 4, maxLength: 1000, decoration: InputDecoration(labelText: s('call.note'))),
            Text(s('call.next'), style: const TextStyle(fontWeight: FontWeight.w600)),
            const SizedBox(height: 4),
            Wrap(spacing: 8, runSpacing: 4, children: [
              for (final e in nexts.entries)
                ChoiceChip(label: Text(e.value), selected: next == e.key, onSelected: (_) => setState(() => next = e.key)),
            ]),
            if (deal != null && stages.isNotEmpty) ...[
              const SizedBox(height: 10),
              Text(s('call.move_to'), style: const TextStyle(fontWeight: FontWeight.w600)),
              const SizedBox(height: 4),
              Wrap(spacing: 8, runSpacing: 4, children: [
                for (final st in stages.where((x) => x['key'] != deal!['stage']))
                  ChoiceChip(
                    label: Text((st['name'] ?? st['key']).toString()),
                    selected: moveTo == st['key'],
                    onSelected: (v) => setState(() => moveTo = v ? st['key']?.toString() : null),
                  ),
              ]),
            ],
            const SizedBox(height: 12),
            SizedBox(
              width: double.infinity,
              child: FilledButton(key: const Key('btn-save-call'), onPressed: saving ? null : _saveCall, child: Text(s('action.save'))),
            ),
          ]),
        ),
      ),
    ];
  }
}
