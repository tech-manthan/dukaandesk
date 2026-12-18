# DukaanDesk brand kit

Logo: a shop awning (marigold and cream stripes) over a bold "D", on a peacock-teal tile. It reads as "a shop" even at 16 px and works in one colour.

## Folders
- 01-logo-directions: the three options that were compared (A awning D = chosen, B chat-bubble D, C bahi-khata "dd").
- 02-logo: final logo. horizontal/ and stacked/ lockups (colour on light, colour on dark, on teal, one-colour teal/ink/white, Hindi), symbol/ (tile, square, circle, small-size version for 32 px and below), wordmark/.
- 03-brand-kit: palette.png, contrast-check.md, tokens/ (tokens.json, dukaandesk.css variables with dark theme, tailwind-preset.js, dukaandesk_theme.dart for Flutter), icons/ (24 icons as SVG, a sprite and a preview sheet).
- 04-app-icons: android/res (mipmaps + adaptive icon xml with monochrome layer), ios/AppIcon.appiconset (drop into Xcode), macos/ (PNGs + DukaanDesk.icns), windows/ (icon.ico + Store tile PNGs), tauri/ (drop into src-tauri/icons).
- 05-web-favicon: favicon.ico, favicon.svg, apple-touch-icon, PWA icons incl. maskable, site.webmanifest, head-snippet.html.
- 06-splash: mobile (Android, iOS, Android 12 splash icon) and desktop (light/dark, 800x500 and @2x).
- 07-store: Google Play feature graphic 1024x500 and phone screenshot frames; App Store 6.9" screenshot frames (frame 1 shows a sample screen, others have an empty slot; see SLOT.txt).
- 08-social: profile image (circle-safe), LinkedIn, X, Facebook and YouTube covers.
- 09-email-signature: signature.html + preview.
- 10-invoice: A4 invoice header (300 and 150 dpi) and a "Made with DukaanDesk" badge for merchant invoices.

## Core values
- Primary: Teal 600 #0B6E69 (white text on it: 6.1:1)
- Accent: Marigold 400 #F5A524 (use ink text on it, never white)
- Highlight: Rani 600 #C0266D (campaigns, badges, sparingly)
- Text: Ink 900 #121C1B; warm background: Cream #FFF9EE
- Status: success #0E7A3F, warning #B45309, error #C62828, info #2457C5 (each with a light background)
- Fonts (free, Google Fonts, Latin + Devanagari): Baloo 2 for headings and the wordmark, Mukta for UI and body text.

## Usage
- Keep clear space around the logo equal to the height of the awning.
- Minimum size: symbol 16 px (use the small version at 32 px and below); horizontal logo 96 px wide.
- Don't stretch, recolour, rotate, outline or add shadows to the logo; don't put the colour logo on busy photos; don't put white text on marigold.
- All logo SVGs have text converted to shapes, so they need no fonts.
