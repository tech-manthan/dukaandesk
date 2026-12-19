import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';
import 'package:url_launcher/url_launcher.dart';

import '../core/api_client.dart';
import '../state/app_state.dart';
import '../theme/dukaandesk_theme.dart';
import '../widgets/common.dart';

/// Opens an otpauth:// link in an authenticator app. False when none opened it.
typedef LinkOpener = Future<bool> Function(Uri uri);

Future<bool> _openExternally(Uri uri) async {
  try {
    return await launchUrl(uri, mode: LaunchMode.externalApplication);
  } catch (_) {
    return false;
  }
}

/// Two-factor setup at sign-in, when the business asks everyone to use it:
/// key for the authenticator app -> first code -> the 10 recovery codes (shown once)
/// -> into the app. Shown inside the sign-in card after the password step.
class MfaSetupView extends StatefulWidget {
  const MfaSetupView({super.key, required this.onCancel, this.openLink});

  /// Back to the password step, with a message to show there (or none).
  final void Function(String? message) onCancel;

  /// Tests pass a fake; the app opens the link with url_launcher.
  final LinkOpener? openLink;

  @override
  State<MfaSetupView> createState() => _MfaSetupViewState();
}

class _MfaSetupViewState extends State<MfaSetupView> {
  final code = TextEditingController();
  MfaSetupInfo? info;
  List<String>? recovery;
  bool busy = false;
  bool keyCopied = false;
  bool codesCopied = false;
  String? error;
  String? note;

  @override
  void initState() {
    super.initState();
    busy = true;
    _load();
  }

  @override
  void dispose() {
    code.dispose();
    super.dispose();
  }

  String _t(String key) => context.read<AppState>().strings.t(key);

  /// Errors that make the ticket useless send the person back to the password.
  bool _ticketGone(ApiException e) {
    switch (e.code) {
      case 'mfa_expired':
      case 'unauthorized':
        widget.onCancel(_t('login.mfa_expired'));
        return true;
      case 'locked':
        widget.onCancel(_t('login.mfa_locked'));
        return true;
      case 'mfa_on':
        // Already turned on (another device finished first): sign in with a code.
        widget.onCancel(_t('login.mfa_setup_again'));
        return true;
    }
    return false;
  }

  void _retry() {
    setState(() {
      busy = true;
      error = null;
    });
    _load();
  }

