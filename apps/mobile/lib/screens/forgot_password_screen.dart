import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../core/api_client.dart';
import '../state/app_state.dart';
import '../theme/dukaandesk_theme.dart';
import '../widgets/common.dart';

/// "Forgot password?": asks the API to email a reset link. The answer is the same
/// whether or not the email has an account, so the screen always shows one neutral
/// message. The new password is chosen on the web page the email links to.
class ForgotPasswordScreen extends StatefulWidget {
  const ForgotPasswordScreen({super.key, this.initialEmail = ''});
  final String initialEmail;

  @override
  State<ForgotPasswordScreen> createState() => _ForgotPasswordScreenState();
}

class _ForgotPasswordScreenState extends State<ForgotPasswordScreen> {
  late final TextEditingController email = TextEditingController(text: widget.initialEmail.trim());
  bool busy = false;
  bool sent = false;
  String? error;

  @override
  void dispose() {
    email.dispose();
    super.dispose();
  }

  static final _emailShape = RegExp(r'^[^@\s]+@[^@\s]+\.[^@\s]+$');

  Future<void> _send() async {
    final app = context.read<AppState>();
    final e = email.text.trim();
    if (!_emailShape.hasMatch(e) || e.length > 200) {
      setState(() => error = app.strings.t('forgot.bad_email'));
      return;
    }
    setState(() {
      busy = true;
      error = null;
    });
    try {
      await app.forgotPassword(e);
      if (mounted) setState(() => sent = true);
    } on ApiException catch (x) {
      if (!mounted) return;
      if (x.status == 429) {
        setState(() => error = app.strings.t('forgot.too_many'));
      } else if (x.status >= 500) {
        setState(() => error = x.message);
      } else {
        // Any other answer says nothing about the account either.
        setState(() => sent = true);
      }
    } on NetworkException {
      if (mounted) setState(() => error = '${app.strings.t('offline.no_internet')} (${app.baseUrl})');
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final s = context.s;
    return Scaffold(
      backgroundColor: DD.teal,
      body: SafeArea(
        child: Center(
          child: SingleChildScrollView(
            padding: const EdgeInsets.all(24),
            child: Card(
              child: Padding(
                padding: const EdgeInsets.all(20),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    Text(
                      s('forgot.title'),
                      key: const Key('forgot-title'),
                      textAlign: TextAlign.center,
                      style: Theme.of(context).textTheme.titleLarge?.copyWith(color: DD.teal),
                    ),
                    const SizedBox(height: 8),
                    if (sent) ...[
                      Container(
                        key: const Key('forgot-sent'),
                        padding: const EdgeInsets.all(12),
                        decoration: BoxDecoration(color: DD.successTint, borderRadius: BorderRadius.circular(10)),
                        child: Row(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            const Icon(Icons.mark_email_read_outlined, color: DD.success),
                            const SizedBox(width: 10),
                            Expanded(child: Text(s('forgot.sent'), style: const TextStyle(color: DD.ink))),
                          ],
                        ),
                      ),
                      const SizedBox(height: 12),
                      Text(s('forgot.after'), textAlign: TextAlign.center, style: const TextStyle(color: DD.muted)),
                      const SizedBox(height: 16),
                      FilledButton(
                        key: const Key('forgot-done'),
                        onPressed: () => Navigator.of(context).maybePop(),
                        child: Text(s('forgot.back')),
                      ),
                    ] else ...[
                      Text(s('forgot.hint'), textAlign: TextAlign.center, style: const TextStyle(color: DD.muted)),
                      const SizedBox(height: 16),
                      TextField(
                        key: const Key('forgot-email'),
                        controller: email,
                        autofocus: email.text.isEmpty,
                        keyboardType: TextInputType.emailAddress,
                        autocorrect: false,
                        autofillHints: const [AutofillHints.email],
                        decoration: InputDecoration(labelText: s('login.email')),
                        onSubmitted: (_) => busy ? null : _send(),
                      ),
                      if (error != null)
                        Padding(
                          padding: const EdgeInsets.only(top: 10),
                          child: Text(error!, key: const Key('forgot-error'), style: const TextStyle(color: DD.error)),
                        ),
                      const SizedBox(height: 16),
                      FilledButton(key: const Key('forgot-send'), onPressed: busy ? null : _send, child: Text(s('forgot.button'))),
                      TextButton(
                        key: const Key('forgot-back'),
                        onPressed: busy ? null : () => Navigator.of(context).maybePop(),
                        child: Text(s('forgot.back')),
                      ),
                    ],
                  ],
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}
