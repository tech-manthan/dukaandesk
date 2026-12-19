import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../core/i18n.dart';
import '../data/local_store.dart';
import '../state/app_state.dart';
import '../theme/dukaandesk_theme.dart';
import '../widgets/common.dart';

class SettingsScreen extends StatefulWidget {
  const SettingsScreen({super.key});
  @override
  State<SettingsScreen> createState() => _SettingsScreenState();
}

class _SettingsScreenState extends State<SettingsScreen> {
  late final url = TextEditingController(text: context.read<AppState>().baseUrl);

  @override
  void dispose() {
    url.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final s = context.s;
    final app = context.watch<AppState>();
    final store = context.watch<LocalStore>();
    return Scaffold(
      appBar: AppBar(title: Text(s('settings.title'))),
      body: ListView(padding: const EdgeInsets.all(16), children: [
        Card(
          child: ListTile(
            leading: Avatar(app.userName, size: 40),
            title: Text(s('settings.signed_in_as', {'name': app.userName})),
            subtitle: Text('${app.user['email'] ?? ''} · ${app.tenant['name'] ?? ''}'),
          ),
        ),
        const SizedBox(height: 16),
        SectionTitle(s('settings.security')),
        Card(
          child: ListTile(
            key: const Key('settings-mfa'),
            leading: Icon(app.mfaEnabled ? Icons.verified_user : Icons.shield_outlined, color: app.mfaEnabled ? DD.teal : DD.muted),
            title: Text(s(app.mfaEnabled ? 'settings.mfa_on' : 'settings.mfa_off')),
            subtitle: Text(s('settings.mfa_note')),
          ),
        ),
        const SizedBox(height: 16),
        SectionTitle(s('settings.language')),
        Card(
          child: RadioGroup<String>(
            groupValue: s.lang,
            onChanged: (v) {
              if (v != null) app.setLanguage(v);
            },
            child: Column(children: [
              for (final e in supportedLanguages.entries)
                if (e.key == 'en' || app.on('languages_offline')) RadioListTile<String>(dense: true, value: e.key, title: Text(e.value)),
            ]),
          ),
        ),
        const SizedBox(height: 16),
        SectionTitle(s('settings.server')),
        TextField(
          key: const Key('settings-url'),
          controller: url,
          keyboardType: TextInputType.url,
          decoration: InputDecoration(hintText: s('settings.server_hint')),
        ),
        const SizedBox(height: 8),
        OutlinedButton(
          onPressed: () async {
            final ok = await app.setBaseUrl(url.text);
            if (!context.mounted) return;
            toast(context, ok ? s('settings.saved') : s('settings.server_hint'));
            if (ok) url.text = app.baseUrl;
          },
          child: Text(s('action.save')),
        ),
        const SizedBox(height: 24),
        FilledButton.tonal(
          key: const Key('btn-sign-out'),
          onPressed: () async {
            final yes = await showDialog<bool>(
              context: context,
              builder: (ctx) => AlertDialog(
                content: Text(store.pendingCount > 0 ? '${s('settings.sign_out_confirm')}\n\n${s('offline.pending', {'n': store.pendingCount})}' : s('action.sign_out')),
                actions: [
                  TextButton(onPressed: () => Navigator.pop(ctx, false), child: Text(s('action.cancel'))),
                  TextButton(onPressed: () => Navigator.pop(ctx, true), child: Text(s('action.sign_out'))),
                ],
              ),
            );
            if (yes == true) {
              await app.logout();
              if (context.mounted) Navigator.of(context).popUntil((r) => r.isFirst);
            }
          },
          child: Text(s('action.sign_out')),
        ),
      ]),
    );
  }
}