  Future<void> _load() async {
    final app = context.read<AppState>();
    try {
      final i = await app.startMfaSetup();
      if (mounted) setState(() => info = i);
    } on ApiException catch (e) {
      if (!mounted || _ticketGone(e)) return;
      setState(() => error = '${_t('setup.failed')} ${e.message}');
    } on NetworkException {
      if (mounted) setState(() => error = '${_t('offline.no_internet')} (${app.baseUrl})');
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  Future<void> _copy(String text, void Function() mark) async {
    await Clipboard.setData(ClipboardData(text: text));
    if (mounted) setState(mark);
  }

  Future<void> _openApp() async {
    final i = info;
    if (i == null) return;
    final uri = Uri.tryParse(i.otpauthUrl);
    final ok = uri != null && await (widget.openLink ?? _openExternally)(uri);
    if (mounted) setState(() => note = ok ? null : _t('setup.no_app'));
  }

  Future<void> _enable() async {
    final app = context.read<AppState>();
    final c = code.text.replaceAll(' ', '').trim();
    if (!RegExp(r'^\d{6}$').hasMatch(c)) {
      setState(() => error = _t('login.mfa_code_format'));
      return;
    }
    setState(() {
      busy = true;
      error = null;
    });
    try {
      final codes = await app.enableMfa(c);
      code.clear();
      if (mounted) setState(() => recovery = codes);
    } on ApiException catch (e) {
      if (!mounted || _ticketGone(e)) return;
      if (e.code == 'bad_code') {
        code.clear();
        setState(() => error = _t('setup.bad_code'));
      } else {
        setState(() => error = e.message);
      }
    } on NetworkException {
      if (mounted) setState(() => error = '${_t('offline.no_internet')} (${app.baseUrl})');
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  Future<void> _continue() async {
    final app = context.read<AppState>();
    setState(() {
      busy = true;
      error = null;
    });
    try {
      await app.finishMfaSetup(); // signed in: the app replaces this screen
    } on ApiException catch (e) {
      if (mounted) setState(() => error = e.message);
    } on NetworkException {
      if (mounted) setState(() => error = '${_t('offline.no_internet')} (${app.baseUrl})');
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  Widget _errorText() => Padding(
        padding: const EdgeInsets.only(top: 10),
        child: Text(error!, key: const Key('setup-error'), style: const TextStyle(color: DD.error)),
      );

  Widget _labelled(String label, Widget value) => Padding(
        padding: const EdgeInsets.only(top: 8),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Text(label, style: const TextStyle(color: DD.muted, fontSize: 12)),
          const SizedBox(height: 2),
          value,
        ]),
      );

  /// The secret in groups of four, easier to read and type.
  static String grouped(String secret) {
    final b = StringBuffer();
    for (var i = 0; i < secret.length; i += 4) {
      if (i > 0) b.write(' ');
      b.write(secret.substring(i, i + 4 > secret.length ? secret.length : i + 4));
    }
    return b.toString();
  }

  List<Widget> _codesStep(BuildContext context, List<String> codes) {
    final s = context.s;
    return [
      Text(s('codes.title'), key: const Key('codes-title'), textAlign: TextAlign.center, style: Theme.of(context).textTheme.titleMedium),
      const SizedBox(height: 8),
      Container(
        padding: const EdgeInsets.all(12),
        decoration: BoxDecoration(color: DD.warningTint, borderRadius: BorderRadius.circular(10)),
        child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
          const Icon(Icons.lock_outline, color: DD.warningInk),
          const SizedBox(width: 10),
          Expanded(child: Text(s('codes.note'), key: const Key('codes-note'), style: const TextStyle(color: DD.warningInk))),
        ]),
      ),
      const SizedBox(height: 12),
      Container(
        key: const Key('codes-list'),
        padding: const EdgeInsets.symmetric(vertical: 8, horizontal: 12),
        decoration: BoxDecoration(color: DD.surface, border: Border.all(color: DD.border), borderRadius: BorderRadius.circular(10)),
        child: Wrap(
          spacing: 20,
          runSpacing: 6,
          alignment: WrapAlignment.center,
          children: [
            for (final c in codes)
              SelectableText(c, style: const TextStyle(fontFamily: 'monospace', fontSize: 16, letterSpacing: 1, color: DD.ink)),
          ],
        ),
      ),
      const SizedBox(height: 12),
      OutlinedButton.icon(
        key: const Key('codes-copy'),
        onPressed: () => _copy(codes.join('\n'), () => codesCopied = true),
        icon: Icon(codesCopied ? Icons.check : Icons.copy),
        label: Text(s(codesCopied ? 'setup.copied' : 'codes.copy')),
      ),
      if (error != null) _errorText(),
      const SizedBox(height: 12),
      FilledButton(key: const Key('codes-continue'), onPressed: busy ? null : _continue, child: Text(s('codes.continue'))),
    ];
  }

  List<Widget> _keyStep(BuildContext context, MfaSetupInfo i) {
    final s = context.s;
    return [
      Text(s('setup.step1')),
      const SizedBox(height: 10),
      Text(s('setup.step2')),
      _labelled(s('setup.account'), SelectableText(i.account, key: const Key('setup-account'), style: const TextStyle(color: DD.ink))),
      _labelled(
        s('setup.key'),
        SelectableText(
          grouped(i.secret),
          key: const Key('setup-secret'),
          style: const TextStyle(fontFamily: 'monospace', fontSize: 16, letterSpacing: 1, color: DD.ink),
        ),
      ),
      const SizedBox(height: 10),
      Row(children: [
        Expanded(
          child: OutlinedButton.icon(
            key: const Key('setup-copy'),
            onPressed: () => _copy(i.secret, () => keyCopied = true),
            icon: Icon(keyCopied ? Icons.check : Icons.copy, size: 18),
            label: Text(s(keyCopied ? 'setup.copied' : 'setup.copy_key')),
          ),
        ),
      ]),
      const SizedBox(height: 8),
      FilledButton.tonalIcon(
        key: const Key('setup-open-app'),
        onPressed: _openApp,
        icon: const Icon(Icons.open_in_new, size: 18),
        label: Text(s('setup.open_app')),
      ),
      if (note != null)
        Padding(
          padding: const EdgeInsets.only(top: 8),
          child: Text(note!, key: const Key('setup-note'), style: const TextStyle(color: DD.warningInk)),
        ),
      const SizedBox(height: 16),
      Text(s('setup.step3')),
      const SizedBox(height: 8),
      TextField(
        key: const Key('setup-code'),
        controller: code,
        autocorrect: false,
        enableSuggestions: false,
        keyboardType: TextInputType.number,
        autofillHints: const [AutofillHints.oneTimeCode],
        maxLength: 6,
        inputFormatters: [FilteringTextInputFormatter.digitsOnly],
        decoration: InputDecoration(labelText: s('login.mfa_code'), counterText: ''),
        onSubmitted: (_) => busy ? null : _enable(),
      ),
      if (error != null) _errorText(),
      const SizedBox(height: 16),
      FilledButton(key: const Key('setup-enable'), onPressed: busy ? null : _enable, child: Text(s('setup.turn_on'))),
      TextButton(key: const Key('setup-back'), onPressed: busy ? null : () => widget.onCancel(null), child: Text(s('login.back'))),
    ];
  }

  @override
  Widget build(BuildContext context) {
    final s = context.s;
    final codes = recovery;
    final i = info;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (codes != null)
          ..._codesStep(context, codes)
        else ...[
          Text(s('setup.title'), key: const Key('setup-title'), textAlign: TextAlign.center, style: Theme.of(context).textTheme.titleMedium),
          const SizedBox(height: 6),
          Text(s('setup.why'), textAlign: TextAlign.center, style: const TextStyle(color: DD.muted)),
          const SizedBox(height: 16),
          if (i != null)
            ..._keyStep(context, i)
          else if (busy)
            const Padding(padding: EdgeInsets.all(16), child: Center(child: CircularProgressIndicator()))
          else ...[
            if (error != null) _errorText(),
            const SizedBox(height: 12),
            FilledButton(key: const Key('setup-retry'), onPressed: _retry, child: Text(s('setup.retry'))),
            TextButton(key: const Key('setup-back'), onPressed: () => widget.onCancel(null), child: Text(s('login.back'))),
          ],
        ],
      ],
    );
  }
}
