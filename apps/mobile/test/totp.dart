import 'dart:typed_data';

import 'package:crypto/crypto.dart';

/// RFC 4648 base32 (no padding needed), as authenticator secrets are written.
Uint8List base32Decode(String s) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  final clean = s.toUpperCase().replaceAll(RegExp(r'[\s=]'), '');
  final out = <int>[];
  var buffer = 0;
  var bits = 0;
  for (final ch in clean.split('')) {
    final v = alphabet.indexOf(ch);
    if (v < 0) throw FormatException('not base32: $ch');
    buffer = (buffer << 5) | v;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.add((buffer >> bits) & 0xff);
    }
  }
  return Uint8List.fromList(out);
}

/// RFC 6238 TOTP (HMAC-SHA1, 30-second steps) for time step `counter`.
String totpAt(List<int> key, int counter, {int digits = 6}) {
  final msg = ByteData(8)..setUint64(0, counter);
  final sum = Hmac(sha1, key).convert(msg.buffer.asUint8List()).bytes;
  final off = sum.last & 0x0f;
  final v = ((sum[off] & 0x7f) << 24) | (sum[off + 1] << 16) | (sum[off + 2] << 8) | sum[off + 3];
  var mod = 1;
  for (var i = 0; i < digits; i++) {
    mod *= 10;
  }
  return (v % mod).toString().padLeft(digits, '0');
}

int totpStep(DateTime t) => t.toUtc().millisecondsSinceEpoch ~/ 1000 ~/ 30;
