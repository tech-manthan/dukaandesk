import 'dart:io';

import 'package:connectivity_plus/connectivity_plus.dart';
import 'package:intl/date_symbol_data_local.dart';
import 'package:material_ui/material_ui.dart';
import 'package:path/path.dart' as p;
import 'package:path_provider/path_provider.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:sqflite_sqlcipher/sqflite.dart' show getDatabasesPath;

import 'app.dart';
import 'core/api_client.dart';
import 'core/config.dart';
import 'core/i18n.dart';
import 'core/token_store.dart';
import 'data/local_db.dart';
import 'data/local_store.dart';
import 'data/secure_db.dart';
import 'state/app_state.dart';
import 'sync/sync_service.dart';

class SharedPrefs implements Prefs {
  SharedPrefs(this._p);
  final SharedPreferences _p;
  @override
  String? getString(String key) => _p.getString(key);
  @override
  Future<void> setString(String key, String? value) async => value == null ? await _p.remove(key) : await _p.setString(key, value);
}

/// Android: the app's databases/ folder (no backup, see res/xml). iOS: Application
/// Support/db, kept out of iCloud backups and under file protection (AppDelegate.swift),
/// rather than Documents where sqflite puts it by default.
Future<String> _encryptedDbPath() async {
  if (Platform.isIOS) {
    final dir = Directory(p.join((await getApplicationSupportDirectory()).path, 'db'));
    await dir.create(recursive: true);
    return p.join(dir.path, 'dukaandesk-secure.db');
  }
  return p.join(await getDatabasesPath(), 'dukaandesk-secure.db');
}

/// Visit photos and voice notes wait in the temp folder until they are uploaded; they
/// go with the rest of the account's data at sign-out.
Future<void> _clearTempFiles() async {
  try {
    final dir = await getTemporaryDirectory();
    await for (final e in dir.list()) {
      try {
        await e.delete(recursive: true);
      } catch (_) {}
    }
  } catch (_) {}
}

bool _up(List<ConnectivityResult> r) => r.isNotEmpty && !r.every((x) => x == ConnectivityResult.none);

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  await initializeDateFormatting();
  final prefs = SharedPrefs(await SharedPreferences.getInstance());
  final db = await LocalDb.openSecure(
    engine: const SqlCipherEngine(),
    keys: SecureDbKeyStore(),
    path: await _encryptedDbPath(),
    legacyPlainPath: p.join(await getDatabasesPath(), 'dukaandesk.db'), // before v2: unencrypted
  );
  final api = ApiClient(baseUrl: defaultApiUrl);
  final store = LocalStore(db);
  final conn = Connectivity();
  final sync = SyncService(store: store, api: api, connectivity: conn.onConnectivityChanged.map(_up));
  try {
    sync.networkUp = _up(await conn.checkConnectivity());
  } catch (_) {}
  final app = AppState(
    db: db,
    tokens: SecureTokenStore(),
    prefs: prefs,
    api: api,
    store: store,
    sync: sync,
    strings: AppStrings(cache: DbStringsCache(db)),
    clearLocalFiles: _clearTempFiles,
  );
  runApp(DukaanDeskApp(app: app));
  await app.boot();
}
