import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../core/api_client.dart';
import '../state/app_state.dart';
import '../theme/dukaandesk_theme.dart';
import '../widgets/common.dart';

class LoginScreen extends StatefulWidget {
  const LoginScreen({super.key});
  @override
  State<LoginScreen> createState() => _LoginScreenState();
}

class _LoginScreenState extends State<LoginScreen> {
  final email = TextEditingController();
  final password = TextEditingController();
  late final server = TextEditingController(text: context.read<AppState>().baseUrl);
  bool busy = false;
  bool showServer = false;
  String? error;

  @override
  void initState() {
    super.initState();
    final app = context.read<AppState>();
    if (app.sessionExpired) email.text = (app.user['email'] ?? '').toString();
  }

  @override
  void dispose() {
    email.dispose();
    password.dispose();
    server.dispose();
    super.dispose();
  }

  Future<void> _go() async {
    final app = context.read<AppState>();
    setState(() {
      busy = true;
      error = null;
    });
    try {
      if (showServer && !await app.setBaseUrl(server.text)) {
        setState(() => error = app.strings.t('settings.server_hint'));
        return;
      }
      await app.login(email.text, password.text);
    } on ApiException catch (e) {
      setState(() => error = e.message);
    } on NetworkException {
      setState(() => error = '${app.strings.t('offline.no_internet')} (${app.baseUrl})');
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final s = context.s;
    final app = context.watch<AppState>();
    return Scaffold(
      backgroundColor: DD.teal,
      body: SafeArea(
        child: Center(
          child: SingleChildScrollView(
            padding: const EdgeInsets.all(24),
            child: Card(
              child: Padding(
                padding: const EdgeInsets.all(20),
                child: AutofillGroup(
                  child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                    Text(s('app.name'), textAlign: TextAlign.center, style: Theme.of(context).textTheme.headlineMedium?.copyWith(color: DD.teal)),
                    const SizedBox(height: 4),
                    Text(s('login.title'), textAlign: TextAlign.center, style: const TextStyle(color: DD.muted)),
                    if (app.sessionExpired) Padding(padding: const EdgeInsets.only(top: 8), child: Text(s('offline.session_expired'), textAlign: TextAlign.center, style: const TextStyle(color: DD.warningInk))),
                    const SizedBox(height: 20),
                    TextField(
                      key: const Key('login-email'),
                      controller: email,
                      keyboardType: TextInputType.emailAddress,
                      autofillHints: const [AutofillHints.email],
                      decoration: InputDecoration(labelText: s('login.email')),
                    ),
                    const SizedBox(height: 12),
                    TextField(
                      key: const Key('login-password'),
                      controller: password,
                      obscureText: true,
                      autofillHints: const [AutofillHints.password],
                      decoration: InputDecoration(labelText: s('login.password')),
                      onSubmitted: (_) => _go(),
                    ),
                    if (showServer) ...[
                      const SizedBox(height: 12),
                      TextField(controller: server, keyboardType: TextInputType.url, decoration: InputDecoration(labelText: s('login.server'), hintText: s('settings.server_hint'))),
                    ],
                    if (error != null) Padding(padding: const EdgeInsets.only(top: 10), child: Text(error!, style: const TextStyle(color: DD.error))),
                    const SizedBox(height: 16),
                    FilledButton(key: const Key('login-go'), onPressed: busy ? null : _go, child: Text(s('login.button'))),
                    TextButton(
                      onPressed: () => setState(() => showServer = !showServer),
                      child: Text('${s('login.server')}: ${app.baseUrl}', style: const TextStyle(fontSize: 12)),
                    ),
                    Row(mainAxisAlignment: MainAxisAlignment.center, children: [
                      TextButton(onPressed: () => app.setLanguage('en'), child: const Text('English')),
                      TextButton(onPressed: () => app.setLanguage('hi'), child: const Text('हिंदी')),
                    ]),
                  ]),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}
