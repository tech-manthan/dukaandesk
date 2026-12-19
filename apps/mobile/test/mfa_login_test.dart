import 'dart:convert';

import 'package:dukaandesk/app.dart';
import 'package:dukaandesk/core/api_client.dart';
import 'package:dukaandesk/screens/settings_screen.dart';
import 'package:dukaandesk/state/app_state.dart';
import 'package:dukaandesk/theme/dukaandesk_theme.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:intl/date_symbol_data_local.dart';
import 'package:material_ui/material_ui.dart';

import 'helpers.dart';

http.Response _json(Object o, [int status = 200]) =>
    http.Response(jsonEncode(o), status, headers: {'content-type': 'application/json; charset=utf-8'});

/// The Go API's two-step sign-in, faked: password -> {mfa_required, mfa_token};
/// verify -> {user, token}. 5 wrong codes lock the account (429).
class MfaServer {
  MfaServer(this.srv, {this.setupRequired = false}) {
    srv.routes['POST /api/auth/login'] = (req) {
      final b = jsonDecode(req.body) as Map;
      logins.add(Map<String, dynamic>.from(b));
      if (b['password'] != 'demo12345') return _json({'error': 'bad_login', 'message': 'Email or password is wrong'}, 401);
      if (setupRequired) return _json({'mfa_setup_required': true, 'mfa_token': 'ticket-setup'});
      ticket = 'ticket-${++issued}';
      return _json({'mfa_required': true, 'mfa_token': ticket});
    };
    srv.routes['POST /api/auth/login/verify'] = (req) {
      final b = Map<String, dynamic>.from(jsonDecode(req.body) as Map);
      verifies.add(b);
      if (b['mfa_token'] != ticket || expired) return _json({'error': 'mfa_expired', 'message': 'Sign in again'}, 401);
      if (wrong >= 5) return _json({'error': 'locked', 'message': 'Too many wrong codes. Try again in 15 minutes.'}, 429);
      if (b['code'] != '123456' && b['code'] != '7K2Q-9XMD') {
        wrong++;
        return _json({'error': 'bad_code', 'message': "That code isn't right"}, 401);
      }
      return _json({'user': srv.me()['user'], 'token': 'session-after-mfa'});
    };
    srv.routes['GET /api/me'] = (req) => _json({...srv.me(), 'mfa_enabled': true});
  }
  final FakeServer srv;
  final bool setupRequired;
  String? ticket;
  int issued = 0;
  int wrong = 0;
  bool expired = false;
  final logins = <Map<String, dynamic>>[];
  final verifies = <Map<String, dynamic>>[];
}

