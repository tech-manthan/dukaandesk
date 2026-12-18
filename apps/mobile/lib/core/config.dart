/// API base URL: --dart-define=API_URL=http://192.168.1.5:8080 at build time,
/// changeable later in Settings. Default suits the Android emulator (host's localhost).
const String defaultApiUrl = String.fromEnvironment('API_URL', defaultValue: 'http://10.0.2.2:8080');

/// Accepts http(s)://host[:port] with no path, query or user info.
String? normalizeApiUrl(String input) {
  var s = input.trim();
  if (s.isEmpty) return null;
  if (!s.startsWith('http://') && !s.startsWith('https://')) s = 'http://$s';
  final u = Uri.tryParse(s);
  if (u == null || u.host.isEmpty || u.userInfo.isNotEmpty || u.hasQuery || u.hasFragment) return null;
  var path = u.path;
  while (path.endsWith('/')) {
    path = path.substring(0, path.length - 1);
  }
  if (path == '/api') path = '';
  if (path.isNotEmpty) return null;
  return u.replace(path: '').toString().replaceAll(RegExp(r'/$'), '');
}
