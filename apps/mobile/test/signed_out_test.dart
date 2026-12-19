import 'dart:convert';

import 'package:dukaandesk/app.dart';
import 'package:dukaandesk/core/api_client.dart';
import 'package:dukaandesk/core/i18n.dart';
import 'package:dukaandesk/core/token_store.dart';
import 'package:dukaandesk/screens/login_screen.dart';
import 'package:dukaandesk/screens/settings_screen.dart';
import 'package:dukaandesk/state/app_state.dart';
import 'package:dukaandesk/sync/sync_service.dart';
import 'package:dukaandesk/theme/dukaandesk_theme.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:intl/date_symbol_data_local.dart';
import 'package:material_ui/material_ui.dart';

import 'helpers.dart';

http.Response _json(Object o, [int status = 200]) =>
    http.Response(jsonEncode(o), status, headers: {'content-type': 'application/json; charset=utf-8'});

http.Response _mfaSetup401(http.Request _) =>
    _json({'error': 'mfa_setup_required', 'message': 'Your business asks everyone to set up two-factor sign-in'}, 401);
http.Response _signedOut401(http.Request _) => _json({'error': 'unauthorized', 'message': 'Please sign in again'}, 401);

/// Every op the server received, from every batch.
List<String> _sentNames(FakeServer s) => [for (final b in s.syncBatches) for (final o in b) ((o['data'] as Map?)?['name'] ?? '').toString()];

