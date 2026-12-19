import 'dart:async';

import 'package:flutter/foundation.dart';

import '../core/api_client.dart';
import '../core/config.dart';
import '../core/i18n.dart';
import '../core/token_store.dart';
import '../data/local_db.dart';
import '../data/local_store.dart';
import '../sync/sync_service.dart';

/// Small settings that aren't secret (server address, language).
abstract class Prefs {
  String? getString(String key);
  Future<void> setString(String key, String? value);
}

class MemoryPrefs implements Prefs {
  final Map<String, String> m = {};
  @override
  String? getString(String key) => m[key];
  @override
  Future<void> setString(String key, String? value) async => value == null ? m.remove(key) : m[key] = value;
}

class DbStringsCache implements StringsCache {
  DbStringsCache(this.db);
  final LocalDb db;
  @override
  Future<Map<String, String>?> load(String lang) async {
    final j = await db.getJson('i18n:$lang');
    if (j is! Map) return null;
    return {for (final e in j.entries) e.key.toString(): e.value.toString()};
  }

  @override
  Future<void> save(String lang, Map<String, String> strings) => db.setJson('i18n:$lang', strings);
}

/// What the password step asked for next.
enum LoginStep {
  /// Signed in.
  done,

  /// Two-factor is on: ask for the 6-digit code (or a recovery code), then [AppState.verifyMfa].
  mfaRequired,

  /// A super-admin without two-factor: it has to be set up in the web app first.
  mfaSetupRequired,
}

/// Who is signed in, what the business has switched on, and the shared services.
class AppState extends ChangeNotifier {
  AppState({
    required this.db,
    required this.tokens,
    required this.prefs,
    required this.api,
    required this.store,
    required this.sync,
    required this.strings,
    this.clearLocalFiles,
  }) {
    api.tokenGetter = tokens.read;
    api.onUnauthorized = _onUnauthorized;
  }

  final LocalDb db;
  final TokenStore tokens;
  final Prefs prefs;
  final ApiClient api;
  final LocalStore store;
  final SyncService sync;
  final AppStrings strings;

  /// Deletes media waiting on the phone (visit photos, voice notes in the temp
  /// folder) when the account's data goes. main() passes one; tests may not.
  final Future<void> Function()? clearLocalFiles;

  Map<String, dynamic>? me;
  bool signedIn = false;
  bool ready = false;
  bool sessionExpired = false;

  /// The local database couldn't be read at start-up (its key was gone) and started
  /// empty. Shown once as a banner: changes waiting to sync may be lost.
  bool storageReset = false;

  /// Two-factor ticket from the password step (5 minutes, memory only, never stored).
  String? _mfaToken;
  bool get mfaPending => _mfaToken != null;

  /// /api/me says two-factor sign-in is on for this user (turned on in the web app).
  bool get mfaEnabled => me?['mfa_enabled'] == true;

  Map<String, dynamic> get user => Map<String, dynamic>.from((me?['user'] as Map?) ?? const {});
  Map<String, dynamic> get tenant => Map<String, dynamic>.from((me?['tenant'] as Map?) ?? const {});
  String get userId => (user['id'] ?? '').toString();
  String get userName => (user['name'] ?? '').toString();
  String get firstName => userName.split(' ').first;
  Map<String, dynamic> get permissions => Map<String, dynamic>.from((me?['permissions'] as Map?) ?? const {});

  /// Feature flag from /api/me. Unknown = off.
  bool on(String key) => (me?['flags'] as Map?)?[key] == true;

  /// The module's display name from the catalog (for the "switched off" panel).
  String featureName(String key) {
    final feats = ((me?['catalog'] as Map?)?['features'] as List?) ?? const [];
    for (final f in feats) {
      if (f is Map && f['key'] == key) return ((strings.isHindi ? f['nameHi'] : null) ?? f['name'] ?? key).toString();
    }
    return key;
  }

  String get baseUrl => api.baseUrl;

  /// Start-up: settings, cached session, cached strings. Works offline.
  Future<void> boot() async {
    final url = prefs.getString('api_url');
    if (url != null && url.isNotEmpty) api.baseUrl = url;
    await strings.setLanguage(prefs.getString('lang') ?? 'en');
    storageReset = db.dataLost;
    final token = await tokens.read();
    final cached = await db.getJson('me');
    if (token != null && token.isNotEmpty && cached is Map) {
      me = Map<String, dynamic>.from(cached);
      signedIn = true;
      db.currentUserId = userId.isEmpty ? null : userId;
      await sync.loadState();
    }
    ready = true;
    notifyListeners();
    if (signedIn) _background(refreshOnline());
  }

  Future<void> _bg = Future.value();

  /// Starts work nobody waits for (the refresh after sign-in); tests await [idle].
  void _background(Future<void> f) => _bg = Future.wait([_bg, f.catchError((_) {})]);

  /// Done when the background refreshes started so far have finished.
  @visibleForTesting
  Future<void> idle() => _bg;

