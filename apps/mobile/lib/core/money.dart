// Money helpers. Money is integer paise everywhere; shown as ₹ with Indian
// grouping (₹1,23,456.00), matching formatINR in @dukaandesk/shared.

String _groupIndian(String digits) {
  if (digits.length <= 3) return digits;
  final last3 = digits.substring(digits.length - 3);
  var rest = digits.substring(0, digits.length - 3);
  final parts = <String>[];
  while (rest.length > 2) {
    parts.insert(0, rest.substring(rest.length - 2));
    rest = rest.substring(0, rest.length - 2);
  }
  if (rest.isNotEmpty) parts.insert(0, rest);
  return '${parts.join(',')},$last3';
}

/// ₹1,23,456.00 from paise. `decimals: false` drops the paise part (rounded).
String formatINR(num paise, {bool decimals = true}) {
  final p = paise.round();
  final neg = p < 0;
  final abs = p.abs();
  String out;
  if (decimals) {
    final rupees = abs ~/ 100;
    final pp = (abs % 100).toString().padLeft(2, '0');
    out = '₹${_groupIndian(rupees.toString())}.$pp';
  } else {
    final rupees = (abs / 100).round();
    out = '₹${_groupIndian(rupees.toString())}';
  }
  return neg ? '-$out' : out;
}

/// Short form for tiles: ₹950, ₹42k, ₹1.2L, ₹3.5Cr.
String formatINRShort(num paise) {
  final r = paise.abs() / 100;
  final sign = paise < 0 ? '-' : '';
  String trim(double v) {
    final s = v.toStringAsFixed(1);
    return s.endsWith('.0') ? s.substring(0, s.length - 2) : s;
  }

  if (r >= 10000000) return '$sign₹${trim(r / 10000000)}Cr';
  if (r >= 100000) return '$sign₹${trim(r / 100000)}L';
  if (r >= 1000) return '$sign₹${trim(r / 1000)}k';
  return '$sign₹${r.round()}';
}

/// Parse what a person types ("1,500", "₹42000.50", "42k" is not accepted) into paise.
/// Returns null when it isn't a positive amount.
int? parseRupeesToPaise(String input) {
  final s = input.replaceAll(RegExp(r'[₹,\s]'), '');
  if (s.isEmpty) return null;
  if (!RegExp(r'^\d+(\.\d{1,2})?$').hasMatch(s)) return null;
  final parts = s.split('.');
  final rupees = int.parse(parts[0]);
  var paise = 0;
  if (parts.length == 2) paise = int.parse(parts[1].padRight(2, '0'));
  final v = rupees * 100 + paise;
  return v > 0 ? v : null;
}
