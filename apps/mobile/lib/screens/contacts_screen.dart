import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../data/local_store.dart';
import '../state/app_state.dart';
import '../theme/dukaandesk_theme.dart';
import '../widgets/common.dart';
import 'add_lead_screen.dart';
import 'card_scan_screen.dart';
import 'contact_detail_screen.dart';

/// Leads tab: contacts on the phone, searchable offline.
class ContactsScreen extends StatefulWidget {
  const ContactsScreen({super.key, this.pickMode = false});

  /// Return the tapped contact instead of opening it.
  final bool pickMode;
  @override
  State<ContactsScreen> createState() => _ContactsScreenState();
}

class _ContactsScreenState extends State<ContactsScreen> {
  final q = TextEditingController();
  String type = 'all';
  List<Map<String, dynamic>> rows = [];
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
    q.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    final r = await _store!.list('contacts',
        q: q.text,
        where: type == 'all' ? null : (c) => c['type'] == type,
        sort: (a, b) => (b['updated_at'] ?? b['created_at'] ?? '').toString().compareTo((a['updated_at'] ?? a['created_at'] ?? '').toString()));
    if (mounted) setState(() => rows = r);
  }

  Future<void> _open(Widget page) async {
    await Navigator.of(context).push(MaterialPageRoute(builder: (_) => page));
    _load();
  }

  @override
  Widget build(BuildContext context) {
    final s = context.s;
    final app = context.watch<AppState>();
    if (!app.on('contacts')) return Scaffold(appBar: AppBar(title: Text(s('nav.leads'))), body: const FeatureOff('contacts'));
    return Scaffold(
      appBar: AppBar(
        title: Text(widget.pickMode ? s('khata.pick_customer') : s('nav.leads')),
        actions: [
          if (!widget.pickMode && app.on('card_scanner'))
            IconButton(tooltip: s('action.scan'), icon: const Icon(Icons.photo_camera_outlined), onPressed: () => _open(const CardScanScreen())),
        ],
      ),
      floatingActionButton: widget.pickMode
          ? null
          : FloatingActionButton.extended(
              key: const Key('fab-add-lead'),
              heroTag: 'fab-leads',
              backgroundColor: DD.marigold,
              foregroundColor: DD.ink,
              onPressed: () => _open(const AddLeadScreen()),
              icon: const Icon(Icons.person_add_alt),
              label: Text(s('action.add_lead')),
            ),
      body: Column(children: [
        const OfflineBanner(),
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 12, 16, 4),
          child: TextField(
            key: const Key('contact-search'),
            controller: q,
            onChanged: (_) => _load(),
            decoration: InputDecoration(prefixIcon: const Icon(Icons.search), hintText: s('action.search'), isDense: true),
          ),
        ),
        SingleChildScrollView(
          scrollDirection: Axis.horizontal,
          padding: const EdgeInsets.symmetric(horizontal: 16),
          child: Row(children: [
            for (final t in ['all', 'lead', 'customer', 'supplier'])
              Padding(
                padding: const EdgeInsets.only(right: 8),
                child: ChoiceChip(
                  label: Text(t == 'all' ? s('common.all') : s('contact.$t')),
                  selected: type == t,
                  onSelected: (_) {
                    setState(() => type = t);
                    _load();
                  },
                ),
              ),
          ]),
        ),
        Expanded(
          child: rows.isEmpty
              ? Center(child: Text(s('contact.none'), style: const TextStyle(color: DD.muted)))
              : ListView.separated(
                  padding: const EdgeInsets.fromLTRB(16, 8, 16, 96),
                  itemCount: rows.length,
                  separatorBuilder: (_, _) => const SizedBox(height: 8),
                  itemBuilder: (_, i) {
                    final c = rows[i];
                    final name = (c['name'] ?? '').toString();
                    return Card(
                      child: ListTile(
                        key: Key('contact-${c['id']}'),
                        leading: Avatar(name, size: 38),
                        title: Text(name, style: const TextStyle(fontWeight: FontWeight.w600)),
                        subtitle: Text([c['company'], c['phone'], c['city']].where((x) => x != null && x.toString().isNotEmpty).join(' · '),
                            maxLines: 1, overflow: TextOverflow.ellipsis),
                        trailing: c['_local'] == true
                            ? const Icon(Icons.cloud_upload_outlined, size: 18, color: DD.warningInk)
                            : Pill(s('contact.${c['type'] ?? 'lead'}'), tone: c['type'] == 'customer' ? PillTone.success : PillTone.neutral),
                        onTap: () {
                          if (widget.pickMode) {
                            Navigator.of(context).pop(c);
                          } else {
                            _open(ContactDetailScreen(contactId: c['id'].toString()));
                          }
                        },
                      ),
                    );
                  },
                ),
        ),
      ]),
    );
  }
}

/// Opens the contact list as a picker.
Future<Map<String, dynamic>?> pickContact(BuildContext context) =>
    Navigator.of(context).push<Map<String, dynamic>>(MaterialPageRoute(builder: (_) => const ContactsScreen(pickMode: true)));
