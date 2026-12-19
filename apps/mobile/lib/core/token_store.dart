import 'package:flutter_secure_storage/flutter_secure_storage.dart';

import 'secure_storage.dart';

/// Where the session token lives. Real app: OS keychain / keystore via
/// flutter_secure_storage. Never SharedPreferences.
abstract class TokenStore {
  Future<String?> read();
  Future<void> write(String? token);
}

class SecureTokenStore implements TokenStore {
  SecureTokenStore([FlutterSecureStorage? storage]) : _s = storage ?? appSecureStorage;
  final FlutterSecureStorage _s;
  static const _key = 'dd_session_token';
  String? _cache;
  bool _loaded = false;

  @override
  Future<String?> read() async {
    if (_loaded) return _cache;
    _cache = await _s.read(key: _key);
    _loaded = true;
    return _cache;
  }

  @override
  Future<void> write(String? token) async {
    _cache = token;
    _loaded = true;
    if (token == null) {
      await _s.delete(key: _key);
    } else {
      await _s.write(key: _key, value: token);
    }
  }
}

class MemoryTokenStore implements TokenStore {
  MemoryTokenStore([this.token]);
  String? token;
  @override
  Future<String?> read() async => token;
  @override
  Future<void> write(String? t) async => token = t;
}
