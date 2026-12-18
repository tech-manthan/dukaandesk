import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../core/format.dart';
import '../core/money.dart';
import '../data/local_store.dart';
import '../state/crm.dart';
import '../theme/dukaandesk_theme.dart';
import '../widgets/common.dart';
import 'contacts_screen.dart';

/// Khata quick entry: "you gave" (udhaar) / "you got" (payment), saved on the
/// phone and synced. Balance is worked out from the phone's khata copy.
class KhataScreen extends StatefulWidget {
  const KhataScreen({super.key, this.contactId});
  final String? contactId;
  @override
  State<KhataScreen> createState() => _KhataScreenState();
}

class _KhataScreenState extends State<KhataScreen> {
  Map<String, dynamic>? contact;
  String kind = 'gave';
  final amount = TextEditingController();
  final note = TextEditingController();
  int balance = 0;
  List<Map<String, dynamic>> entries = [];
  bool saving = false;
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
    amount.dispose();
    note.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    final store = _store!;
    final crm = context.read<Crm>();
    final cid = contact?['id']?.toString() ?? widget.contactId;
    final c = cid == null ? null : await store.get('contacts', cid);
    final e = await store.list('khata',
        where: c == null ? null : (k) => k['contact_id'] == c['id'],
        sort: (a, b) => (b['created_at'] ?? '').toString().compareTo((a['created_at'] ?? '').toString()));
    final bal = c == null ? 0 : await crm.khataBalance(c['id'].toString());
    if (!mounted) return;
    setState(() {
      contact = c;
      entries = e.take(30).toList();
      balance = bal;
    });
  }

  Future<void> _pick() async {
    final c = await pickContact(context);
    if (c != null) {
      contact = c;
      _load();
    }
  }

  Future<void> _save() async {
    final s = context.read<LocalStore>();
    final crm = context.read<Crm>();
    final p = parseRupeesToPaise(amount.text);
    if (contact == null) {
      _pick();
      return;
    }
    if (p == null) {
      toast(context, context.tr('khata.amount'));
      return;
    }
    setState(() => saving = true);
    await crm.addKhata(contactId: contact!['id'].toString(), kind: kind, amountPaise: p, note: note.text.trim(), contactName: (contact!['name'] ?? '').toString());
    amount.clear();
    note.clear();
    await s.refreshCounts();
    if (!mounted) return;
    setState(() => saving = false);
    toast(context, context.tr('khata.saved'));
    _load();
  }

  @override
  Widget build(BuildContext context) {
    final s = context.s;
    return Scaffold(
      appBar: AppBar(title: Text(s('nav.khata'))),
      body: Gate(
        flag: 'khata',
        child: Column(children: [
          const OfflineBanner(),
          Expanded(
            child: ListView(padding: const EdgeInsets.all(16), children: [
              Card(
                child: ListTile(
                  key: const Key('khata-contact'),
                  leading: contact == null ? const Icon(Icons.person_search_outlined) : Avatar((contact!['name'] ?? '').toString()),
                  title: Text(contact == null ? s('khata.pick_customer') : contactLabel(contact)),
                  subtitle: contact == null
                      ? null
                      : Text(balance >= 0 ? s('khata.owes', {'name': contact!['name'], 'amount': formatINR(balance)}) : '${s('khata.balance')}: ${formatINR(balance)}',
                          style: TextStyle(color: balance > 0 ? DD.error : DD.success, fontWeight: FontWeight.w600)),
                  trailing: const Icon(Icons.chevron_right),
                  onTap: _pick,
                ),
              ),
              const SizedBox(height: 12),
              SegmentedButton<String>(
                segments: [
                  ButtonSegment(value: 'gave', label: Text(s('khata.gave')), icon: const Icon(Icons.arrow_upward, color: DD.error)),
                  ButtonSegment(value: 'got', label: Text(s('khata.got')), icon: const Icon(Icons.arrow_downward, color: DD.success)),
                ],
                selected: {kind},
                onSelectionChanged: (v) => setState(() => kind = v.first),
              ),
              const SizedBox(height: 12),
              TextField(
                key: const Key('khata-amount'),
                controller: amount,
                keyboardType: const TextInputType.numberWithOptions(decimal: true),
                style: const TextStyle(fontSize: 22, fontWeight: FontWeight.w700),
                decoration: InputDecoration(labelText: s('khata.amount'), prefixText: '₹ '),
              ),
              const SizedBox(height: 10),
              TextField(controller: note, maxLength: 200, decoration: InputDecoration(labelText: s('khata.note'))),
              FilledButton(key: const Key('btn-khata-save'), onPressed: saving ? null : _save, child: Text(s('action.save'))),
              const SizedBox(height: 18),
              SectionTitle(s('khata.recent')),
              for (final e in entries)
                Padding(
                  padding: const EdgeInsets.only(bottom: 6),
                  child: ItemTile(
                    icon: e['kind'] == 'gave' ? Icons.arrow_upward : Icons.arrow_downward,
                    iconColor: e['kind'] == 'gave' ? DD.error : DD.success,
                    title: '${e['kind'] == 'gave' ? s('khata.gave') : s('khata.got')} ${formatINR(e['amount_paise'] as num? ?? 0)}',
                    subtitle: [
                      (e['note'] ?? '').toString(),
                      if (e['entry_date'] != null && DateTime.tryParse(e['entry_date'].toString()) != null) formatShortDate(DateTime.parse(e['entry_date'].toString()), s.lang),
                    ].where((x) => x.isNotEmpty).join(' · '),
                    trailing: e['_local'] == true ? const Icon(Icons.cloud_upload_outlined, size: 18, color: DD.warningInk) : null,
                  ),
                ),
            ]),
          ),
        ]),
      ),
    );
  }
}
