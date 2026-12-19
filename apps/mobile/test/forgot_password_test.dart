import 'dart:convert';

import 'package:dukaandesk/app.dart';
import 'package:dukaandesk/theme/dukaandesk_theme.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:intl/date_symbol_data_local.dart';
import 'package:material_ui/material_ui.dart';

import 'helpers.dart';

http.Response _json(Object o, [int status = 200]) =>
    http.Response(jsonEncode(o), status, headers: {'content-type': 'application/json; charset=utf-8'});

const _neutral = 'If that email has an account, a reset link is on its way. Open it on any device within 30 minutes.';

void main() {
  setUpAll(() async {
    ddUseGoogleFonts = false;
    await initializeDateFormatting();
  });

  Future<(Harness, List<Map<String, dynamic>>)> boot(WidgetTester tester, {int status = 200}) async {
    late Harness h;
    final sent = <Map<String, dynamic>>[];
    await tester.runAsync(() async {
      h = await makeHarness(noIsolate: true, signedIn: false);
      h.server.routes['POST /api/auth/password/forgot'] = (req) {
        sent.add({...Map<String, dynamic>.from(jsonDecode(req.body) as Map), '_auth': req.headers['authorization']});
        if (status == 429) return _json({'error': 'rate_limited', 'message': 'Slow down'}, 429);
        // The server's own wording differs; the app shows its fixed neutral message.
        return _json({'ok': true, 'message': 'server text'}, status);
      };
      await h.app.boot();
    });
    return (h, sent);
  }

  Future<void> settle(WidgetTester tester) async {
    await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 200)));
    await tester.pumpAndSettle();
  }

  Future<void> openForgot(WidgetTester tester, Harness h, {String typed = ''}) async {
    await tester.pumpWidget(DukaanDeskApp(app: h.app));
    await tester.pumpAndSettle();
    if (typed.isNotEmpty) await tester.enterText(find.byKey(const Key('login-email')), typed);
    await tester.tap(find.byKey(const Key('login-forgot')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('forgot-title')), findsOneWidget);
  }

  testWidgets('Forgot password? sends the email and shows the neutral message', (tester) async {
    final (h, sent) = await boot(tester);
    await openForgot(tester, h, typed: 'rahul@gupta.demo');
    expect(find.text('rahul@gupta.demo'), findsOneWidget, reason: 'the email typed on sign-in is carried over');
    await tester.tap(find.byKey(const Key('forgot-send')));
    await settle(tester);
    expect(sent, [
      {'email': 'rahul@gupta.demo', '_auth': null},
    ]);
    expect(find.text(_neutral), findsOneWidget);
    expect(find.text('server text'), findsNothing);
    expect(find.byKey(const Key('forgot-email')), findsNothing);

    await tester.tap(find.byKey(const Key('forgot-done')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('login-password')), findsOneWidget);
    await tester.runAsync(h.close);
  });

  testWidgets('the same message whatever the server says about the email', (tester) async {
    final (h, sent) = await boot(tester, status: 404);
    await openForgot(tester, h);
    await tester.enterText(find.byKey(const Key('forgot-email')), '  nobody@nowhere.in ');
    await tester.tap(find.byKey(const Key('forgot-send')));
    await settle(tester);
    expect(sent.single['email'], 'nobody@nowhere.in');
    expect(find.text(_neutral), findsOneWidget);
    await tester.runAsync(h.close);
  });

  testWidgets('a malformed email is caught on the phone; too many tries says wait', (tester) async {
    final (h, sent) = await boot(tester, status: 429);
    await openForgot(tester, h);
    await tester.enterText(find.byKey(const Key('forgot-email')), 'rahul');
    await tester.tap(find.byKey(const Key('forgot-send')));
    await settle(tester);
    expect(find.text('Enter your email, like name@shop.in.'), findsOneWidget);
    expect(sent, isEmpty);

    await tester.enterText(find.byKey(const Key('forgot-email')), 'rahul@gupta.demo');
    await tester.tap(find.byKey(const Key('forgot-send')));
    await settle(tester);
    expect(find.text('Too many tries. Wait a few minutes and try again.'), findsOneWidget);
    expect(find.text(_neutral), findsNothing);
    await tester.runAsync(h.close);
  });

  testWidgets('offline says so and sends nothing twice', (tester) async {
    final (h, sent) = await boot(tester);
    h.server.offline = true;
    await openForgot(tester, h);
    await tester.enterText(find.byKey(const Key('forgot-email')), 'rahul@gupta.demo');
    await tester.tap(find.byKey(const Key('forgot-send')));
    await settle(tester);
    expect(find.byKey(const Key('forgot-error')), findsOneWidget);
    expect(find.text(_neutral), findsNothing);
    expect(sent, isEmpty);

    await tester.tap(find.byKey(const Key('forgot-back')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('login-password')), findsOneWidget);
    await tester.runAsync(h.close);
  });

  testWidgets('Hindi', (tester) async {
    late Harness h;
    await tester.runAsync(() async {
      h = await makeHarness(noIsolate: true, signedIn: false, lang: 'hi');
      await h.app.boot();
    });
    await tester.pumpWidget(DukaanDeskApp(app: h.app));
    await tester.pumpAndSettle();
    expect(find.text('पासवर्ड भूल गए?'), findsOneWidget);
    await tester.runAsync(h.close);
  });
}