void main() {
  group('AppState two-factor sign-in', () {
    late Harness h;
    late MfaServer mfa;
    setUp(() async {
      h = await makeHarness(signedIn: false);
      mfa = MfaServer(h.server);
      await h.app.boot();
    });
    tearDown(() => h.close());

    test('password step asks for the code and starts no session', () async {
      final step = await h.app.login('rahul@gupta.demo', 'demo12345');
      expect(step, LoginStep.mfaRequired);
      expect(h.app.mfaPending, isTrue);
      expect(h.app.signedIn, isFalse);
      expect(await h.app.tokens.read(), isNull, reason: 'the ticket is not a session');
      expect(await h.db.getKv('me'), isNull);
    });

    test('a wrong code can be tried again; the right one signs in with the token', () async {
      await h.app.login('rahul@gupta.demo', 'demo12345');
      await expectLater(h.app.verifyMfa('000000'), throwsA(isA<ApiException>().having((e) => e.code, 'code', 'bad_code')));
      expect(h.app.mfaPending, isTrue);
      expect(h.app.signedIn, isFalse);

      await h.app.verifyMfa(' 123456 ');
      expect(mfa.verifies.last, {'mfa_token': 'ticket-1', 'code': '123456'});
      expect(h.app.signedIn, isTrue);
      expect(h.app.mfaPending, isFalse);
      expect(await h.app.tokens.read(), 'session-after-mfa');
      expect(h.app.mfaEnabled, isTrue);
      expect(h.db.currentUserId, meUserId);
      // the ticket was never written anywhere
      final stored = jsonEncode(await h.db.db.query('kv'));
      expect(stored.contains('ticket-1'), isFalse);
    });

    test('a recovery code is sent as typed (upper-cased)', () async {
      await h.app.login('rahul@gupta.demo', 'demo12345');
      await h.app.verifyMfa('7k2q-9xmd');
      expect(mfa.verifies.last['code'], '7K2Q-9XMD');
      expect(h.app.signedIn, isTrue);
    });

    test('an expired ticket ends the two-factor step', () async {
      await h.app.login('rahul@gupta.demo', 'demo12345');
      mfa.expired = true;
      await expectLater(h.app.verifyMfa('123456'), throwsA(isA<ApiException>().having((e) => e.code, 'code', 'mfa_expired')));
      expect(h.app.mfaPending, isFalse);
      await expectLater(h.app.verifyMfa('123456'), throwsA(isA<ApiException>().having((e) => e.code, 'code', 'mfa_expired')));
      expect(mfa.verifies, hasLength(1), reason: 'no ticket, no request');
    });

    test('locked (429) ends the two-factor step', () async {
      await h.app.login('rahul@gupta.demo', 'demo12345');
      mfa.wrong = 5;
      await expectLater(
          h.app.verifyMfa('123456'), throwsA(isA<ApiException>().having((e) => e.status, 'status', 429).having((e) => e.code, 'code', 'locked')));
      expect(h.app.mfaPending, isFalse);
      expect(h.app.signedIn, isFalse);
    });

    test('two-factor not set up yet: the ticket is kept for the setup step, no session', () async {
      mfa = MfaServer(h.server, setupRequired: true);
      final step = await h.app.login('admin@dukaandesk.in', 'demo12345');
      expect(step, LoginStep.mfaSetupRequired);
      expect(h.app.mfaPending, isTrue);
      expect(h.app.signedIn, isFalse);
      expect(await h.app.tokens.read(), isNull);
    });

    test('signing in as someone else wipes the previous person\'s data', () async {
      await h.db.setJson('me', {'user': {'id': 'someone-else'}});
      await h.db.putRow('contacts', {'id': 'c1', 'name': 'Their customer'});
      h.db.currentUserId = 'someone-else';
      await h.store.create('contacts', {'name': 'Their offline lead'});
      await h.app.login('rahul@gupta.demo', 'demo12345');
      await h.app.verifyMfa('123456');
      expect(await h.db.rows('contacts'), isEmpty);
      expect(await h.db.ops(), isEmpty);
    });
  });

  group('screens', () {
    setUpAll(() async {
      ddUseGoogleFonts = false;
      await initializeDateFormatting();
    });

    Future<(Harness, MfaServer)> boot(WidgetTester tester, {bool setup = false}) async {
      late Harness h;
      late MfaServer m;
      await tester.runAsync(() async {
        h = await makeHarness(noIsolate: true, signedIn: false);
        m = MfaServer(h.server, setupRequired: setup);
        await h.app.boot();
      });
      return (h, m);
    }

    Future<void> settle(WidgetTester tester) async {
      await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 200)));
      await tester.pumpAndSettle();
    }

    testWidgets('code screen: wrong code, recovery code option, back, then sign in', (tester) async {
      final (h, _) = await boot(tester);
      await tester.pumpWidget(DukaanDeskApp(app: h.app));
      await tester.pumpAndSettle();
      await tester.enterText(find.byKey(const Key('login-email')), 'rahul@gupta.demo');
      await tester.enterText(find.byKey(const Key('login-password')), 'demo12345');
      await tester.tap(find.byKey(const Key('login-go')));
      await settle(tester);

      expect(find.byKey(const Key('mfa-title')), findsOneWidget);
      expect(find.text('Enter the 6-digit code from your authenticator app.'), findsOneWidget);
      expect(find.byKey(const Key('login-password')), findsNothing);

      // too short: checked on the phone, nothing sent
      await tester.enterText(find.byKey(const Key('mfa-code')), '12');
      await tester.tap(find.byKey(const Key('mfa-verify')));
      await settle(tester);
      expect(find.text('Enter the 6 digits from the app.'), findsOneWidget);

      await tester.enterText(find.byKey(const Key('mfa-code')), '999999');
      await tester.tap(find.byKey(const Key('mfa-verify')));
      await settle(tester);
      expect(find.text("That code isn't right. Try the newest code."), findsOneWidget);

      await tester.tap(find.byKey(const Key('mfa-use-recovery')));
      await tester.pumpAndSettle();
      expect(find.text('Recovery code'), findsOneWidget);
      await tester.tap(find.byKey(const Key('mfa-use-recovery')));
      await tester.pumpAndSettle();
      expect(find.text('6-digit code'), findsOneWidget);

      await tester.enterText(find.byKey(const Key('mfa-code')), '123456');
      await tester.tap(find.byKey(const Key('mfa-verify')));
      await settle(tester);
      expect(h.app.signedIn, isTrue);
      expect(find.byKey(const Key('mfa-title')), findsNothing);
      await tester.runAsync(h.close);
    });

    testWidgets('an expired ticket goes back to the password with a message', (tester) async {
      final (h, m) = await boot(tester);
      await tester.pumpWidget(DukaanDeskApp(app: h.app));
      await tester.pumpAndSettle();
      await tester.enterText(find.byKey(const Key('login-email')), 'rahul@gupta.demo');
      await tester.enterText(find.byKey(const Key('login-password')), 'demo12345');
      await tester.tap(find.byKey(const Key('login-go')));
      await settle(tester);
      m.expired = true;
      await tester.enterText(find.byKey(const Key('mfa-code')), '123456');
      await tester.tap(find.byKey(const Key('mfa-verify')));
      await settle(tester);
      expect(find.byKey(const Key('login-password')), findsOneWidget);
      expect(find.text('That took too long. Sign in with your password again.'), findsOneWidget);
      await tester.runAsync(h.close);
    });

    testWidgets('locked goes back to the password with the 15-minute message', (tester) async {
      final (h, m) = await boot(tester);
      await tester.pumpWidget(DukaanDeskApp(app: h.app));
      await tester.pumpAndSettle();
      await tester.enterText(find.byKey(const Key('login-email')), 'rahul@gupta.demo');
      await tester.enterText(find.byKey(const Key('login-password')), 'demo12345');
      await tester.tap(find.byKey(const Key('login-go')));
      await settle(tester);
      m.wrong = 5;
      await tester.enterText(find.byKey(const Key('mfa-code')), '123456');
      await tester.tap(find.byKey(const Key('mfa-verify')));
      await settle(tester);
      expect(find.byKey(const Key('login-password')), findsOneWidget);
      expect(find.text('Too many wrong codes. Try again in 15 minutes.'), findsOneWidget);
      await tester.runAsync(h.close);
    });

    testWidgets('setup required opens the setup step, not the code step', (tester) async {
      final (h, _) = await boot(tester, setup: true);
      h.server.routes['POST /api/auth/2fa/setup'] =
          (req) => _json({'secret': 'JBSWY3DPEHPK3PXP', 'otpauth_url': 'otpauth://totp/DukaanDesk:admin%40dukaandesk.in?secret=JBSWY3DPEHPK3PXP'});
      await tester.pumpWidget(DukaanDeskApp(app: h.app));
      await tester.pumpAndSettle();
      await tester.enterText(find.byKey(const Key('login-email')), 'admin@dukaandesk.in');
      await tester.enterText(find.byKey(const Key('login-password')), 'demo12345');
      await tester.tap(find.byKey(const Key('login-go')));
      await settle(tester);
      expect(find.byKey(const Key('setup-title')), findsOneWidget);
      expect(find.byKey(const Key('mfa-code')), findsNothing);
      expect(h.app.signedIn, isFalse);
      await tester.runAsync(h.close);
    });

    testWidgets('Settings shows whether two-factor is on and where it is changed', (tester) async {
      late Harness h;
      await tester.runAsync(() async {
        h = await makeHarness(noIsolate: true);
        await h.db.setJson('me', {...h.server.me(), 'mfa_enabled': true});
        h.server.routes['GET /api/me'] = (req) => _json({...h.server.me(), 'mfa_enabled': true});
        await h.app.boot();
      });
      await tester.pumpWidget(DukaanDeskApp(app: h.app, home: const SettingsScreen()));
      await settle(tester);
      expect(find.text('Two-factor sign-in is on'), findsOneWidget);
      expect(find.text('Two-factor sign-in is turned on or off in the DukaanDesk web app.'), findsOneWidget);

      await tester.runAsync(() async {
        h.server.routes['GET /api/me'] = (req) => _json({...h.server.me(), 'mfa_enabled': false});
        await h.app.refreshMe();
      });
      await tester.pumpAndSettle();
      expect(find.text('Two-factor sign-in is off'), findsOneWidget);
      await tester.runAsync(h.close);
    });
  });
}
