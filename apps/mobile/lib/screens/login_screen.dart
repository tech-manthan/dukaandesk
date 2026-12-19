import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../core/api_client.dart';
import '../state/app_state.dart';
import '../theme/dukaandesk_theme.dart';
import '../widgets/common.dart';
import 'forgot_password_screen.dart';
import 'mfa_setup_view.dart';

class LoginScreen extends StatefulWidget {
  const LoginScreen({super.key, this.openLink});

  /// Opens the otpauth:// link during two-factor setup (tests pass a fake).
  final LinkOpener? openLink;

  @override
  State<LoginScreen> createState() => _LoginScreenState();
}

class _LoginScreenState extends State<LoginScreen> {
  final email = TextEditingController();
  final password = TextEditingController();
  final code = TextEditingController();
  late final TextEditingController server;
  bool busy = false;
  bool showServer = false;
  String? error;

  /// Second step: the password was right and two-factor is on.
  bool mfaStep = false;
  bool useRecovery = false;

  /// The business asks for two-factor and it isn't set up yet: set it up here.
  bool setupStep = false;

  @override
  void initState() {
    super.initState();
    final app = context.read<AppState>();
    server = TextEditingController(text: app.baseUrl); // set here: dispose() must not touch context
    if (app.sessionExpired) email.text = (app.user['email'] ?? '').toString();
  }

