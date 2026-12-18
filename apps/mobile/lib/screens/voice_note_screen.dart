import 'dart:async';
import 'dart:io';

import 'package:material_ui/material_ui.dart';
import 'package:path_provider/path_provider.dart';
import 'package:provider/provider.dart';
import 'package:record/record.dart';

import '../core/api_client.dart';
import '../core/format.dart';
import '../state/app_state.dart';
import '../state/crm.dart';
import '../sync/sync_service.dart';
import '../theme/dukaandesk_theme.dart';
import '../widgets/common.dart';
import 'contacts_screen.dart';

/// M04 Voice note → CRM. Records audio (record package) and/or takes typed text
/// (the mock transcriber on the server uses the text as the transcript), sends
/// it to POST /api/voice-notes and shows the task / lead / note it made.
class VoiceNoteScreen extends StatefulWidget {
  const VoiceNoteScreen({super.key, this.contactId, this.contactName});
  final String? contactId;
  final String? contactName;
  @override
  State<VoiceNoteScreen> createState() => _VoiceNoteScreenState();
}

class _VoiceNoteScreenState extends State<VoiceNoteScreen> {
  AudioRecorder? _rec;
  bool recording = false;
  String? audioPath;
  int seconds = 0;
  Timer? _timer;
  final text = TextEditingController();
  late String? contactId = widget.contactId;
  late String? contactName = widget.contactName;
  bool sending = false;
  Map<String, dynamic>? result;

  @override
  void dispose() {
    _timer?.cancel();
    _rec?.dispose();
    text.dispose();
    super.dispose();
  }

  Future<void> _toggle() async {
    final s = context.read<AppState>().strings;
    if (recording) {
      final p = await _rec?.stop();
      _timer?.cancel();
      setState(() {
        recording = false;
        audioPath = p;
      });
      return;
    }
    try {
      _rec ??= AudioRecorder();
      if (!await _rec!.hasPermission()) {
        if (mounted) toast(context, s.t('voice.no_mic'));
        return;
      }
      final dir = await getTemporaryDirectory();
      final path = '${dir.path}${Platform.pathSeparator}voice_${DateTime.now().millisecondsSinceEpoch}.m4a';
      await _rec!.start(const RecordConfig(encoder: AudioEncoder.aacLc, bitRate: 64000, sampleRate: 16000, numChannels: 1), path: path);
      setState(() {
        recording = true;
        seconds = 0;
        audioPath = null;
        result = null;
      });
      _timer = Timer.periodic(const Duration(seconds: 1), (_) {
        if (!mounted) return;
        setState(() => seconds++);
        if (seconds >= 120) _toggle(); // keep uploads small
      });
    } catch (e) {
      if (mounted) toast(context, s.t('voice.no_mic'));
    }
  }

  Future<void> _pick() async {
    final c = await pickContact(context);
    if (c != null) {
      setState(() {
        contactId = c['id'].toString();
        contactName = c['name']?.toString();
      });
    }
  }

