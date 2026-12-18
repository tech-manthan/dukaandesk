import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../state/app_state.dart';
import '../sync/sync_service.dart';
import '../widgets/common.dart';
import 'chat_screen.dart';
import 'contacts_screen.dart';
import 'more_screen.dart';
import 'today_screen.dart';
import 'visit_screen.dart';

/// Bottom tabs from the designs: Today · Leads · Chats · Visits · More.
/// Tabs whose module is off are hidden.
class HomeShell extends StatefulWidget {
  const HomeShell({super.key});
  @override
  State<HomeShell> createState() => _HomeShellState();
}

class _HomeShellState extends State<HomeShell> {
  String tab = 'today';
  late final AppLifecycleListener _life;

  @override
  void initState() {
    super.initState();
    _life = AppLifecycleListener(onResume: () {
      final app = context.read<AppState>();
      if (app.on('languages_offline')) context.read<SyncService>().syncNow(force: true);
    });
  }

  @override
  void dispose() {
    _life.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final s = context.s;
    final app = context.watch<AppState>();
    final tabs = <(String, IconData, String, Widget)>[
      ('today', Icons.home_outlined, s('nav.today'), const TodayScreen()),
      if (app.on('contacts')) ('leads', Icons.people_outline, s('nav.leads'), const ContactsScreen()),
      if (app.on('whatsapp')) ('chats', Icons.chat_bubble_outline, s('nav.chats'), const ChatsScreen()),
      if (app.on('field_visits')) ('visits', Icons.place_outlined, s('nav.visits'), const VisitScreen(embedded: true)),
      ('more', Icons.more_horiz, s('nav.more'), const MoreScreen()),
    ];
    var idx = tabs.indexWhere((t) => t.$1 == tab);
    if (idx < 0) idx = 0;
    return Scaffold(
      body: IndexedStack(index: idx, children: [for (final t in tabs) KeyedSubtree(key: ValueKey(t.$1), child: t.$4)]),
      bottomNavigationBar: NavigationBar(
        selectedIndex: idx,
        onDestinationSelected: (i) => setState(() => tab = tabs[i].$1),
        destinations: [for (final t in tabs) NavigationDestination(icon: Icon(t.$2), label: t.$3)],
      ),
    );
  }
}
