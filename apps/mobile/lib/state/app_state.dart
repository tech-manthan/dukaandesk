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

  Map<String, dynamic>? me;
  bool signedIn = false;
  bool ready = false;
  bool sessionExpired = false;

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
    final token = await tokens.read();
    final cached = await db.getJson('me');
    if (token != null && token.isNotEmpty && cached is Map) {
      me = Map<String, dynamic>.from(cached);
      signedIn = true;
      await sync.loadState();
    }
    ready = true;
    notifyListeners();
    if (signedIn) unawaited(refreshOnline());
  }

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

  Future<void> login(String email, String password) async {
    final res = await api.post('/auth/login', {'email': email.trim(), 'password': password});
    final token = res is Map ? res['token']?.toString() : null;
    if (token == null || token.isEmpty) throw ApiException(500, 'bad_response', 'The server did not return a session');
    final prevUser = (await db.getJson('me') as Map?)?['user']?['id'];
    final newUser = res['user'] is Map ? res['user']['id'] : null;
    if (prevUser != null && prevUser != newUser) await db.wipe(); // different person on this phone
    await tokens.write(token);
    sessionExpired = false;
    sync.sessionExpired = false;
    signedIn = true;
    await refreshMe();
    final userLang = user['language']?.toString();
    if (prefs.getString('lang') == null && userLang != null && supportedLanguages.containsKey(userLang)) {
      await setLanguage(userLang);
    }
    notifyListeners();
    unawaited(refreshOnline());
  }

  Future<void> logout() async {
    await tokens.write(null);
    await db.wipe();
    me = null;
    signedIn = false;
    await store.refreshCounts();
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