void main() {
  group('ApiClient 401', () {
    test('only a call made with the session token reports the session as over', () async {
      final seen = <String>[];
      final client = MockClient((req) async => _mfaSetup401(req));
      final withToken = ApiClient(baseUrl: 'http://x', client: client, tokenGetter: () => 'tok', onUnauthorized: (e) => seen.add(e.code));
      final noToken = ApiClient(baseUrl: 'http://x', client: client, onUnauthorized: (e) => seen.add('no-token ${e.code}'));
      await expectLater(withToken.get('/me'), throwsA(isA<ApiException>().having((e) => e.isMfaSetupRequired, 'mfa setup', isTrue)));
      await expectLater(noToken.post('/auth/login', {}), throwsA(isA<ApiException>()));
      expect(seen, ['mfa_setup_required'], reason: 'a wrong password or code at sign-in is not a sign-out');
    });
  });

  group('signed out by the server', () {
    late Harness h;
    setUp(() async {
      h = await makeHarness();
      await h.app.boot();
      await h.app.idle();
    });
    tearDown(() => h.close());

    Future<void> queueOfflineLead(String name) async {
      h.server.offline = true;
      await h.store.create('contacts', {'name': name});
      h.server.offline = false;
    }

    test('401 mfa_setup_required during sync: clean sign-out, queued changes kept, sent after the same person signs in', () async {
      await queueOfflineLead('Offline lead');
      expect(await h.db.ops(), hasLength(1));
      h.server.routes['POST /api/sync'] = _mfaSetup401;

      final r = await h.sync.syncNow(force: true);
      expect(r.error, isNotNull);
      expect(h.app.signedIn, isFalse);
      expect(h.app.sessionExpired, isTrue);
      expect(h.app.signOutReason, SignOutReason.mfaSetupRequired);
      await h.app.idle();
      expect(await h.app.tokens.read(), isNull, reason: 'the old session is gone from the phone');
      expect(h.db.currentUserId, isNull);
      final ops = await h.db.ops();
      expect(ops, hasLength(1), reason: 'the queued change is kept');
      expect(ops.single.status, 'pending');
      expect(await h.db.rows('contacts'), isNotEmpty);
      expect(h.app.user['email'], 'rahul@gupta.demo', reason: 'kept for the sign-in screen');

      // Nothing goes out while signed out, even on "Sync now" or a network change.
      h.server.routes.remove('POST /api/sync');
      final before = h.server.requests.length;
      await h.sync.syncNow(force: true);
      expect(h.server.requests.length, before);

      // The same person signs in again (after setting up two-factor; here a plain token).
      h.server.routes['POST /api/auth/login'] = (req) => _json({'user': h.server.me()['user'], 'token': 'fresh-token'});
      expect(await h.app.login('rahul@gupta.demo', 'demo12345'), LoginStep.done);
      await h.app.idle();
      expect(h.app.signedIn, isTrue);
      expect(h.app.sessionExpired, isFalse);
      expect(h.app.signOutReason, SignOutReason.none);
      expect(await h.app.tokens.read(), 'fresh-token');
      expect(_sentNames(h.server), ['Offline lead']);
      expect(await h.db.ops(), isEmpty);
      expect(await h.db.getKv('signed_out'), isNull);
    });

    test('a different person signing in on the same phone never sends the previous queue', () async {
      await queueOfflineLead('Rahul\'s offline lead');
      h.server.routes['GET /api/me'] = _signedOut401; // e.g. after a password reset
      await h.app.refreshOnline();
      expect(h.app.signedIn, isFalse);
      expect(h.app.signOutReason, SignOutReason.sessionEnded);
      await h.app.idle();
      expect(await h.db.ops(), hasLength(1));

      final priya = {'id': 'user-priya', 'name': 'Priya Shah', 'email': 'priya@gupta.demo', 'role': 'sales', 'language': 'en'};
      h.server.routes['POST /api/auth/login'] = (req) => _json({'user': priya, 'token': 'priya-token'});
      h.server.routes['GET /api/me'] = (req) => _json({...h.server.me(), 'user': priya});
      await h.app.login('priya@gupta.demo', 'demo12345');
      await h.app.idle();
      expect(h.app.userId, 'user-priya');
      expect(h.db.currentUserId, 'user-priya');
      expect(await h.db.ops(), isEmpty, reason: "the previous person's queue went with their data");
      expect(_sentNames(h.server), isNot(contains("Rahul's offline lead")));
      expect(await h.db.rows('contacts'), everyElement(isNot(containsPair('name', "Rahul's offline lead"))));
    });

    test('after a restart the sign-in screen still says why, and the queue is still there', () async {
      await queueOfflineLead('Offline lead');
      h.server.routes['GET /api/me'] = _mfaSetup401;
      await h.app.refreshMe().catchError((_) {});
      await h.app.idle();

      // A fresh start of the app on the same phone (same database, token already removed).
      final sync2 = SyncService(store: h.store, api: h.api, autoRetry: false);
      final app2 = AppState(
          db: h.db, tokens: MemoryTokenStore(await h.app.tokens.read()), prefs: MemoryPrefs()..m['lang'] = 'en',
          api: h.api, store: h.store, sync: sync2, strings: AppStrings());
      await app2.boot();
      expect(app2.signedIn, isFalse);
      expect(app2.sessionExpired, isTrue);
      expect(app2.signOutReason, SignOutReason.mfaSetupRequired);
      expect(app2.user['email'], 'rahul@gupta.demo');
      expect(await h.db.ops(), hasLength(1));
      sync2.dispose();
      h.api.onUnauthorized = null;
    });

    test('a wrong password while signed out does not change anything', () async {
      h.server.routes['GET /api/me'] = _signedOut401;
      await h.app.refreshOnline();
      await h.app.idle();
      h.server.routes['POST /api/auth/login'] = (req) => _json({'error': 'bad_login', 'message': 'Email or password is wrong'}, 401);
      await expectLater(h.app.login('rahul@gupta.demo', 'nope'), throwsA(isA<ApiException>()));
      expect(h.app.signOutReason, SignOutReason.sessionEnded);
      expect(h.app.sessionExpired, isTrue);
    });
  });

  group('screens', () {
    setUpAll(() async {
      ddUseGoogleFonts = false;
      await initializeDateFormatting();
    });

    Future<void> settle(WidgetTester tester) async {
      await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 300)));
      await tester.pumpAndSettle();
    }

    testWidgets('401 mfa_setup_required closes open screens and shows sign-in with a note', (tester) async {
      late Harness h;
      await tester.runAsync(() async {
        h = await makeHarness(noIsolate: true);
        await h.app.boot();
        await h.app.idle();
      });
      await tester.pumpWidget(DukaanDeskApp(app: h.app));
      await settle(tester);
      expect(find.byType(LoginScreen), findsNothing);

      // A screen opened on top of the home screen.
      final nav = tester.state<NavigatorState>(find.byType(Navigator).first);
      nav.push(MaterialPageRoute<void>(builder: (_) => const SettingsScreen()));
      await settle(tester);
      expect(find.byType(SettingsScreen), findsOneWidget);

      await tester.runAsync(() async {
        h.server.routes['GET /api/me'] = _mfaSetup401;
        await h.app.refreshOnline();
        await h.app.idle();
      });
      await settle(tester);
      expect(find.byType(SettingsScreen), findsNothing);
      expect(find.byType(LoginScreen), findsOneWidget);
      expect(find.byKey(const Key('signed-out-note')), findsOneWidget);
      expect(
          find.text('Your business now asks everyone to turn on two-factor sign-in. Sign in to set it up. Your saved changes are safe.'),
          findsOneWidget);
      expect(find.text('rahul@gupta.demo'), findsOneWidget, reason: 'email filled in');
      await tester.runAsync(h.close);
    });

    testWidgets('a plain 401 (password reset elsewhere) shows the signed-out note', (tester) async {
      late Harness h;
      await tester.runAsync(() async {
        h = await makeHarness(noIsolate: true);
        await h.app.boot();
        await h.app.idle();
      });
      await tester.pumpWidget(DukaanDeskApp(app: h.app));
      await settle(tester);
      await tester.runAsync(() async {
        h.server.routes['GET /api/me'] = _signedOut401;
        await h.app.refreshOnline();
        await h.app.idle();
      });
      await settle(tester);
      expect(find.text('You were signed out. Sign in again with the same account and your saved changes will sync.'), findsOneWidget);
      await tester.runAsync(h.close);
    });
  });
}
