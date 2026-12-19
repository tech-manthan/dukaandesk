import 'dart:convert';

import 'package:dukaandesk/app.dart';
import 'package:dukaandesk/core/api_client.dart';
import 'package:dukaandesk/screens/login_screen.dart';
import 'package:dukaandesk/state/app_state.dart';
import 'package:dukaandesk/theme/dukaandesk_theme.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:intl/date_symbol_data_local.dart';
import 'package:material_ui/material_ui.dart';

import 'helpers.dart';

http.Response _json(Object o, [int status = 200]) =>
    http.Response(jsonEncode(o), status, headers: {'content-type': 'application/json; charset=utf-8'});

const _secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
const _otpauth = 'otpauth://totp/DukaanDesk:rahul%40gupta.demo?secret=$_secret&issuer=DukaanDesk&digits=6&period=30';
final _codes = [for (var i = 0; i < 10; i++) 'AB${i}C-9XM$i'];

/// The Go API's required-two-factor setup at sign-in, faked: password ->
/// {mfa_setup_required, mfa_token}; /auth/2fa/setup {mfa_token} -> {secret, otpauth_url};
/// /auth/2fa/enable {mfa_token, code} -> {user, token, recovery_codes}.
class SetupServer {
  SetupServer(this.srv) {
    srv.routes['POST /api/auth/login'] = (req) {
      final b = jsonDecode(req.body) as Map;
      if (b['password'] != 'demo12345') return _json({'error': 'bad_login', 'message': 'Email or password is wrong'}, 401);
      if (enabled) return _json({'mfa_required': true, 'mfa_token': 'ticket-verify'});
      return _json({'mfa_setup_required': true, 'mfa_token': ticket});
    };
    srv.routes['POST /api/auth/2fa/setup'] = (req) {
      final b = Map<String, dynamic>.from(jsonDecode(req.body) as Map);
      setups.add(b);
      if (b['mfa_token'] != ticket || expired) return _json({'error': 'mfa_expired', 'message': 'Sign in again'}, 401);
      return _json({'secret': _secret, 'otpauth_url': _otpauth});
    };
    srv.routes['POST /api/auth/2fa/enable'] = (req) {
      final b = Map<String, dynamic>.from(jsonDecode(req.body) as Map);
      enables.add(b);
      if (b['mfa_token'] != ticket || expired) return _json({'error': 'mfa_expired', 'message': 'Sign in again'}, 401);
      if (b['code'] != '123456') {
        return _json({'error': 'bad_code', 'message': "That code isn't right. Check the time on your phone and try the newest code."}, 400);
      }
      enabled = true;
      return _json({'user': srv.me()['user'], 'token': 'session-after-setup', 'recovery_codes': _codes});
    };
    srv.routes['GET /api/me'] = (req) => _json({...srv.me(), 'mfa_enabled': enabled});
  }
  final FakeServer srv;
  String ticket = 'ticket-setup';
  bool expired = false;
  bool enabled = false;
  final setups = <Map<String, dynamic>>[];
  final enables = <Map<String, dynamic>>[];
}

