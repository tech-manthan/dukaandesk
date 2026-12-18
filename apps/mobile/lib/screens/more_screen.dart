import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../data/local_store.dart';
import '../state/app_state.dart';
import '../sync/sync_service.dart';
import '../theme/dukaandesk_theme.dart';
import '../widgets/common.dart';
import 'add_lead_screen.dart';
import 'card_scan_screen.dart';
import 'collect_payment_screen.dart';
import 'khata_screen.dart';
import 'settings_screen.dart';
import 'sync_screen.dart';
import 'voice_note_screen.dart';

class MoreScreen extends StatelessWidget {
  const MoreScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final s = context.s;
    final app = context.watch<AppState>();
    final store = context.watch<LocalStore>();
    final sync = context.watch<SyncService>();
    void open(Widget w) => Navigator.of(context).push(MaterialPageRoute(builder: (_) => w));
    final items = <(IconData, String, Widget, String?)>[
      (Icons.sync, sync.online ? s('offline.online_title') : s('offline.title'), const SyncScreen(), store.pendingCount > 0 ? '${store.pendingCount}' : null),
      if (app.on('contacts')) (Icons.person_add_alt, s('action.add_lead'), const AddLeadScreen(), null),
      if (app.on('khata')) (Icons.menu_book_outlined, s('nav.khata'), const KhataScreen(), null),
      if (app.on('payments')) (Icons.currency_rupee, s('action.collect'), const CollectPaymentScreen(), null),
      if (app.on('voice_notes')) (Icons.mic_none, s('action.voice'), const VoiceNoteScreen(), null),
      if (app.on('card_scanner')) (Icons.photo_camera_outlined, s('action.scan'), const CardScanScreen(), null),
      (Icons.settings_outlined, s('nav.settings'), const SettingsScreen(), null),
    ];
    return Scaffold(
      appBar: AppBar(title: Text(s('nav.more')), automaticallyImplyLeading: false),
      body: Column(children: [
        const OfflineBanner(),
        Expanded(
          child: ListView.separated(
            padding: const EdgeInsets.all(16),
            itemCount: items.length,
            separatorBuilder: (_, _) => const SizedBox(height: 8),
            itemBuilder: (_, i) {
              final (icon, label, page, badge) = items[i];
              return Card(
                child: ListTile(
                  leading: Icon(icon, color: DD.teal),
                  title: Text(label, style: const TextStyle(fontWeight: FontWeight.w600)),
                  trailing: badge == null ? const Icon(Icons.chevron_right) : Pill(badge, tone: PillTone.warning),
                  onTap: () => open(page),
                ),
              );
            },
          ),
        ),
      ]),
    );
  }
}
