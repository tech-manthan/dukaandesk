import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../core/i18n.dart';
import '../state/app_state.dart';
import '../sync/sync_service.dart';
import '../theme/dukaandesk_theme.dart';

extension StringsX on BuildContext {
  AppStrings get s => watch<AppStrings>();
  String tr(String key, [Map<String, Object?> args = const {}]) => read<AppStrings>().t(key, args);
}

String initials(String name) {
  final parts = name.trim().split(RegExp(r'\s+')).where((p) => p.isNotEmpty).toList();
  if (parts.isEmpty) return '?';
  if (parts.length == 1) return parts.first.characters.first.toUpperCase();
  return (parts.first.characters.first + parts.last.characters.first).toUpperCase();
}

class Avatar extends StatelessWidget {
  const Avatar(this.name, {super.key, this.size = 32});
  final String name;
  final double size;
  @override
  Widget build(BuildContext context) => Container(
        width: size,
        height: size,
        alignment: Alignment.center,
        decoration: const BoxDecoration(color: DD.tealTint, shape: BoxShape.circle),
        child: Text(initials(name), style: TextStyle(color: DD.teal, fontWeight: FontWeight.w700, fontSize: size * 0.38)),
      );
}

enum PillTone { neutral, danger, success, warning, teal }

class Pill extends StatelessWidget {
  const Pill(this.text, {super.key, this.tone = PillTone.neutral});
  final String text;
  final PillTone tone;
  @override
  Widget build(BuildContext context) {
    final (bg, fg) = switch (tone) {
      PillTone.danger => (DD.errorTint, DD.error),
      PillTone.success => (DD.successTint, DD.success),
      PillTone.warning => (DD.warningTint, DD.warningInk),
      PillTone.teal => (DD.tealTint, DD.teal),
      PillTone.neutral => (const Color(0xFFEFF2F1), const Color(0xFF404D4A)),
    };
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
      decoration: BoxDecoration(color: bg, borderRadius: BorderRadius.circular(999)),
      child: Text(text, style: TextStyle(color: fg, fontSize: 11, fontWeight: FontWeight.w600)),
    );
  }
}

/// A row card like the design's list items: icon tile, title, subtitle, trailing.
class ItemTile extends StatelessWidget {
  const ItemTile({super.key, required this.icon, required this.iconColor, required this.title, this.subtitle, this.trailing, this.onTap});
  final IconData icon;
  final Color iconColor;
  final String title;
  final String? subtitle;
  final Widget? trailing;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    return Card(
      child: InkWell(
        borderRadius: BorderRadius.circular(12),
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.all(12),
          child: Row(children: [
            Container(
              width: 38,
              height: 38,
              decoration: BoxDecoration(color: iconColor.withValues(alpha: 0.12), borderRadius: BorderRadius.circular(10)),
              child: Icon(icon, size: 18, color: iconColor),
            ),
            const SizedBox(width: 12),
            Expanded(
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text(title, style: const TextStyle(fontWeight: FontWeight.w600, fontSize: 14), maxLines: 1, overflow: TextOverflow.ellipsis),
                if (subtitle != null && subtitle!.isNotEmpty)
                  Text(subtitle!, style: const TextStyle(fontSize: 12, color: DD.muted), maxLines: 2, overflow: TextOverflow.ellipsis),
              ]),
            ),
            if (trailing != null) ...[const SizedBox(width: 8), trailing!],
          ]),
        ),
      ),
    );
  }
}

class StatTile extends StatelessWidget {
  const StatTile({super.key, required this.value, required this.label, this.onTap});
  final String value;
  final String label;
  final VoidCallback? onTap;
  @override
  Widget build(BuildContext context) => Expanded(
        child: Card(
          child: InkWell(
            borderRadius: BorderRadius.circular(12),
            onTap: onTap,
            child: Padding(
              padding: const EdgeInsets.all(10),
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text(value, style: Theme.of(context).textTheme.titleLarge?.copyWith(fontSize: 22, fontWeight: FontWeight.w600)),
                Text(label, style: const TextStyle(fontSize: 12, color: DD.muted)),
              ]),
            ),
          ),
        ),
      );
}

/// Yellow strip shown on every screen while offline.
class OfflineBanner extends StatelessWidget {
  const OfflineBanner({super.key});
  @override
  Widget build(BuildContext context) {
    final sync = context.watch<SyncService>();
    final s = context.s;
    if (sync.online) return const SizedBox.shrink();
    return Material(
      color: DD.warningTint,
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
        child: Row(children: [
          const Icon(Icons.cloud_off, size: 18, color: DD.warningInk),
          const SizedBox(width: 8),
          Expanded(child: Text(s('offline.banner'), style: const TextStyle(color: DD.warningInk, fontSize: 12, fontWeight: FontWeight.w600))),
        ]),
      ),
    );
  }
}

/// Shown instead of a screen whose module is switched off.
class FeatureOff extends StatelessWidget {
  const FeatureOff(this.flag, {super.key});
  final String flag;
  @override
  Widget build(BuildContext context) {
    final s = context.s;
    final app = context.read<AppState>();
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(24),
        child: Column(mainAxisSize: MainAxisSize.min, children: [
          const Icon(Icons.toggle_off_outlined, size: 48, color: DD.muted),
          const SizedBox(height: 12),
          Text(s('feature.off'), style: Theme.of(context).textTheme.titleMedium),
          const SizedBox(height: 6),
          Text(s('feature.off_hint', {'name': app.featureName(flag)}), textAlign: TextAlign.center, style: const TextStyle(color: DD.muted)),
        ]),
      ),
    );
  }
}

/// Wraps a screen body: FeatureOff when the flag is off.
class Gate extends StatelessWidget {
  const Gate({super.key, required this.flag, required this.child});
  final String flag;
  final Widget child;
  @override
  Widget build(BuildContext context) {
    final app = context.watch<AppState>();
    return app.on(flag) ? child : FeatureOff(flag);
  }
}

void toast(BuildContext context, String msg) {
  ScaffoldMessenger.of(context)
    ..hideCurrentSnackBar()
    ..showSnackBar(SnackBar(content: Text(msg)));
}

class SectionTitle extends StatelessWidget {
  const SectionTitle(this.text, {super.key, this.trailing});
  final String text;
  final String? trailing;
  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.only(top: 4, bottom: 6),
        child: Row(children: [
          Expanded(child: Text(text, style: Theme.of(context).textTheme.titleMedium?.copyWith(fontSize: 15))),
          if (trailing != null) Text(trailing!, style: const TextStyle(fontSize: 12, color: DD.muted)),
        ]),
      );
}

String contactLabel(Map<String, dynamic>? c) {
  if (c == null) return '';
  final n = (c['name'] ?? '').toString();
  final co = (c['company'] ?? '').toString();
  return co.isNotEmpty && co != n ? '$n · $co' : n;
}
