import 'package:connectivity_plus/connectivity_plus.dart';
import 'package:intl/date_symbol_data_local.dart';
import 'package:material_ui/material_ui.dart';
import 'package:path/path.dart' as p;
import 'package:shared_preferences/shared_preferences.dart';
import 'package:sqflite/sqflite.dart';

import 'app.dart';
import 'core/api_client.dart';
import 'core/config.dart';
import 'core/i18n.dart';
import 'core/token_store.dart';
import 'data/local_db.dart';
import 'data/local_store.dart';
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

bool _up(List<ConnectivityResult> r) => r.isNotEmpty && !r.every((x) => x == ConnectivityResult.none);

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  await initializeDateFormatting();
  final prefs = SharedPrefs(await SharedPreferences.getInstance());
  final db = await LocalDb.open(factory: databaseFactory, path: p.join(await getDatabasesPath(), 'dukaandesk.db'));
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
  );
  runApp(DukaanDeskApp(app: app));
  await app.boot();
}