  /// Refresh /me, strings and the offline copy; quietly does nothing offline.
  Future<void> refreshOnline() async {
    try {
      await refreshMe();
      await refreshStrings();
      if (on('languages_offline')) {
        await sync.syncNow(force: true);
      }
    } on NetworkException {
      sync.reachable = false;
      sync.notifyListeners();
    } on ApiException catch (_) {
      // shown where it matters
    }
  }

  Future<void> refreshMe() async {
    final res = await api.get('/me');
    if (res is Map) {
      me = Map<String, dynamic>.from(res);
      await db.setJson('me', me);
      sync.reachable = true;
      notifyListeners();
    }
  }

  Future<void> refreshStrings() async {
    final l = strings.lang;
    if (l != 'en' && !on('languages_offline')) return;
    final res = await api.get('/i18n/$l');
    await strings.applyServerTable(l, res);
  }

  /// Password step. Returns [LoginStep.done] when signed in; otherwise the screen asks
  /// for the second factor ([verifyMfa]) or explains that it must be set up on the web.
  Future<LoginStep> login(String email, String password) async {
    _mfaToken = null;
    final res = await api.post('/auth/login', {'email': email.trim(), 'password': password});
    if (res is Map && res['mfa_required'] == true) {
      final t = res['mfa_token'];
      if (t is! String || t.isEmpty) throw ApiException(500, 'bad_response', 'The server did not return a sign-in ticket');
      _mfaToken = t;
      notifyListeners();
      return LoginStep.mfaRequired;
    }
    if (res is Map && res['mfa_setup_required'] == true) return LoginStep.mfaSetupRequired;
    await _startSession(res);
    return LoginStep.done;
  }

  /// Second step: the 6-digit code from the authenticator app or a recovery code.
  /// `bad_code` keeps the ticket for another try; `mfa_expired` and `locked` end it,
  /// so the screen goes back to the password.
  Future<void> verifyMfa(String code) async {
    final t = _mfaToken;
    if (t == null) throw ApiException(401, 'mfa_expired', 'Sign in again');
    final dynamic res;
    try {
      res = await api.post('/auth/login/verify', {'mfa_token': t, 'code': code.trim().toUpperCase()});
    } on ApiException catch (e) {
      if (e.code != 'bad_code') {
        _mfaToken = null;
        notifyListeners();
      }
      rethrow;
    }
    _mfaToken = null;
    await _startSession(res);
  }

  /// Back to the password step.
  void cancelMfa() {
    _mfaToken = null;
    notifyListeners();
  }

  Future<void> _startSession(dynamic res) async {
    final token = res is Map ? res['token']?.toString() : null;
    if (token == null || token.isEmpty) throw ApiException(500, 'bad_response', 'The server did not return a session');
    final newUser = res['user'] is Map ? res['user']['id']?.toString() : null;
    if (newUser == null || newUser.isEmpty) throw ApiException(500, 'bad_response', 'The server did not return a user');
    final cachedMe = await db.getJson('me');
    final prevUser = cachedMe is Map && cachedMe['user'] is Map ? cachedMe['user']['id']?.toString() : null;
    await sync.halt();
    try {
      if (prevUser != newUser) {
        // Someone else (or nobody we know) used this phone: their cache, outbox and
        // database key go, so nothing of theirs is shown or sent under this session.
        await db.destroy();
        await clearLocalFiles?.call();
        storageReset = false;
      }
      db.currentUserId = newUser;
      await tokens.write(token);
    } finally {
      sync.resume();
    }
    sessionExpired = false;
    sync.sessionExpired = false;
    signedIn = true;
    await refreshMe();
    final userLang = user['language']?.toString();
    if (prefs.getString('lang') == null && userLang != null && supportedLanguages.containsKey(userLang)) {
      await setLanguage(userLang);
    }
    notifyListeners();
    _background(refreshOnline());
  }

  /// Sign-out: the session token, the local database and its key are deleted; the
  /// next sign-in starts with a new key.
  Future<void> logout() async {
    await sync.halt();
    try {
      await tokens.write(null);
      await db.destroy();
      await clearLocalFiles?.call();
    } finally {
      sync.resume();
    }
    me = null;
    signedIn = false;
    _mfaToken = null;
    await sync.loadState();
    await store.refreshCounts();
    notifyListeners();
  }

  void dismissStorageReset() {
    storageReset = false;
    notifyListeners();
  }

  void _onUnauthorized() {
    if (!signedIn) return;
    sessionExpired = true;
    notifyListeners();
  }

  Future<void> setLanguage(String l) async {
    await prefs.setString('lang', l);
    await strings.setLanguage(l);
    notifyListeners();
    if (signedIn) {
      try {
        await refreshStrings();
      } catch (_) {}
    }
  }

  /// Returns false when the address isn't a valid http(s) origin.
  Future<bool> setBaseUrl(String input) async {
    final n = normalizeApiUrl(input);
    if (n == null) return false;
    api.baseUrl = n;
    await prefs.setString('api_url', n);
    notifyListeners();
    return true;
  }
}
