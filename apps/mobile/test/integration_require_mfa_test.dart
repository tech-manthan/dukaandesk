// Business-wide two-factor against the real local API (apps/api on localhost:8080).
// Makes a new business (POST /auth/signup) whose owner turns two-factor on and then
// requires it for everyone. A sales person signed in on the phone with a change still
// queued is signed out by the next sync (401 mfa_setup_required), sets two-factor up
// in the app's sign-in flow, and the queued change goes out after they're back in.
// Run with: flutter test --tags integration --run-skipped test/integration_require_mfa_test.dart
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
const _password = 'demo12345';

/// Codes for one authenticator secret, each 30-second step used once (the server
/// accepts one step either side of now, each step once per person).
class _Authenticator {
  _Authenticator(String secret) : key = base32Decode(secret);
  final List<int> key;
  int last = 0;

  Future<String> next() async {
    while (true) {
      final cur = totpStep(DateTime.now());
      for (final st in [cur - 1, cur, cur + 1]) {
        if (st > last) {
          last = st;
          return totpAt(key, st);
        }
      }
      await Future<void>.delayed(const Duration(seconds: 2));
    }
  }
}

/// The API allows 10 sign-in tries a minute from one address; when other integration
/// tests ran just before, wait for the window instead of failing.
Future<T> _paced<T>(Future<T> Function() call) async {
  for (var i = 0;; i++) {
    try {
      return await call();
    } on ApiException catch (e) {
      if (e.code != 'too_many' || i >= 8) rethrow;
      await Future<void>.delayed(const Duration(seconds: 10));
    }
  }
}

void main() {
  test('required two-factor: signed out with changes queued, set up in the app, changes sync after', () async {
    sqfliteFfiInit();
    final client = http.Client();
    final raw = ApiClient(baseUrl: _base, client: client);
    ApiClient as(String t) => ApiClient(baseUrl: _base, client: client, tokenGetter: () => t);
    final stamp = DateTime.now().millisecondsSinceEpoch;
    final ownerEmail = 'it-owner-$stamp@it.test';
    final staffEmail = 'it-sales-$stamp@it.test';

    // 1. A new business; its owner turns two-factor on (setup + enable while signed in).
    final signup = await _paced(() => raw.post('/auth/signup', {
      'business': 'IT Required 2FA $stamp',
      'name': 'IT Owner',
      'email': ownerEmail,
      'phone': '98${(stamp % 100000000).toString().padLeft(8, '0')}',
      'password': _password,
      'state_code': '27',
    })) as Map;
    var ownerToken = signup['token'] as String;
    final ownerSetup = await _paced(() => as(ownerToken).post('/auth/2fa/setup', {})) as Map;
    final ownerApp = _Authenticator(ownerSetup['secret'] as String);
    final ownerOn = await _paced(() async => as(ownerToken).post('/auth/2fa/enable', {'code': await ownerApp.next()})) as Map;
    ownerToken = ownerOn['token'] as String;

    // 2. A sales person, and the phone they sign in on.
    await as(ownerToken).post('/staff', {'name': 'IT Sales', 'email': staffEmail, 'password': _password, 'role': 'sales'});
    final db = await LocalDb.open(factory: databaseFactoryFfi, path: inMemoryDatabasePath, singleInstance: false);
    final api = ApiClient(baseUrl: _base, client: client);
    final store = LocalStore(db);
    final sync = SyncService(store: store, api: api, autoRetry: false);
    final tokens = MemoryTokenStore();
    final app = AppState(db: db, tokens: tokens, prefs: MemoryPrefs()..m['lang'] = 'en', api: api, store: store, sync: sync, strings: AppStrings());
    var requireOn = false;
    addTearDown(() async {
      await app.idle();
      await sync.halt();
      sync.dispose();
      await db.close();
      if (requireOn) {
        try {
          await _paced(() async => as(ownerToken).put('/security/require-2fa', {'on': false, 'code': await ownerApp.next()}));
        } catch (_) {}
      }
      client.close();
    });
    await app.boot();
    expect(await _paced(() => app.login(staffEmail, _password)), LoginStep.done);
    await app.idle();
    final staffId = app.userId;

    // An offline change waits in the outbox.
    final contact = await store.create('contacts', {'name': 'IT Queued $stamp', 'phone': '97${(stamp % 100000000).toString().padLeft(8, '0')}'});
    expect(await db.ops(), hasLength(1));

    // 3. The owner now requires two-factor for everyone.
    final rule = await _paced(() async => as(ownerToken).put('/security/require-2fa', {'on': true, 'code': await ownerApp.next()})) as Map;
    requireOn = true;
    expect(rule['require_mfa'], isTrue);
    expect(rule['without_mfa'], 1);

    // 4. The next sync is refused: the phone signs out cleanly and keeps the change.
    final r = await sync.syncNow(force: true);
    expect(r.error, isNotNull);
    expect(app.signedIn, isFalse);
    expect(app.signOutReason, SignOutReason.mfaSetupRequired);
    await app.idle();
    expect(await tokens.read(), isNull);
    expect(await db.ops(), hasLength(1));

    // 5. Signing in again starts the setup in the app.
    expect(await _paced(() => app.login(staffEmail, _password)), LoginStep.mfaSetupRequired);
    expect(await tokens.read(), isNull);
    final info = await _paced(app.startMfaSetup);
    expect(info.otpauthUrl, startsWith('otpauth://totp/'));
    expect(info.account, staffEmail);
    final staffApp = _Authenticator(info.secret);
    await expectLater(_paced(() => app.enableMfa('000000')), throwsA(isA<ApiException>().having((e) => e.code, 'code', 'bad_code')));
    final codes = await _paced(() async => app.enableMfa(await staffApp.next()));
    expect(codes, hasLength(10));
    expect(app.signedIn, isFalse, reason: 'recovery codes are shown first');
    await app.finishMfaSetup();
    expect(app.signedIn, isTrue);
    expect(app.userId, staffId);
    expect(app.mfaEnabled, isTrue);
    await app.idle();

    // 6. The queued change went out under the new session (the same person).
    if ((await db.ops()).isNotEmpty) await sync.syncNow(force: true);
    final left = await db.ops();
    expect(left, isEmpty, reason: left.map((o) => '${o.entity} ${o.action}: ${o.lastError}').join('; '));
    final serverId = await store.resolveId(contact['id'] as String);
    expect(serverId, isNot(contact['id']));
    final onServer = await as((await tokens.read())!).get('/contacts/$serverId') as Map;
    expect(onServer['name'], 'IT Queued $stamp');

    // 7. The second sign-in asks for the code, not setup.
    expect(await _paced(() => app.login(staffEmail, _password)), LoginStep.mfaRequired);
    app.cancelMfa();

    // Turn the rule off again (the business itself stays, as signups can't be deleted).
    await _paced(() async => as(ownerToken).put('/security/require-2fa', {'on': false, 'code': await ownerApp.next()}));
    requireOn = false;
    await as(ownerToken).delete('/contacts/$serverId');
  }, timeout: const Timeout(Duration(minutes: 6)));
}
