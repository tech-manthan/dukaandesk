import 'dart:io';

import 'package:geolocator/geolocator.dart';
import 'package:image_picker/image_picker.dart';
import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../core/api_client.dart';
import '../core/format.dart';
import '../data/local_store.dart';
import '../state/app_state.dart';
import '../state/crm.dart';
import '../theme/dukaandesk_theme.dart';
import '../widgets/common.dart';
import 'collect_payment_screen.dart';
import 'contacts_screen.dart';
import 'voice_note_screen.dart';

Future<Position?> currentPosition() async {
  try {
    if (!await Geolocator.isLocationServiceEnabled()) return null;
    var perm = await Geolocator.checkPermission();
    if (perm == LocationPermission.denied) perm = await Geolocator.requestPermission();
    if (perm == LocationPermission.denied || perm == LocationPermission.deniedForever) return null;
    return await Geolocator.getCurrentPosition(locationSettings: const LocationSettings(accuracy: LocationAccuracy.high, timeLimit: Duration(seconds: 15)));
  } catch (_) {
    try {
      return await Geolocator.getLastKnownPosition();
    } catch (_) {
      return null;
    }
  }
}

/// M03 Field visit: check in with GPS, photos, notes, check out.
class VisitScreen extends StatefulWidget {
  const VisitScreen({super.key, this.visitId, this.contactId, this.embedded = false});
  final String? visitId;
  final String? contactId;

  /// Shown as a tab (no back button).
  final bool embedded;
  @override
  State<VisitScreen> createState() => _VisitScreenState();
}

