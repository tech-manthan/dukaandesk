import 'package:dukaandesk/core/money.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  test('Indian grouping with paise', () {
    expect(formatINR(0), '₹0.00');
    expect(formatINR(5), '₹0.05');
    expect(formatINR(99900), '₹999.00');
    expect(formatINR(100000), '₹1,000.00');
    expect(formatINR(12345678), '₹1,23,456.78');
    expect(formatINR(1234567800), '₹1,23,45,678.00');
    expect(formatINR(10000000000), '₹10,00,00,000.00');
    expect(formatINR(-4200000), '-₹42,000.00');
  });

  test('whole rupees', () {
    expect(formatINR(4200000, decimals: false), '₹42,000');
    expect(formatINR(4500050, decimals: false), '₹45,001');
    expect(formatINR(1060800, decimals: false), '₹10,608');
  });

  test('short form for tiles', () {
    expect(formatINRShort(95000), '₹950');
    expect(formatINRShort(4200000), '₹42k');
    expect(formatINRShort(4250000), '₹42.5k');
    expect(formatINRShort(12000000), '₹1.2L');
    expect(formatINRShort(50000000), '₹5L');
    expect(formatINRShort(3500000000), '₹3.5Cr');
  });

  test('parse what people type', () {
    expect(parseRupeesToPaise('42000'), 4200000);
    expect(parseRupeesToPaise('₹ 42,000.5'), 4200050);
    expect(parseRupeesToPaise('8000.05'), 800005);
    expect(parseRupeesToPaise('0'), isNull);
    expect(parseRupeesToPaise('-5'), isNull);
    expect(parseRupeesToPaise('12.345'), isNull);
    expect(parseRupeesToPaise('abc'), isNull);
    expect(parseRupeesToPaise(''), isNull);
  });
}
