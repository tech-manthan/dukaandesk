// Two-factor sign-in against the real local API (apps/api on localhost:8080 with the
// demo seed). Turns two-factor on for the demo user sunil@gupta.demo, signs in through
// AppState with an app code and with a recovery code, then turns it off again.
// Run with: flutter test --tags integration --run-skipped test/integration_mfa_test.dart
@Tags(['integration'])
library;


import 'package:dukaandesk/core/api_client.dart';
import 'package:dukaandesk/core/i18n.dart';
import 'package:dukaandesk/core/token_store.dart';
import 'package:dukaandesk/data/local_db.dart';
import 'package:dukaandesk/data/local_store.dart';
import 'package:dukaandesk/state/app_state.dart';
import 'package:dukaandesk/sync/sync_service.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

import 'totp.dart';

const _base = String.fromEnvironment('IT_API_URL', defaultValue: 'http://localhost:8080');
const _email = 'sunil@gupta.demo';
const _password = 'demo12345';

void main() {
  test('two-factor sign-in: wrong code, app code, recovery code; then turned off', () async {
    sqfliteFfiInit();
    final client = http.Client();
    final raw = ApiClient(baseUrl: _base, client: client);
    List<int>? key;
    var lastStep = 0;

    /// A code for a 30-second step the server hasn't seen yet (it accepts one step
    /// either side of now, each step once).
    Future<String> nextCode() async {
      while (true) {
        final cur = totpStep(DateTime.now());
        for (final st in [cur - 1, cur, cur + 1]) {
          if (st > lastStep) {
            lastStep = st;
            return totpAt(key!, st);
          }
        }
        await Future<void>.delayed(const Duration(seconds: 2));
      }
    }

    // 1. Signed in with the password only, turn two-factor on (the API's setup + enable).
    final first = await raw.post('/auth/login', {'email': _email, 'password': _password}) as Map;
    expect(first['mfa_required'], isNull, reason: 'two-factor already on for $_email: turn it off first');
    var token = first['token'] as String;
    ApiClient as(String t) => ApiClient(baseUrl: _base, client: client, tokenGetter: () => t);

    final setup = await as(token).post('/auth/2fa/setup', {}) as Map;
    key = base32Decode(setup['secret'] as String);
    expect(setup['otpauth_url'], startsWith('otpauth://totp/'));
    final enabled = await as(token).post('/auth/2fa/enable', {'code': await nextCode()}) as Map;
    token = enabled['token'] as String; // turning it on ends other sessions
    final recovery = (enabled['recovery_codes'] as List).cast<String>();
    expect(recovery, hasLength(10));

    addTearDown(() async {
      // 4. Turn it off again so the demo user is as before, whatever happened above.
      try {
        await as(token).post('/auth/2fa/disable', {'password': _password, 'code': await nextCode()});
      } on ApiException catch (e) {
        if (e.isAuth) {
          final l = await raw.post('/auth/login', {'email': _email, 'password': _password}) as Map;
          final v = await raw.post('/auth/login/verify', {'mfa_token': l['mfa_token'], 'code': await nextCode()}) as Map;
          await as(v['token'] as String).post('/auth/2fa/disable', {'password': _password, 'code': await nextCode()});
        } else {
          rethrow;
        }
      }
      final check = await raw.post('/auth/login', {'email': _email, 'password': _password}) as Map;
      expect(check['token'], isNotNull, reason: 'two-factor is off again');
      client.close();
    });

    // 2. The phone's sign-in: password, a wrong code, then the app code.
    final db = await LocalDb.open(factory: databaseFactoryFfi, path: inMemoryDatabasePath, singleInstance: false);
    final api = ApiClient(baseUrl: _base, client: client);
    final store = LocalStore(db);
    final sync = SyncService(store: store, api: api, autoRetry: false);
    final tokens = MemoryTokenStore();
    final app = AppState(db: db, tokens: tokens, prefs: MemoryPrefs()..m['lang'] = 'en', api: api, store: store, sync: sync, strings: AppStrings());
    addTearDown(() async {
      await app.idle();
      await sync.halt();
      sync.dispose();
      await db.close();
    });
    await app.boot();

    expect(await app.login(_email, _password), LoginStep.mfaRequired);
    expect(await tokens.read(), isNull);
    await expectLater(app.verifyMfa('000000'), throwsA(isA<ApiException>().having((e) => e.code, 'code', 'bad_code')));
    expect(app.mfaPending, isTrue);
    await app.verifyMfa(await nextCode());
    expect(app.signedIn, isTrue);
    expect(app.user['email'], _email);
    expect(app.mfaEnabled, isTrue, reason: '/api/me mfa_enabled');
    expect(db.currentUserId, app.userId);
    token = (await tokens.read())!;
    expect((await as(token).get('/me') as Map)['mfa_enabled'], isTrue);

    // 3. Again with a recovery code (typed in lower case; the app upper-cases it).
    await app.idle();
    expect(await app.login(_email, _password), LoginStep.mfaRequired);
    await app.verifyMfa(recovery.first.toLowerCase());
    expect(app.signedIn, isTrue);
    token = (await tokens.read())!;
    // ...which works once.
    expect(await app.login(_email, _password), LoginStep.mfaRequired);
    await expectLater(app.verifyMfa(recovery.first), throwsA(isA<ApiException>().having((e) => e.code, 'code', 'bad_code')));
    app.cancelMfa();
  }, timeout: const Timeout(Duration(minutes: 3)));
}