class _VisitScreenState extends State<VisitScreen> {
  Map<String, dynamic>? visit;
  Map<String, dynamic>? contact;
  List<Map<String, dynamic>> today = [];
  int? distanceM;
  final purpose = TextEditingController();
  final notes = TextEditingController();
  final photos = <String>[];
  bool busy = false;
  bool loaded = false;
  String? status;
  LocalStore? _store;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final st = context.read<LocalStore>();
    if (_store != st) {
      _store?.removeListener(_load);
      _store = st..addListener(_load);
      _load();
    }
  }

  @override
  void dispose() {
    _store?.removeListener(_load);
    purpose.dispose();
    notes.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    final crm = context.read<Crm>();
    final store = context.read<LocalStore>();
    Map<String, dynamic>? v;
    if (visit != null) {
      v = await store.get('visits', visit!['id'].toString());
    } else if (widget.visitId != null) {
      v = await store.get('visits', widget.visitId!);
    } else {
      v = await crm.openVisit();
    }
    final cid = v?['contact_id']?.toString() ?? (contact?['id']?.toString() ?? widget.contactId);
    final c = cid == null ? null : await store.get('contacts', cid);
    int? dist;
    if (v != null && c != null && v['check_in_lat'] != null) {
      final earlier = await store.list('visits',
          where: (x) => x['contact_id'] == c['id'] && x['id'] != v!['id'] && x['check_in_lat'] != null,
          sort: (a, b) => (a['check_in_at'] ?? '').toString().compareTo((b['check_in_at'] ?? '').toString()));
      if (earlier.isNotEmpty) {
        dist = Geolocator.distanceBetween((earlier.first['check_in_lat'] as num).toDouble(), (earlier.first['check_in_lng'] as num).toDouble(),
                (v['check_in_lat'] as num).toDouble(), (v['check_in_lng'] as num).toDouble())
            .round();
      }
    }
    final t = await crm.todaysVisits();
    if (!mounted) return;
    setState(() {
      visit = v;
      contact = c;
      distanceM = dist;
      today = t;
      loaded = true;
      if (v != null && notes.text.isEmpty && v['notes'] != null) notes.text = v['notes'].toString();
    });
  }

  Future<void> _pickContact() async {
    final c = await pickContact(context);
    if (c != null) setState(() => contact = c);
  }

  Future<void> _checkIn() async {
    final s = context.read<AppState>().strings;
    final crm = context.read<Crm>();
    setState(() {
      busy = true;
      status = s.t('visit.locating');
    });
    final pos = await currentPosition();
    if (pos == null && mounted) toast(context, s.t('visit.no_gps'));
    try {
      final r = await crm.checkIn(contactId: contact?['id']?.toString(), purpose: purpose.text.trim(), lat: pos?.latitude, lng: pos?.longitude);
      visit = r.row;
      if (r.queued && mounted) toast(context, s.t('today.saved_offline'));
    } on ApiException catch (e) {
      if (mounted) toast(context, e.message);
    } finally {
      if (mounted) {
        setState(() {
          busy = false;
          status = null;
        });
      }
      await _load();
    }
  }

  Future<void> _addPhoto() async {
    try {
      final x = await ImagePicker().pickImage(source: ImageSource.camera, maxWidth: 1600, imageQuality: 75);
      if (x != null) setState(() => photos.add(x.path));
    } catch (e) {
      if (mounted) toast(context, context.tr('error.generic'));
    }
  }

  Future<void> _checkOut() async {
    final s = context.read<AppState>().strings;
    final crm = context.read<Crm>();
    setState(() => busy = true);
    try {
      final r = await crm.checkOut(visit!, notes: notes.text.trim(), photoPaths: List.of(photos));
      if (!mounted) return;
      toast(context, r.queued ? s.t('today.saved_offline') : s.t('visit.done'));
      setState(() {
        photos.clear();
        visit = null;
        notes.clear();
        purpose.clear();
        contact = null;
      });
      if (!widget.embedded) {
        Navigator.of(context).pop();
        return;
      }
    } on ApiException catch (e) {
      if (mounted) toast(context, e.message);
    } finally {
      if (mounted) setState(() => busy = false);
      if (mounted) _load();
    }
  }

  @override
  Widget build(BuildContext context) {
    final s = context.s;
    final app = context.watch<AppState>();
    final title = visit != null && contact != null ? s('today.visit_x', {'name': contact!['name']}) : s('visit.title');
    return Scaffold(
      appBar: AppBar(title: Text(title), automaticallyImplyLeading: !widget.embedded),
      body: Gate(
        flag: 'field_visits',
        child: Column(children: [
          const OfflineBanner(),
          Expanded(child: !loaded ? Center(child: Text(s('common.loading'))) : ListView(padding: const EdgeInsets.all(16), children: visit == null ? _checkInForm(context) : _inVisit(context, app))),
        ]),
      ),
    );
  }

  List<Widget> _checkInForm(BuildContext context) {
    final s = context.s;
    final lang = s.lang;
    return [
      Card(
        child: ListTile(
          leading: contact == null ? const Icon(Icons.store_outlined) : Avatar((contact!['name'] ?? '').toString()),
          title: Text(contact == null ? s('visit.pick') : contactLabel(contact)),
          subtitle: contact?['city'] == null ? null : Text(contact!['city'].toString()),
          trailing: const Icon(Icons.chevron_right),
          onTap: _pickContact,
        ),
      ),
      const SizedBox(height: 10),
      TextField(controller: purpose, maxLength: 200, decoration: InputDecoration(labelText: s('visit.purpose'))),
      if (status != null) Padding(padding: const EdgeInsets.only(bottom: 8), child: Text(status!, style: const TextStyle(color: DD.muted))),
      FilledButton.icon(key: const Key('btn-checkin'), onPressed: busy ? null : _checkIn, icon: const Icon(Icons.my_location), label: Text(s('action.check_in'))),
      const SizedBox(height: 20),
      SectionTitle(s('visit.today')),
      if (today.isEmpty) Text(s('visit.none'), style: const TextStyle(color: DD.muted)),
      for (final v in today)
        Padding(
          padding: const EdgeInsets.only(bottom: 8),
          child: ItemTile(
            icon: Icons.place_outlined,
            iconColor: DD.rani,
            title: (v['purpose'] ?? s('visit.title')).toString(),
            subtitle: [
              if (parseTime(v['check_in_at']) != null) formatClock(parseTime(v['check_in_at'])!, lang),
              if (parseTime(v['check_out_at']) != null) '→ ${formatClock(parseTime(v['check_out_at'])!, lang)}',
            ].join(' '),
            trailing: v['_local'] == true ? const Icon(Icons.cloud_upload_outlined, size: 18, color: DD.warningInk) : null,
          ),
        ),
    ];
  }

  List<Widget> _inVisit(BuildContext context, AppState app) {
    final s = context.s;
    final v = visit!;
    final at = parseTime(v['check_in_at']);
    final serverPhotos = ((v['photos'] as List?) ?? const []).length;
    final done = v['check_out_at'] != null;
    return [
      Card(
        child: Padding(
          padding: const EdgeInsets.all(14),
          child: Row(children: [
            Avatar((contact?['name'] ?? 'You').toString(), size: 40),
            const SizedBox(width: 12),
            Expanded(
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text(contactLabel(contact).isEmpty ? (v['purpose'] ?? s('visit.title')).toString() : contactLabel(contact), style: const TextStyle(fontWeight: FontWeight.w700)),
                Text(
                  [
                    if (at != null) s('visit.checked_in', {'time': formatClock(at, s.lang)}),
                    if (distanceM != null) s('visit.distance', {'m': distanceM}),
                    if (v['check_in_lat'] == null) s('visit.no_gps'),
                  ].join(' · '),
                  style: const TextStyle(fontSize: 12, color: DD.muted),
                ),
              ]),
            ),
            if (v['_local'] == true) const Icon(Icons.cloud_upload_outlined, size: 18, color: DD.warningInk),
          ]),
        ),
      ),
      const SizedBox(height: 12),
      SectionTitle(s('visit.photos'), trailing: serverPhotos > 0 ? '+$serverPhotos' : null),
      SizedBox(
        height: 96,
        child: ListView(scrollDirection: Axis.horizontal, children: [
          for (final p in photos)
            Padding(
              padding: const EdgeInsets.only(right: 8),
              child: ClipRRect(borderRadius: BorderRadius.circular(10), child: Image.file(File(p), width: 96, height: 96, fit: BoxFit.cover)),
            ),
          if (!done)
            InkWell(
              onTap: _addPhoto,
              child: Container(
                width: 96,
                decoration: BoxDecoration(border: Border.all(color: DD.border), borderRadius: BorderRadius.circular(10), color: Colors.white),
                child: Column(mainAxisAlignment: MainAxisAlignment.center, children: [const Icon(Icons.add_a_photo_outlined), Text(s('action.take_photo'), style: const TextStyle(fontSize: 11))]),
              ),
            ),
        ]),
      ),
      const SizedBox(height: 12),
      TextField(controller: notes, enabled: !done, minLines: 3, maxLines: 6, maxLength: 2000, decoration: InputDecoration(labelText: s('visit.what'))),
      Wrap(spacing: 8, children: [
        if (app.on('voice_notes') && contact != null)
          ActionChip(
            avatar: const Icon(Icons.mic_none, size: 18),
            label: Text(s('action.voice')),
            onPressed: () => Navigator.of(context).push(MaterialPageRoute(builder: (_) => VoiceNoteScreen(contactId: contact!['id'].toString(), contactName: contact!['name']?.toString()))),
          ),
        if (app.on('payments') && contact != null && contact!['_local'] != true)
          ActionChip(
            avatar: const Icon(Icons.currency_rupee, size: 18),
            label: Text(s('action.collect')),
            onPressed: () => Navigator.of(context).push(MaterialPageRoute(builder: (_) => CollectPaymentScreen(contactId: contact!['id'].toString()))),
          ),
      ]),
      const SizedBox(height: 12),
      if (!done) FilledButton(key: const Key('btn-checkout'), onPressed: busy ? null : _checkOut, child: Text(s('action.check_out'))),
    ];
  }
}
