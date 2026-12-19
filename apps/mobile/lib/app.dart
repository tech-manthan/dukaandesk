import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import 'core/i18n.dart';
import 'data/local_store.dart';
import 'screens/home_shell.dart';
import 'screens/login_screen.dart';
import 'state/app_state.dart';
import 'state/crm.dart';
import 'sync/sync_service.dart';
import 'theme/dukaandesk_theme.dart';

/// Provides the shared services to a widget tree (used by the app and tests).
Widget withServices(AppState app, Widget child) => MultiProvider(
      providers: [
        ChangeNotifierProvider<AppState>.value(value: app),
        ChangeNotifierProvider<AppStrings>.value(value: app.strings),
        ChangeNotifierProvider<LocalStore>.value(value: app.store),
        ChangeNotifierProvider<SyncService>.value(value: app.sync),
        Provider<Crm>(create: (_) => Crm(app)),
      ],
      child: child,
    );

class DukaanDeskApp extends StatelessWidget {
  const DukaanDeskApp({super.key, required this.app, this.home});
  final AppState app;

  /// Tests can open one screen directly.
  final Widget? home;

  @override
  Widget build(BuildContext context) {
    return withServices(
      app,
      MaterialApp(
        title: 'DukaanDesk',
        debugShowCheckedModeBanner: false,
        theme: ddTheme(Brightness.light),
        home: home ?? const _Root(),
      ),
    );
  }
}

class _Root extends StatefulWidget {
  const _Root();
  @override
  State<_Root> createState() => _RootState();
}

class _RootState extends State<_Root> {
  bool _wasIn = false;

  @override
  Widget build(BuildContext context) {
    final app = context.watch<AppState>();
    if (!app.ready) {
      return const Scaffold(backgroundColor: DD.teal, body: Center(child: CircularProgressIndicator(color: Colors.white)));
    }
    final signedIn = app.signedIn && !app.sessionExpired;
    if (_wasIn && !signedIn) {
      // Signed out (by the server or the person): close every screen opened on top,
      // so the sign-in screen is all that shows.
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) Navigator.of(context).popUntil((r) => r.isFirst);
      });
    }
    _wasIn = signedIn;
    final Widget screen = signedIn ? const HomeShell() : const LoginScreen();
    if (!app.storageReset) return screen;
    return Column(children: [
      Material(
        color: Theme.of(context).colorScheme.surface,
        child: SafeArea(
          bottom: false,
          child: MaterialBanner(
            key: const Key('storage-reset'),
            content: Text(app.strings.t('storage.reset')),
            leading: const Icon(Icons.warning_amber_rounded, color: DD.warningInk),
            actions: [TextButton(onPressed: app.dismissStorageReset, child: Text(app.strings.t('action.dismiss')))],
          ),
        ),
      ),
      Expanded(child: MediaQuery.removePadding(context: context, removeTop: true, child: screen)),
    ]);
  }
}