  Future<void> _send() async {
    final s = context.read<AppState>().strings;
    final crm = context.read<Crm>();
    if (recording) await _toggle();
    if (!mounted) return;
    if (audioPath == null && text.text.trim().isEmpty) {
      toast(context, s.t('voice.need_text'));
      return;
    }
    setState(() => sending = true);
    try {
      final r = await crm.voiceNote(audioPath: audioPath, mime: 'audio/mp4', text: text.text, contactId: contactId);
      if (mounted) setState(() => result = r);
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
    String mmss(int x) => '${x ~/ 60}:${(x % 60).toString().padLeft(2, '0')}';
    return Scaffold(
      appBar: AppBar(
        title: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Text(s('voice.title')),
          Text(contactName == null ? s('voice.no_contact') : s('voice.about', {'name': contactName}), style: const TextStyle(fontSize: 12, color: DD.muted)),
        ]),
      ),
      body: Gate(
        flag: 'voice_notes',
        child: Column(children: [
          const OfflineBanner(),
          Expanded(
            child: ListView(padding: const EdgeInsets.all(16), children: [
              if (!online) Padding(padding: const EdgeInsets.only(bottom: 12), child: Text(s('voice.offline'), style: const TextStyle(color: DD.warningInk))),
              Card(
                child: ListTile(
                  leading: const Icon(Icons.person_outline),
                  title: Text(contactName ?? s('voice.no_contact')),
                  trailing: const Icon(Icons.edit_outlined, size: 18),
                  onTap: _pick,
                ),
              ),
              const SizedBox(height: 16),
              Center(
                child: Column(children: [
                  InkResponse(
                    key: const Key('btn-record'),
                    onTap: online ? _toggle : null,
                    radius: 48,
                    child: Container(
                      width: 88,
                      height: 88,
                      decoration: BoxDecoration(color: recording ? DD.rani : (online ? DD.marigold : DD.border), shape: BoxShape.circle),
                      child: Icon(recording ? Icons.stop : Icons.mic, size: 40, color: recording ? Colors.white : DD.ink),
                    ),
                  ),
                  const SizedBox(height: 8),
                  Text(recording ? '${s('voice.recording')} ${mmss(seconds)}' : (audioPath != null ? '✓ ${mmss(seconds)}' : s('voice.tap')),
                      style: const TextStyle(color: DD.muted)),
                ]),
              ),
              const SizedBox(height: 16),
              TextField(
                key: const Key('voice-text'),
                controller: text,
                minLines: 3,
                maxLines: 6,
                maxLength: 2000,
                decoration: InputDecoration(labelText: s('voice.type_hint'), hintText: 'Kal 11 baje call back karna hai…'),
              ),
              FilledButton(
                key: const Key('btn-voice-send'),
                style: FilledButton.styleFrom(backgroundColor: DD.marigold, foregroundColor: DD.ink),
                onPressed: sending ? null : _send,
                child: Text(s('voice.send'), style: const TextStyle(fontWeight: FontWeight.w700)),
              ),
              if (result != null) ..._result(context, result!),
            ]),
          ),
        ]),
      ),
    );
  }

  List<Widget> _result(BuildContext context, Map<String, dynamic> r) {
    final s = context.s;
    final tiles = <Widget>[];
    final task = r['task'] as Map?;
    final contact = r['contact'] as Map?;
    if (task != null) {
      final due = parseTime(task['due_at']);
      tiles.add(ItemTile(
        icon: Icons.event_available_outlined,
        iconColor: DD.teal,
        title: s('voice.made_task', {'title': task['title']}),
        subtitle: due == null ? null : '${formatShortDate(due, s.lang)} · ${formatClock(due, s.lang)}',
      ));
    }
    if (contact != null) {
      tiles.add(ItemTile(icon: Icons.person_add_alt, iconColor: DD.rani, title: s('voice.made_lead', {'name': contact['name']}), subtitle: contact['phone']?.toString()));
    }
    if (task == null && contact == null) {
      tiles.add(ItemTile(
        icon: Icons.sticky_note_2_outlined,
        iconColor: DD.warningInk,
        title: s('voice.made_note', {'text': r['transcript'] ?? ''}),
        subtitle: r['queued'] == true ? s('today.saved_offline') : r['note']?.toString(),
      ));
    }
    return [
      const SizedBox(height: 16),
      Text(s('voice.what_you_said').toUpperCase(), style: const TextStyle(fontSize: 11, color: DD.muted, fontWeight: FontWeight.w700, letterSpacing: 0.5)),
      const SizedBox(height: 4),
      Text('"${r['transcript'] ?? ''}"', key: const Key('voice-transcript'), style: const TextStyle(fontStyle: FontStyle.italic)),
      const SizedBox(height: 10),
      for (final t in tiles) Padding(padding: const EdgeInsets.only(bottom: 8), child: t),
      OutlinedButton(
        onPressed: () => setState(() {
          result = null;
          audioPath = null;
          text.clear();
          seconds = 0;
        }),
        child: Text(s('action.record_again')),
      ),
    ];
  }
}
