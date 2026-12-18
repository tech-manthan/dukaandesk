// DukaanDesk Flutter theme. Add google_fonts to pubspec.yaml.
import 'package:flutter/material.dart';
import 'package:google_fonts/google_fonts.dart';

class DD {
  static const teal = Color(0xFF0B6E69);
  static const tealDark = Color(0xFF0A5753);
  static const marigold = Color(0xFFF5A524);
  static const rani = Color(0xFFC0266D);
  static const ink = Color(0xFF121C1B);
  static const inkSecondary = Color(0xFF4D5A59);
  static const cream = Color(0xFFFFF9EE);
  static const surface = Color(0xFFF6F8F7);
  static const border = Color(0xFFDDE2E1);
  static const success = Color(0xFF0E7A3F);
  static const warning = Color(0xFFB45309);
  static const error = Color(0xFFC62828);
  static const info = Color(0xFF2457C5);
  static const darkBg = Color(0xFF0D1615);
  static const darkSurface = Color(0xFF15211F);
  static const darkPrimary = Color(0xFF34B7A7);
}

ThemeData ddTheme(Brightness b) {
  final dark = b == Brightness.dark;
  final scheme = ColorScheme(
    brightness: b,
    primary: dark ? DD.darkPrimary : DD.teal,
    onPrimary: dark ? DD.ink : Colors.white,
    secondary: DD.marigold,
    onSecondary: DD.ink,
    tertiary: DD.rani,
    onTertiary: Colors.white,
    error: DD.error,
    onError: Colors.white,
    surface: dark ? DD.darkSurface : Colors.white,
    onSurface: dark ? const Color(0xFFE9EFEE) : DD.ink,
  );
  final body = GoogleFonts.muktaTextTheme();
  return ThemeData(
    useMaterial3: true,
    colorScheme: scheme,
    scaffoldBackgroundColor: dark ? DD.darkBg : DD.surface,
    textTheme: body.copyWith(
      displayLarge: GoogleFonts.baloo2(fontWeight: FontWeight.w800),
      headlineMedium: GoogleFonts.baloo2(fontWeight: FontWeight.w700),
      titleLarge: GoogleFonts.baloo2(fontWeight: FontWeight.w700),
    ).apply(bodyColor: scheme.onSurface, displayColor: scheme.onSurface),
    filledButtonTheme: FilledButtonThemeData(style: FilledButton.styleFrom(shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)))),
  );
}
