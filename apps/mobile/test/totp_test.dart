import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';

import 'totp.dart';

void main() {
  test('TOTP helper matches the RFC 6238 SHA-1 test vectors', () {
    final key = ascii.encode('12345678901234567890');
    expect(totpAt(key, 59 ~/ 30, digits: 8), '94287082');
    expect(totpAt(key, 1111111109 ~/ 30, digits: 8), '07081804');
    expect(totpAt(key, 20000000000 ~/ 30, digits: 8), '65353130');
    expect(base32Decode('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'), key);
  });
}