void main() {
  group('AppState required two-factor setup', () {
    late Harness h;
    late SetupServer setup;
    setUp(() async {
      h = await makeHarness(signedIn: false);
      setup = SetupServer(h.server);
      await h.app.boot();
    });
    tearDown(() => h.close());

    test('setup -> wrong code -> right code -> recovery codes, then the session starts', () async {
      expect(await h.app.login('rahul@gupta.demo', 'demo12345'), LoginStep.mfaSetupRequired);
      final info = await h.app.startMfaSetup();
      expect(setup.setups.single, {'mfa_token': 'ticket-setup'});
      expect(info.secret, _secret);
      expect(info.otpauthUrl, _otpauth);
      expect(info.account, 'rahul@gupta.demo');

      await expectLater(h.app.enableMfa('000000'), throwsA(isA<ApiException>().having((e) => e.code, 'code', 'bad_code')));
      expect(h.app.mfaPending, isTrue, reason: 'a wrong code can be tried again');

      final codes = await h.app.enableMfa(' 123 456 ');
      expect(setup.enables.last, {'mfa_token': 'ticket-setup', 'code': '123456'});
      expect(codes, _codes);
      expect(h.app.mfaPending, isFalse);
      expect(h.app.mfaSetupDone, isTrue);
      expect(h.app.signedIn, isFalse, reason: 'the codes are shown before the app opens');
      expect(await h.app.tokens.read(), isNull);

      await h.app.finishMfaSetup();
      expect(h.app.signedIn, isTrue);
      expect(h.app.mfaSetupDone, isFalse);
      expect(await h.app.tokens.read(), 'session-after-setup');
      expect(h.app.mfaEnabled, isTrue);
      expect(h.db.currentUserId, meUserId);
      // Neither the ticket, the secret nor the recovery codes are stored on the phone.
      final stored = jsonEncode(await h.db.db.query('kv'));
      expect(stored.contains('ticket-setup'), isFalse);
      expect(stored.contains(_secret), isFalse);
      expect(stored.contains(_codes.first), isFalse);
    });

    test('an expired ticket ends setup; nothing else is sent', () async {
      await h.app.login('rahul@gupta.demo', 'demo12345');
      setup.expired = true;
      await expectLater(h.app.startMfaSetup(), throwsA(isA<ApiException>().having((e) => e.code, 'code', 'mfa_expired')));
      expect(h.app.mfaPending, isFalse);
      await expectLater(h.app.enableMfa('123456'), throwsA(isA<ApiException>()));
      expect(setup.enables, isEmpty);
      expect(h.app.signedIn, isFalse);
    });

    test('a broken setup answer is refused', () async {
      h.server.routes['POST /api/auth/2fa/setup'] = (req) => _json({'secret': _secret, 'otpauth_url': 'https://evil.example/'});
      await h.app.login('rahul@gupta.demo', 'demo12345');
      await expectLater(h.app.startMfaSetup(), throwsA(isA<ApiException>().having((e) => e.code, 'code', 'bad_response')));
    });

    test('back to the password forgets the ticket and an unfinished session', () async {
      await h.app.login('rahul@gupta.demo', 'demo12345');
      await h.app.startMfaSetup();
      await h.app.enableMfa('123456');
      h.app.cancelMfa();
      expect(h.app.mfaSetupDone, isFalse);
      await expectLater(h.app.finishMfaSetup(), throwsA(isA<ApiException>()));
      expect(h.app.signedIn, isFalse);
    });
  });

  group('setup screen', () {
    setUpAll(() async {
      ddUseGoogleFonts = false;
      await initializeDateFormatting();
    });

    Future<(Harness, SetupServer)> boot(WidgetTester tester) async {
      late Harness h;
      late SetupServer m;
      await tester.runAsync(() async {
        h = await makeHarness(noIsolate: true, signedIn: false);
        m = SetupServer(h.server);
        await h.app.boot();
      });
      return (h, m);
    }

    Future<void> settle(WidgetTester tester) async {
      await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 200)));
      await tester.pumpAndSettle();
    }

    Future<void> signInWithPassword(WidgetTester tester) async {
      await tester.enterText(find.byKey(const Key('login-email')), 'rahul@gupta.demo');
      await tester.enterText(find.byKey(const Key('login-password')), 'demo12345');
      await tester.tap(find.byKey(const Key('login-go')));
      await settle(tester);
    }

    testWidgets('key to copy, open in the app, wrong then right code, recovery codes once, then into the app', (tester) async {
      final (h, setup) = await boot(tester);
      String? clipboard;
      tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
        if (call.method == 'Clipboard.setData') clipboard = (call.arguments as Map)['text'] as String?;
        return null;
      });
      addTearDown(() => tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(SystemChannels.platform, null));
      final opened = <Uri>[];
      var appInstalled = false;
      Future<bool> opener(Uri u) async {
        opened.add(u);
        return appInstalled;
      }

      await tester.pumpWidget(DukaanDeskApp(app: h.app, home: LoginScreen(openLink: opener)));
      await tester.pumpAndSettle();
      await signInWithPassword(tester);

      expect(find.byKey(const Key('setup-title')), findsOneWidget);
      expect(find.text('Turn on two-factor sign-in'), findsOneWidget);
      expect(find.byKey(const Key('login-password')), findsNothing);
      expect(find.text('rahul@gupta.demo'), findsOneWidget, reason: 'the account name is shown');
      expect(find.text('JBSW Y3DP EHPK 3PXP JBSW Y3DP EHPK 3PXP'), findsOneWidget, reason: 'the key, in groups of four');

      await tester.tap(find.byKey(const Key('setup-copy')));
      await tester.pumpAndSettle();
      expect(clipboard, _secret, reason: 'copied without the spaces');
      expect(find.text('Copied'), findsOneWidget);

      await tester.ensureVisible(find.byKey(const Key('setup-open-app')));
      await tester.tap(find.byKey(const Key('setup-open-app')));
      await tester.pumpAndSettle();
      expect(opened.single.toString(), _otpauth);
      expect(find.byKey(const Key('setup-note')), findsOneWidget, reason: 'no authenticator app opened it');
      appInstalled = true;
      await tester.tap(find.byKey(const Key('setup-open-app')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('setup-note')), findsNothing);

      // too short: checked on the phone
      await tester.enterText(find.byKey(const Key('setup-code')), '12');
      await tester.ensureVisible(find.byKey(const Key('setup-enable')));
      await tester.tap(find.byKey(const Key('setup-enable')));
      await settle(tester);
      expect(find.text('Enter the 6 digits from the app.'), findsOneWidget);
      expect(setup.enables, isEmpty);

      await tester.enterText(find.byKey(const Key('setup-code')), '999999');
      await tester.tap(find.byKey(const Key('setup-enable')));
      await settle(tester);
      expect(find.text("That code isn't right. Check that your phone's time is correct and type the newest code."), findsOneWidget);
      expect(find.byKey(const Key('setup-code')), findsOneWidget, reason: 'still on the code step');

      await tester.enterText(find.byKey(const Key('setup-code')), '123456');
      await tester.tap(find.byKey(const Key('setup-enable')));
      await settle(tester);

      expect(find.byKey(const Key('codes-title')), findsOneWidget);
      expect(find.text('Save your recovery codes'), findsOneWidget);
      expect(find.textContaining('Save them somewhere safe'), findsOneWidget);
      for (final c in _codes) {
        expect(find.text(c), findsOneWidget);
      }
      expect(h.app.signedIn, isFalse, reason: 'not into the app until the codes were seen');

      await tester.tap(find.byKey(const Key('codes-copy')));
      await tester.pumpAndSettle();
      expect(clipboard, _codes.join('\n'));

      await tester.ensureVisible(find.byKey(const Key('codes-continue')));
      await tester.tap(find.byKey(const Key('codes-continue')));
      await settle(tester);
      expect(h.app.signedIn, isTrue);
      expect(await tester.runAsync(h.app.tokens.read), 'session-after-setup');
      await tester.runAsync(h.close);
    });

    testWidgets('from the real app root, setup finishes on the home screen', (tester) async {
      final (h, _) = await boot(tester);
      await tester.pumpWidget(DukaanDeskApp(app: h.app));
      await tester.pumpAndSettle();
      await signInWithPassword(tester);
      await tester.enterText(find.byKey(const Key('setup-code')), '123456');
      await tester.ensureVisible(find.byKey(const Key('setup-enable')));
      await tester.tap(find.byKey(const Key('setup-enable')));
      await settle(tester);
      await tester.ensureVisible(find.byKey(const Key('codes-continue')));
      await tester.tap(find.byKey(const Key('codes-continue')));
      await settle(tester);
      expect(find.byType(LoginScreen), findsNothing);
      expect(h.app.signedIn, isTrue);
      await tester.runAsync(h.close);
    });

    testWidgets('an expired ticket goes back to the password with a message', (tester) async {
      final (h, setup) = await boot(tester);
      await tester.pumpWidget(DukaanDeskApp(app: h.app));
      await tester.pumpAndSettle();
      await signInWithPassword(tester);
      setup.expired = true;
      await tester.enterText(find.byKey(const Key('setup-code')), '123456');
      await tester.ensureVisible(find.byKey(const Key('setup-enable')));
      await tester.tap(find.byKey(const Key('setup-enable')));
      await settle(tester);
      expect(find.byKey(const Key('login-password')), findsOneWidget);
      expect(find.text('That took too long. Sign in with your password again.'), findsOneWidget);
      expect(h.app.mfaPending, isFalse);
      await tester.runAsync(h.close);
    });

    testWidgets('Back to password leaves setup', (tester) async {
      final (h, _) = await boot(tester);
      await tester.pumpWidget(DukaanDeskApp(app: h.app));
      await tester.pumpAndSettle();
      await signInWithPassword(tester);
      await tester.ensureVisible(find.byKey(const Key('setup-back')));
      await tester.tap(find.byKey(const Key('setup-back')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('login-password')), findsOneWidget);
      expect(h.app.mfaPending, isFalse);
      await tester.runAsync(h.close);
    });
  });
}
