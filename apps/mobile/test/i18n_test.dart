import 'package:dukaandesk/core/config.dart';
import 'package:dukaandesk/core/format.dart';
import 'package:dukaandesk/core/i18n.dart';
import 'package:dukaandesk/core/strings_bundled.dart';
import 'package:flutter_test/flutter_test.dart';

class MemCache implements StringsCache {
  final m = <String, Map<String, String>>{};
  @override
  Future<Map<String, String>?> load(String lang) async => m[lang];
  @override
  Future<void> save(String lang, Map<String, String> strings) async => m[lang] = strings;
}

void main() {
  test('bundled English and Hindi have the same keys', () {
    final en = bundledStrings['en']!.keys.toSet();
    final hi = bundledStrings['hi']!.keys.toSet();
    expect(en.difference(hi), isEmpty, reason: 'missing in hi');
    expect(hi.difference(en), isEmpty, reason: 'missing in en');
  });

  test('bundled strings work before the server table arrives', () async {
    final s = AppStrings();
    await s.setLanguage('hi');
    expect(s.t('nav.today'), 'आज');
    expect(s.t('today.greet_morning', {'name': 'रवि'}), 'सुप्रभात, रवि');
    expect(s.t('offline.pending', {'n': 3}), '3 बदलाव सिंक होने बाकी');
  });

  test('server table wins, then bundled language, then English, then the key', () async {
    final s = AppStrings(cache: MemCache());
    await s.setLanguage('hi');
    await s.applyServerTable('hi', {
      'lang': 'hi',
      'strings': {'nav.khata': 'खाता (सर्वर)'},
    });
    expect(s.t('nav.khata'), 'खाता (सर्वर)');
    expect(s.t('action.voice'), 'वॉइस नोट'); // not on the server: bundled Hindi
    expect(s.t('no.such.key'), 'no.such.key');

    await s.setLanguage('mr'); // no bundled Marathi
    expect(s.t('action.voice'), 'Voice note');
    await s.applyServerTable('mr', {
      'strings': {'nav.settings': 'सेटिंग्ज'},
    });
    expect(s.t('nav.settings'), 'सेटिंग्ज');
  });

  test('a cached server table is used offline', () async {
    final cache = MemCache()..m['hi'] = {'nav.today': 'आज (कैश)'};
    final s = AppStrings(cache: cache);
    await s.setLanguage('hi');
    expect(s.t('nav.today'), 'आज (कैश)');
  });

  test('unknown language falls back to English', () async {
    final s = AppStrings();
    await s.setLanguage('xx');
    expect(s.lang, 'en');
    expect(s.t('nav.today'), 'Today');
  });

  test('server address validation', () {
    expect(normalizeApiUrl('http://10.0.2.2:8080'), 'http://10.0.2.2:8080');
    expect(normalizeApiUrl('192.168.1.5:8080/'), 'http://192.168.1.5:8080');
    expect(normalizeApiUrl('https://crm.example.in/api'), 'https://crm.example.in');
    expect(normalizeApiUrl('http://user:pw@host'), isNull);
    expect(normalizeApiUrl('http://host/other/path'), isNull);
    expect(normalizeApiUrl(''), isNull);
  });

  test('Indian mobile numbers', () {
    expect(normalizeIndianMobile('98260 12345'), '+919826012345');
    expect(normalizeIndianMobile('+91 98260-12345'), '+919826012345');
    expect(normalizeIndianMobile('09826012345'), '+919826012345');
    expect(normalizeIndianMobile('12345'), isNull);
    expect(normalizeIndianMobile('5826012345'), isNull);
  });
}