  @override
  void dispose() {
    email.dispose();
    password.dispose();
    code.dispose();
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
      final step = await app.login(email.text, password.text);
      if (!mounted) return;
      switch (step) {
        case LoginStep.done:
          password.clear();
        case LoginStep.mfaRequired:
          password.clear(); // not needed again; a fresh try types it again
          code.clear();
          setState(() {
            mfaStep = true;
            useRecovery = false;
          });
        case LoginStep.mfaSetupRequired:
          password.clear();
          setState(() => setupStep = true);
      }
    } on ApiException catch (e) {
      setState(() => error = e.message);
    } on NetworkException {
      setState(() => error = '${app.strings.t('offline.no_internet')} (${app.baseUrl})');
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  void _backToPassword(String? message) {
    context.read<AppState>().cancelMfa();
    code.clear();
    setState(() {
      mfaStep = false;
      setupStep = false;
      useRecovery = false;
      error = message;
    });
  }

  void _forgot() {
    Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => ForgotPasswordScreen(initialEmail: email.text)));
  }

  Future<void> _verify() async {
    final app = context.read<AppState>();
    final c = code.text.replaceAll(' ', '').trim();
    if (!useRecovery && !RegExp(r'^\d{6}$').hasMatch(c)) {
      setState(() => error = app.strings.t('login.mfa_code_format'));
      return;
    }
    if (useRecovery && c.length < 8) {
      setState(() => error = app.strings.t('login.mfa_bad_code'));
      return;
    }
    setState(() {
      busy = true;
      error = null;
    });
    try {
      await app.verifyMfa(c);
      code.clear();
    } on ApiException catch (e) {
      if (!mounted) return;
      switch (e.code) {
        case 'bad_code':
          code.clear();
          setState(() => error = app.strings.t('login.mfa_bad_code'));
        case 'locked':
          _backToPassword(app.strings.t('login.mfa_locked'));
        case 'mfa_expired':
          _backToPassword(app.strings.t('login.mfa_expired'));
        case 'mfa_setup_required':
          _backToPassword(app.strings.t('login.mfa_setup_again'));
        default:
          setState(() => error = e.message);
      }
    } on NetworkException {
      setState(() => error = '${app.strings.t('offline.no_internet')} (${app.baseUrl})');
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  List<Widget> _mfaFields(BuildContext context) {
    final s = context.s;
    return [
      Text(s('login.mfa_title'), key: const Key('mfa-title'), textAlign: TextAlign.center, style: Theme.of(context).textTheme.titleMedium),
      const SizedBox(height: 6),
      Text(
        s(useRecovery ? 'login.recovery_hint' : 'login.mfa_hint'),
        textAlign: TextAlign.center,
        style: const TextStyle(color: DD.muted),
      ),
      const SizedBox(height: 16),
      TextField(
        key: const Key('mfa-code'),
        controller: code,
        autofocus: true,
        autocorrect: false,
        enableSuggestions: false,
        keyboardType: useRecovery ? TextInputType.visiblePassword : TextInputType.number,
        textCapitalization: useRecovery ? TextCapitalization.characters : TextCapitalization.none,
        autofillHints: useRecovery ? null : const [AutofillHints.oneTimeCode],
        maxLength: useRecovery ? 12 : 6,
        inputFormatters: useRecovery ? [FilteringTextInputFormatter.allow(RegExp(r'[A-Za-z0-9-]'))] : [FilteringTextInputFormatter.digitsOnly],
        decoration: InputDecoration(labelText: s(useRecovery ? 'login.recovery_code' : 'login.mfa_code'), counterText: ''),
        onSubmitted: (_) => _verify(),
      ),
      if (error != null)
        Padding(
          padding: const EdgeInsets.only(top: 10),
          child: Text(
            error!,
            key: const Key('login-error'),
            style: const TextStyle(color: DD.error),
          ),
        ),
      const SizedBox(height: 16),
      FilledButton(key: const Key('mfa-verify'), onPressed: busy ? null : _verify, child: Text(s('login.verify'))),
      TextButton(
        key: const Key('mfa-use-recovery'),
        onPressed: busy
            ? null
            : () {
                code.clear();
                setState(() {
                  useRecovery = !useRecovery;
                  error = null;
                });
              },
        child: Text(s(useRecovery ? 'login.use_app_code' : 'login.use_recovery')),
      ),
      TextButton(key: const Key('mfa-back'), onPressed: busy ? null : () => _backToPassword(null), child: Text(s('login.back'))),
    ];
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
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      Text(
                        s('app.name'),
                        textAlign: TextAlign.center,
                        style: Theme.of(context).textTheme.headlineMedium?.copyWith(color: DD.teal),
                      ),
                      const SizedBox(height: 4),
                      Text(
                        s('login.title'),
                        textAlign: TextAlign.center,
                        style: const TextStyle(color: DD.muted),
                      ),
                      if (app.sessionExpired && !setupStep)
                        Container(
                          key: const Key('signed-out-note'),
                          margin: const EdgeInsets.only(top: 12),
                          padding: const EdgeInsets.all(10),
                          decoration: BoxDecoration(color: DD.warningTint, borderRadius: BorderRadius.circular(10)),
                          child: Text(
                            s(app.signOutReason == SignOutReason.mfaSetupRequired ? 'login.note_mfa_setup' : 'login.note_signed_out'),
                            textAlign: TextAlign.center,
                            style: const TextStyle(color: DD.warningInk),
                          ),
                        ),
                      const SizedBox(height: 20),
                      if (setupStep)
                        MfaSetupView(onCancel: _backToPassword, openLink: widget.openLink)
                      else if (mfaStep)
                        ..._mfaFields(context)
                      else ...[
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
                          enableSuggestions: false,
                          autocorrect: false,
                          autofillHints: const [AutofillHints.password],
                          decoration: InputDecoration(labelText: s('login.password')),
                          onSubmitted: (_) => _go(),
                        ),
                        if (showServer) ...[
                          const SizedBox(height: 12),
                          TextField(
                            controller: server,
                            keyboardType: TextInputType.url,
                            decoration: InputDecoration(labelText: s('login.server'), hintText: s('settings.server_hint')),
                          ),
                        ],
                        if (error != null)
                          Padding(
                            padding: const EdgeInsets.only(top: 10),
                            child: Text(
                              error!,
                              key: const Key('login-error'),
                              style: const TextStyle(color: DD.error),
                            ),
                          ),
                        Align(
                          alignment: Alignment.centerRight,
                          child: TextButton(
                            key: const Key('login-forgot'),
                            onPressed: busy ? null : _forgot,
                            child: Text(s('login.forgot')),
                          ),
                        ),
                        const SizedBox(height: 4),
                        FilledButton(key: const Key('login-go'), onPressed: busy ? null : _go, child: Text(s('login.button'))),
                        TextButton(
                          onPressed: () => setState(() => showServer = !showServer),
                          child: Text('${s('login.server')}: ${app.baseUrl}', style: const TextStyle(fontSize: 12)),
                        ),
                      ],
                      Row(
                        mainAxisAlignment: MainAxisAlignment.center,
                        children: [
                          TextButton(onPressed: () => app.setLanguage('en'), child: const Text('English')),
                          TextButton(onPressed: () => app.setLanguage('hi'), child: const Text('हिंदी')),
                        ],
                      ),
                    ],
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}
