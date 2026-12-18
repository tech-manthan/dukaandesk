import 'package:dukaandesk/app.dart';
import 'package:dukaandesk/screens/sync_screen.dart';
import 'package:dukaandesk/screens/today_screen.dart';
import 'package:dukaandesk/theme/dukaandesk_theme.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:intl/date_symbol_data_local.dart';
import 'package:material_ui/material_ui.dart';

import 'helpers.dart';

Future<Harness> boot(WidgetTester tester, {String lang = 'en', void Function(FakeServer)? setup}) async {
  final srv = FakeServer();
  setup?.call(srv);
  late Harness h;
  await tester.runAsync(() async {
    h = await makeHarness(server: srv, noIsolate: true, lang: lang);
    await h.app.boot();
  });
  return h;
}

String isoToday(int hour) {
  final n = DateTime.now();
  return DateTime(n.year, n.month, n.day, hour).toUtc().toIso8601String();
}

void main() {
  setUpAll(() async {
    ddUseGoogleFonts = false;
    await initializeDateFormatting();
  });

  testWidgets('Today shows due follow-ups, money to collect, target and quick actions', (tester) async {
    final h = await boot(tester, setup: (s) {
      s.tables['contacts']!['c1'] = {'id': 'c1', 'name': 'Anjali Desai', 'deleted_at': null};
      final yesterday = DateTime.now().subtract(const Duration(days: 1)).toUtc().toIso8601String();
      s.tasksToday = [
        {'id': 't1', 'title': 'Call Anjali Desai', 'due_at': isoToday(10), 'status': 'open', 'contact_id': 'c1', 'assignee_id': meUserId, 'deleted_at': null},
        {'id': 't2', 'title': 'Send quote to Vijay', 'due_at': yesterday, 'status': 'open', 'assignee_id': meUserId, 'deleted_at': null},
      ];
      s.dues = [
        {'id': 'd1', 'number': 'GE/26-27/0154', 'contact_name': 'Mehta Traders', 'contact_id': 'c9', 'due_paise': 4200000, 'paid_paise': 3300000, 'due_date': '2026-12-25'},
      ];
      s.tables['deals']!['dl1'] = {'id': 'dl1', 'title': 'Inverters', 'status': 'won', 'owner_id': meUserId, 'value_paise': 12500000, 'closed_at': DateTime.now().toUtc().toIso8601String(), 'deleted_at': null};
    });
    await tester.pumpWidget(DukaanDeskApp(app: h.app, home: const TodayScreen()));
    await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 300)));
    await tester.pumpAndSettle();

    expect(find.textContaining('Rahul'), findsOneWidget); // greeting uses the first name
    expect(find.text('Call Anjali Desai'), findsOneWidget);
    expect(find.text('Send quote to Vijay'), findsOneWidget);
    expect(find.text('Overdue'), findsOneWidget);
    expect(find.text('Due'), findsOneWidget);
    expect(find.text('2 of 2 left'), findsOneWidget);
    expect(find.text('Collect ₹42,000'), findsOneWidget);
    expect(find.text('₹42k'), findsOneWidget);
    expect(find.byKey(const Key('target')), findsOneWidget);
    expect(find.text('Voice note'), findsOneWidget);
    expect(find.text('Scan card'), findsOneWidget);
    await tester.runAsync(h.close);
  });

  testWidgets('Today in Hindi (M09) and hides modules that are off', (tester) async {
    final h = await boot(tester, lang: 'hi', setup: (s) {
      s.flags['card_scanner'] = false;
      s.flags['payments'] = false;
    });
    await tester.pumpWidget(DukaanDeskApp(app: h.app, home: const TodayScreen()));
    await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 300)));
    await tester.pumpAndSettle();

    expect(find.text('आपका दिन'), findsOneWidget);
    expect(find.text('वॉइस नोट'), findsOneWidget);
    expect(find.text('English'), findsOneWidget); // language switch
    expect(find.text('कार्ड स्कैन'), findsNothing); // card_scanner off
    expect(find.byKey(const Key('stat-collect')), findsNothing); // payments off
    await tester.runAsync(h.close);
  });

  testWidgets('Offline screen lists waiting changes and Sync now pushes them', (tester) async {
    final h = await boot(tester, setup: (s) => s.offline = true);
    await tester.runAsync(() async {
      await h.sync.syncNow(); // marks the server unreachable
      await h.store.create('khata', {'contact_id': 'c1', 'kind': 'got', 'amount_paise': 800000}, label: 'Payment ₹8,000 cash · Patel Kirana');
      await h.store.create('visits', {'purpose': 'Delivery'}, label: 'Visit note · Patel Kirana Stores');
    });
    await tester.pumpWidget(DukaanDeskApp(app: h.app, home: const SyncScreen()));
    await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 200)));
    await tester.pumpAndSettle();

    expect(find.text('No internet'), findsOneWidget);
    expect(find.text('Payment ₹8,000 cash · Patel Kirana'), findsOneWidget);
    expect(find.text('Visit note · Patel Kirana Stores'), findsOneWidget);
    expect(find.text('2'), findsWidgets);

    h.server.offline = false;
    h.server.tables['contacts']!['c1'] = {'id': 'c1', 'name': 'Patel Kirana', 'deleted_at': null};
    await tester.tap(find.byKey(const Key('btn-sync-now')));
    await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 500)));
    await tester.pumpAndSettle();

    expect(find.text('Online'), findsOneWidget);
    expect(find.byKey(const Key('all-synced')), findsOneWidget);
    expect(h.server.tables['khata']!.length, 1);
    expect(find.text('1'), findsWidgets); // contacts on this phone after pull
    await tester.runAsync(h.close);
  });
}
