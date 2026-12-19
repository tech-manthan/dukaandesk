import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../core/api_client.dart';
import '../core/format.dart';
import '../state/app_state.dart';
import '../state/crm.dart';
import '../sync/sync_service.dart';
import '../theme/dukaandesk_theme.dart';
import '../widgets/common.dart';
import 'contacts_screen.dart';

/// Chats tab: WhatsApp conversations (GET /api/inbox, cached for offline).
class ChatsScreen extends StatefulWidget {
  const ChatsScreen({super.key});
  @override
  State<ChatsScreen> createState() => _ChatsScreenState();
}

class _ChatsScreenState extends State<ChatsScreen> {
  List<Map<String, dynamic>> rows = [];
  bool loaded = false;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    try {
      final r = await context.read<Crm>().inbox();
      if (mounted) setState(() => rows = r);
    } on ApiException catch (_) {
    } finally {
      if (mounted) setState(() => loaded = true);
    }
  }

  @override
  Widget build(BuildContext context) {
    final s = context.s;
    return Scaffold(
      appBar: AppBar(title: Text(s('nav.chats')), automaticallyImplyLeading: false),
      floatingActionButton: FloatingActionButton(
        heroTag: 'fab-chats', // the tabs live side by side in one route: each FAB needs its own tag
        tooltip: s('chat.pick'),
        onPressed: () async {
          final c = await pickContact(context);
          if (c != null && context.mounted) {
            await Navigator.of(context).push(MaterialPageRoute(builder: (_) => ChatScreen(contactId: c['id'].toString(), name: (c['name'] ?? '').toString())));
            _load();
          }
        },
        child: const Icon(Icons.edit_outlined),
      ),
      body: Gate(
        flag: 'whatsapp',
        child: Column(children: [
          const OfflineBanner(),
          Expanded(
            child: RefreshIndicator(
              onRefresh: _load,
              child: ListView.separated(
                padding: const EdgeInsets.all(16),
                itemCount: rows.isEmpty ? 1 : rows.length,
                separatorBuilder: (_, _) => const SizedBox(height: 8),
                itemBuilder: (_, i) {
                  if (rows.isEmpty) return Padding(padding: const EdgeInsets.all(24), child: Text(loaded ? s('chat.none') : s('common.loading'), textAlign: TextAlign.center, style: const TextStyle(color: DD.muted)));
                  final c = rows[i];
                  final unread = (c['unread'] as num?)?.toInt() ?? 0;
                  final at = parseTime(c['last_at']);
                  return Card(
                    child: ListTile(
                      leading: Avatar((c['name'] ?? '').toString(), size: 38),
                      title: Text((c['name'] ?? '').toString(), style: TextStyle(fontWeight: unread > 0 ? FontWeight.w700 : FontWeight.w500)),
                      subtitle: Text((c['last_body'] ?? '').toString(), maxLines: 1, overflow: TextOverflow.ellipsis),
                      trailing: Column(mainAxisAlignment: MainAxisAlignment.center, crossAxisAlignment: CrossAxisAlignment.end, children: [
                        if (at != null) Text(formatClock(at, s.lang), style: const TextStyle(fontSize: 11, color: DD.muted)),
                        if (unread > 0) Pill('$unread', tone: PillTone.success),
                      ]),
                      onTap: () async {
                        await Navigator.of(context).push(MaterialPageRoute(builder: (_) => ChatScreen(contactId: c['contact_id'].toString(), name: (c['name'] ?? '').toString())));
                        _load();
                      },
                    ),
                  );
                },
              ),
            ),
          ),
        ]),
      ),
    );
  }
}

/// M07 WhatsApp chat with one contact (GET/POST /api/contacts/{id}/messages).
class ChatScreen extends StatefulWidget {
  const ChatScreen({super.key, required this.contactId, required this.name});
  final String contactId;
  final String name;
  @override
  State<ChatScreen> createState() => _ChatScreenState();
}

