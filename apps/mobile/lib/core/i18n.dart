import 'package:flutter/foundation.dart';

import 'strings_bundled.dart';

/// Languages the server knows (GET /api/i18n/{lang}).
const supportedLanguages = <String, String>{
  'en': 'English',
  'hi': 'हिन्दी',
  'mr': 'मराठी',
  'gu': 'ગુજરાતી',
  'ta': 'தமிழ்',
  'te': 'తెలుగు',
  'bn': 'বাংলা',
};

/// Loads/saves a language's server table (kept in SQLite so it works offline).
abstract class StringsCache {
  Future<Map<String, String>?> load(String lang);
  Future<void> save(String lang, Map<String, String> strings);
}

/// Interface strings. Lookup: server table for the language (cached offline)
/// → bundled strings for the language → bundled English → the key itself.
class AppStrings extends ChangeNotifier {
  AppStrings({this.lang = 'en', this.cache});

  String lang;
  final StringsCache? cache;
  final Map<String, Map<String, String>> _server = {};

  bool get isHindi => lang == 'hi';

  /// intl locale for dates/numbers.
  String get locale => lang == 'en' ? 'en_IN' : lang;

  Future<void> setLanguage(String l) async {
    lang = supportedLanguages.containsKey(l) ? l : 'en';
    if (!_server.containsKey(lang) && cache != null) {
      final cached = await cache!.load(lang);
      if (cached != null) _server[lang] = cached;
    }
    notifyListeners();
  }

  /// Apply the body of GET /api/i18n/{lang}: {lang, strings: {...}}.
  Future<void> applyServerTable(String l, dynamic body) async {
    final raw = body is Map ? body['strings'] : null;
    if (raw is! Map) return;
    final m = {for (final e in raw.entries) e.key.toString(): e.value.toString()};
    _server[l] = m;
    await cache?.save(l, m);
    if (l == lang) notifyListeners();
  }

  bool hasServerTable(String l) => _server.containsKey(l);

  String t(String key, [Map<String, Object?> args = const {}]) {
    final s = _server[lang]?[key] ?? bundledStrings[lang]?[key] ?? bundledStrings['en']?[key] ?? key;
    if (args.isEmpty) return s;
    var out = s;
    args.forEach((k, v) => out = out.replaceAll('{{$k}}', '${v ?? ''}'));
    return out;
  }

  /// Short alias.
  String call(String key, [Map<String, Object?> args = const {}]) => t(key, args);
}
