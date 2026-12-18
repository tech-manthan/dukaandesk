import 'dart:async';
import 'dart:convert';
import 'dart:io' show SocketException, HandshakeException;

import 'package:http/http.dart' as http;

/// The server answered with an error ({error, message}).
class ApiException implements Exception {
  ApiException(this.status, this.code, this.message);
  final int status;
  final String code;
  final String message;

  bool get isAuth => status == 401;
  bool get isFeatureOff => status == 403 && code == 'feature_off';
  bool get isUpgradeNeeded => status == 402;

  /// 5xx and 429 may work on a retry; 4xx won't.
  bool get isTransient => status >= 500 || status == 429 || status == 408;

  @override
  String toString() => message.isNotEmpty ? message : 'Error $status ($code)';
}

/// No connection, DNS failure, timeout: the request may or may not have reached the server.
class NetworkException implements Exception {
  NetworkException(this.cause);
  final Object cause;
  @override
  String toString() => 'No connection to the server';
}

typedef TokenGetter = FutureOr<String?> Function();

class ApiClient {
  ApiClient({
    required this.baseUrl,
    http.Client? client,
    this.tokenGetter,
    this.timeout = const Duration(seconds: 20),
    this.onUnauthorized,
  }) : _client = client ?? http.Client();

  /// e.g. http://10.0.2.2:8080 (no /api suffix).
  String baseUrl;
  final http.Client _client;
  TokenGetter? tokenGetter;
  final Duration timeout;
  void Function()? onUnauthorized;

  Uri uri(String path, [Map<String, String>? query]) {
    var base = baseUrl.trim();
    while (base.endsWith('/')) {
      base = base.substring(0, base.length - 1);
    }
    final p = path.startsWith('/') ? path : '/$path';
    final full = Uri.parse('$base/api$p');
    if (query == null || query.isEmpty) return full;
    return full.replace(queryParameters: {...full.queryParameters, ...query});
  }

  Future<dynamic> get(String path, {Map<String, String>? query}) => _send('GET', path, query: query);
  Future<dynamic> post(String path, [Object? body]) => _send('POST', path, body: body ?? const {});
  Future<dynamic> patch(String path, Object body) => _send('PATCH', path, body: body);
  Future<dynamic> delete(String path) => _send('DELETE', path);

  Future<dynamic> _send(String method, String path, {Map<String, String>? query, Object? body}) async {
    final req = http.Request(method, uri(path, query));
    req.headers['Accept'] = 'application/json';
    final token = tokenGetter == null ? null : await tokenGetter!();
    if (token != null && token.isNotEmpty) req.headers['Authorization'] = 'Bearer $token';
    if (body != null) {
      req.headers['Content-Type'] = 'application/json';
      req.body = jsonEncode(body);
    }
    http.Response res;
    try {
      final streamed = await _client.send(req).timeout(timeout);
      res = await http.Response.fromStream(streamed).timeout(timeout);
    } on TimeoutException catch (e) {
      throw NetworkException(e);
    } on SocketException catch (e) {
      throw NetworkException(e);
    } on HandshakeException catch (e) {
      throw NetworkException(e);
    } on http.ClientException catch (e) {
      throw NetworkException(e);
    }
    dynamic decoded;
    final text = utf8.decode(res.bodyBytes, allowMalformed: true);
    if (text.isNotEmpty) {
      try {
        decoded = jsonDecode(text);
      } catch (_) {
        decoded = text;
      }
    }
    if (res.statusCode >= 200 && res.statusCode < 300) return decoded;
    var code = 'http_${res.statusCode}';
    var message = '';
    if (decoded is Map) {
      code = (decoded['error'] ?? code).toString();
      message = (decoded['message'] ?? '').toString();
    }
    if (message.isEmpty) {
      message = res.statusCode >= 500 ? 'The server had a problem. Try again.' : 'Request failed (${res.statusCode})';
    }
    final err = ApiException(res.statusCode, code, message);
    if (err.isAuth) onUnauthorized?.call();
    throw err;
  }

  void close() => _client.close();
}

/// Lists come as {items: [...], total} or a plain array.
List<Map<String, dynamic>> itemsOf(dynamic res) {
  final raw = res is Map ? (res['items'] ?? const []) : (res is List ? res : const []);
  return [for (final e in raw as List) if (e is Map) Map<String, dynamic>.from(e)];
}
