import 'package:intl/intl.dart';

/// "10:30 AM" in English, "सुबह 10:30" in Hindi (as in the M09 design).
String formatClock(DateTime t, String lang) {
  final local = t.toLocal();
  if (lang == 'hi') {
    final h = local.hour;
    final part = h < 12 ? 'सुबह' : (h < 16 ? 'दोपहर' : (h < 19 ? 'शाम' : 'रात'));
    final h12 = local.hour % 12 == 0 ? 12 : local.hour % 12;
    return '$part $h12:${local.minute.toString().padLeft(2, '0')}';
  }
  return DateFormat('h:mm a', 'en_IN').format(local).toUpperCase();
}

/// "Friday 18 Dec" / "शुक्रवार, 18 दिसंबर".
String formatDayHeader(DateTime t, String lang) {
  if (lang == 'hi') return DateFormat('EEEE, d MMMM', 'hi').format(t);
  return DateFormat('EEEE d MMM', 'en_IN').format(t);
}

/// "25 Dec" / "25 दिसंबर".
String formatShortDate(DateTime t, String lang) {
  if (lang == 'hi') return DateFormat('d MMMM', 'hi').format(t);
  return DateFormat('d MMM', 'en_IN').format(t);
}

/// Next weekday (1 = Monday) after today, at the given hour.
DateTime nextWeekday(DateTime from, int weekday, {int hour = 11}) {
  var d = DateTime(from.year, from.month, from.day, hour);
  do {
    d = d.add(const Duration(days: 1));
  } while (d.weekday != weekday);
  return d;
}

/// Indian mobile: 10 digits starting 6-9, optional +91 / 0 prefix. Returns +91XXXXXXXXXX or null.
String? normalizeIndianMobile(String input) {
  var d = input.replaceAll(RegExp(r'[^\d]'), '');
  if (d.length == 12 && d.startsWith('91')) d = d.substring(2);
  if (d.length == 11 && d.startsWith('0')) d = d.substring(1);
  if (d.length != 10 || !RegExp(r'^[6-9]').hasMatch(d)) return null;
  return '+91$d';
}