class _ChatScreenState extends State<ChatScreen> {
  List<Map<String, dynamic>> msgs = [];
  final input = TextEditingController();
  final scroll = ScrollController();
  bool sending = false;
  bool loaded = false;
  String? suggestion;
  String? subtitle;

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    input.dispose();
    scroll.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    final crm = context.read<Crm>();
    final app = context.read<AppState>();
    final c = await app.store.get('contacts', widget.contactId);
    try {
      final m = await crm.messages(widget.contactId);
      m.sort((a, b) => (a['created_at'] ?? '').toString().compareTo((b['created_at'] ?? '').toString()));
      if (!mounted) return;
      setState(() {
        msgs = m;
        subtitle = c == null ? null : 'WhatsApp · ${c['type'] ?? 'lead'}${c['source'] == null ? '' : ' from ${c['source']}'}';
      });
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (scroll.hasClients) scroll.jumpTo(scroll.position.maxScrollExtent);
      });
      if (app.on('ai_assistant') && m.isNotEmpty && m.last['direction'] == 'in' && app.sync.online) {
        try {
          final r = await crm.aiReply(widget.contactId);
          if (mounted && r != null && r.isNotEmpty) setState(() => suggestion = r);
        } catch (_) {}
      }
    } on ApiException catch (e) {
      if (mounted) toast(context, e.message);
    } finally {
      if (mounted) setState(() => loaded = true);
    }
  }

  Future<void> _send([String? text]) async {
    final body = (text ?? input.text).trim();
    if (body.isEmpty) return;
    setState(() => sending = true);
    try {
      final r = await context.read<Crm>().sendMessage(widget.contactId, body);
      input.clear();
      setState(() {
        suggestion = null;
        msgs.add(r.isEmpty ? {'direction': 'out', 'body': body, 'created_at': DateTime.now().toUtc().toIso8601String()} : r);
      });
      await _load();
    } on NetworkException {
      if (mounted) toast(context, context.tr('chat.offline'));
    } on ApiException catch (e) {
      if (mounted) toast(context, e.message);
    } finally {
      if (mounted) setState(() => sending = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final s = context.s;
    final online = context.watch<SyncService>().online;
    return Scaffold(
      appBar: AppBar(
        title: Row(children: [
          Avatar(widget.name, size: 34),
          const SizedBox(width: 10),
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(widget.name, style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w700)),
              if (subtitle != null) Text(subtitle!, style: const TextStyle(fontSize: 12, color: DD.muted)),
            ]),
          ),
        ]),
      ),
      backgroundColor: const Color(0xFFEFEAE2),
      body: Gate(
        flag: 'whatsapp',
        child: Column(children: [
          const OfflineBanner(),
          Expanded(
            child: msgs.isEmpty
                ? Center(child: Text(loaded ? s('chat.none') : s('common.loading'), style: const TextStyle(color: DD.muted)))
                : ListView.builder(
                    controller: scroll,
                    padding: const EdgeInsets.all(12),
                    itemCount: msgs.length,
                    itemBuilder: (_, i) => _bubble(msgs[i], s.lang),
                  ),
          ),
          if (suggestion != null)
            Container(
              color: Colors.white,
              padding: const EdgeInsets.fromLTRB(12, 8, 12, 0),
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text(s('chat.suggested'), style: const TextStyle(fontSize: 11, color: DD.muted, fontWeight: FontWeight.w700)),
                const SizedBox(height: 4),
                ActionChip(label: Text(suggestion!, maxLines: 3), onPressed: () => input.text = suggestion!),
              ]),
            ),
          SafeArea(
            top: false,
            child: Container(
              color: Colors.white,
              padding: const EdgeInsets.all(8),
              child: Row(children: [
                Expanded(
                  child: TextField(
                    key: const Key('chat-input'),
                    controller: input,
                    enabled: online,
                    minLines: 1,
                    maxLines: 4,
                    maxLength: 4096,
                    decoration: InputDecoration(hintText: online ? s('chat.placeholder') : s('chat.offline'), counterText: '', isDense: true),
                  ),
                ),
                const SizedBox(width: 6),
                IconButton.filled(
                  key: const Key('chat-send'),
                  style: IconButton.styleFrom(backgroundColor: DD.success),
                  onPressed: sending || !online ? null : _send,
                  icon: const Icon(Icons.send, color: Colors.white),
                ),
              ]),
            ),
          ),
        ]),
      ),
    );
  }

  Widget _bubble(Map<String, dynamic> m, String lang) {
    final out = m['direction'] == 'out';
    final at = parseTime(m['created_at']);
    return Align(
      alignment: out ? Alignment.centerRight : Alignment.centerLeft,
      child: Container(
        margin: const EdgeInsets.only(bottom: 8),
        padding: const EdgeInsets.fromLTRB(10, 8, 10, 6),
        constraints: const BoxConstraints(maxWidth: 300),
        decoration: BoxDecoration(color: out ? const Color(0xFFD9FDD3) : Colors.white, borderRadius: BorderRadius.circular(10)),
        child: Column(crossAxisAlignment: CrossAxisAlignment.end, children: [
          Align(alignment: Alignment.centerLeft, child: Text((m['body'] ?? '').toString())),
          if (at != null) Text(formatClock(at, lang), style: const TextStyle(fontSize: 10, color: DD.muted)),
        ]),
      ),
    );
  }
}
