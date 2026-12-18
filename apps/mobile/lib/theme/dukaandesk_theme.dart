// DukaanDesk Flutter theme (from brand/03-brand-kit/tokens/dukaandesk_theme.dart).
// Changes for this app: imports material_ui (Flutter 3.50), Noto Sans Devanagari
// fallback for Hindi, and a `useGoogleFonts` switch so tests don't fetch fonts.
import 'package:material_ui/material_ui.dart';
import 'package:google_fonts/google_fonts.dart';

class DD {
  static const teal = Color(0xFF0B6E69);
  static const tealDark = Color(0xFF0A5753);
  static const tealTint = Color(0xFFC9E9E4);
  static const marigold = Color(0xFFF5A524);
  static const rani = Color(0xFFC0266D);
  static const ink = Color(0xFF121C1B);
  static const inkSecondary = Color(0xFF4D5A59);
  static const muted = Color(0xFF657270);
  static const cream = Color(0xFFFFF9EE);
  static const surface = Color(0xFFF6F8F7);
  static const border = Color(0xFFDDE2E1);
  static const success = Color(0xFF0E7A3F);
  static const successTint = Color(0xFFE6F6EC);
  static const warning = Color(0xFFB45309);
  static const warningTint = Color(0xFFFFF7E6);
  static const warningInk = Color(0xFF8F5009);
  static const error = Color(0xFFC62828);
  static const errorTint = Color(0xFFFDECEA);
  static const info = Color(0xFF2457C5);
  static const darkBg = Color(0xFF0D1615);
  static const darkSurface = Color(0xFF15211F);
  static const darkPrimary = Color(0xFF34B7A7);
}

/// Set to false in tests (no network font fetching).
bool ddUseGoogleFonts = true;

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
  TextTheme text;
  if (ddUseGoogleFonts) {
    final deva = GoogleFonts.notoSansDevanagari().fontFamily;
    final fallback = [?deva];
    TextStyle? fb(TextStyle? s) => s?.copyWith(fontFamilyFallback: fallback);
    final body = GoogleFonts.muktaTextTheme();
    text = body.copyWith(
      displayLarge: GoogleFonts.baloo2(fontWeight: FontWeight.w800),
      headlineMedium: GoogleFonts.baloo2(fontWeight: FontWeight.w700),
      headlineSmall: GoogleFonts.baloo2(fontWeight: FontWeight.w600),
      titleLarge: GoogleFonts.baloo2(fontWeight: FontWeight.w700),
      titleMedium: GoogleFonts.baloo2(fontWeight: FontWeight.w600),
    );
    text = text.copyWith(
      displayLarge: fb(text.displayLarge),
      headlineMedium: fb(text.headlineMedium),
      headlineSmall: fb(text.headlineSmall),
      titleLarge: fb(text.titleLarge),
      titleMedium: fb(text.titleMedium),
      titleSmall: fb(text.titleSmall),
      bodyLarge: fb(text.bodyLarge),
      bodyMedium: fb(text.bodyMedium),
      bodySmall: fb(text.bodySmall),
      labelLarge: fb(text.labelLarge),
      labelMedium: fb(text.labelMedium),
      labelSmall: fb(text.labelSmall),
    );
  } else {
    text = Typography.material2021().black;
  }
  return ThemeData(
    useMaterial3: true,
    colorScheme: scheme,
    scaffoldBackgroundColor: dark ? DD.darkBg : DD.surface,
    textTheme: text.apply(bodyColor: scheme.onSurface, displayColor: scheme.onSurface),
    appBarTheme: AppBarTheme(
      backgroundColor: dark ? DD.darkSurface : Colors.white,
      foregroundColor: scheme.onSurface,
      elevation: 0,
      scrolledUnderElevation: 0.5,
    ),
    cardTheme: CardThemeData(
      color: dark ? DD.darkSurface : Colors.white,
      elevation: 0,
      margin: EdgeInsets.zero,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(12),
        side: const BorderSide(color: DD.border),
      ),
    ),
    inputDecorationTheme: InputDecorationTheme(
      filled: true,
      fillColor: dark ? DD.darkSurface : Colors.white,
      border: OutlineInputBorder(borderRadius: BorderRadius.circular(10), borderSide: const BorderSide(color: DD.border)),
      enabledBorder: OutlineInputBorder(borderRadius: BorderRadius.circular(10), borderSide: const BorderSide(color: DD.border)),
    ),
    filledButtonTheme: FilledButtonThemeData(
      style: FilledButton.styleFrom(
        minimumSize: const Size(48, 48),
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
      ),
    ),
    outlinedButtonTheme: OutlinedButtonThemeData(
      style: OutlinedButton.styleFrom(
        minimumSize: const Size(48, 48),
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
      ),
    ),
  );
}
