import 'dart:io';

import 'package:image_picker/image_picker.dart';
import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../core/api_client.dart';
import '../core/format.dart';
import '../state/app_state.dart';
import '../state/crm.dart';
import '../sync/sync_service.dart';
import '../theme/dukaandesk_theme.dart';
import '../widgets/common.dart';
import 'contact_detail_screen.dart';

/// "MG Road, Indore 452001" → "Indore".
String? cityFromAddress(String? address) {
  if (address == null || address.trim().isEmpty) return null;
  final parts = address.split(',').map((p) => p.trim()).where((p) => p.isNotEmpty).toList();
  if (parts.isEmpty) return null;
  final last = parts.last.replaceAll(RegExp(r'\b\d{6}\b'), '').trim();
  return last.isEmpty ? null : last;
}

/// M05 Business card scanner: photo → POST /api/card-scan (preview) → check the
/// fields → save as a new contact (through the outbox, so it also works offline).
class CardScanScreen extends StatefulWidget {
  const CardScanScreen({super.key});
  @override
  State<CardScanScreen> createState() => _CardScanScreenState();
}

class _CardScanScreenState extends State<CardScanScreen> {
  String? imagePath;
  bool reading = false;
  int readCount = 0;
  Map<String, dynamic> extra = {};
  final name = TextEditingController();
  final company = TextEditingController();
  final phone = TextEditingController();
  final city = TextEditingController();
  final gstin = TextEditingController();
  final email = TextEditingController();
  final form = GlobalKey<FormState>();

  @override
  void dispose() {
    for (final c in [name, company, phone, city, gstin, email]) {
      c.dispose();
    }
    super.dispose();
  }

  Future<void> _take(ImageSource src) async {
    final crm = context.read<Crm>();
    final strings = context.read<AppState>().strings;
    final online = context.read<SyncService>().online;
    try {
      final x = await ImagePicker().pickImage(source: src, maxWidth: 1600, imageQuality: 80);
      if (x == null) return;
      setState(() {
        imagePath = x.path;
        readCount = 0;
      });
      if (!online) return;
      setState(() => reading = true);
      final r = await crm.scanCard(x.path);
      final f = Map<String, dynamic>.from((r['fields'] as Map?) ?? const {});
      final text = (r['text'] ?? '').toString();
      final gst = RegExp(r'\b\d{2}[A-Z]{5}\d{4}[A-Z][A-Z\d]Z[A-Z\d]\b').firstMatch(text.toUpperCase())?.group(0);
      setState(() {
        name.text = (f['name'] ?? '').toString();
        company.text = (f['company'] ?? '').toString();
        final p = normalizeIndianMobile((f['phone'] ?? '').toString());
        phone.text = p == null ? (f['phone'] ?? '').toString() : p.substring(3);
        city.text = cityFromAddress(f['address']?.toString()) ?? '';
        email.text = (f['email'] ?? '').toString();
        gstin.text = gst ?? '';
        extra = {
          if (f['address'] != null) 'address': f['address'],
          if (f['pincode'] != null) 'pincode': f['pincode'],
          if (f['title'] != null || f['website'] != null) 'notes': [f['title'], f['website']].where((x) => x != null).join(' · '),
        };
        readCount = f.values.where((v) => v != null && v.toString().isNotEmpty).length + (gst == null ? 0 : 1);
      });
    } on NetworkException {
      if (mounted) toast(context, strings.t('scan.offline'));
    } on ApiException catch (e) {
      if (mounted) toast(context, e.message);
    } catch (_) {
      if (mounted) toast(context, strings.t('error.generic'));
    } finally {
      if (mounted) setState(() => reading = false);
    }
  }

  Future<void> _save() async {
    if (!form.currentState!.validate()) return;
    String? v(TextEditingController c) => c.text.trim().isEmpty ? null : c.text.trim();
    final row = await context.read<Crm>().addContact({
      'name': name.text.trim(),
      'type': 'lead',
      'company': ?v(company),
      if (v(phone) != null) 'phone': normalizeIndianMobile(phone.text) ?? phone.text.trim(),
      'city': ?v(city),
      'email': ?v(email),
      if (v(gstin) != null) 'gstin': gstin.text.trim().toUpperCase(),
      ...extra,
      'source': 'visiting card',
    });
    if (!mounted) return;
    toast(context, context.tr('lead.saved'));
    Navigator.of(context).pushReplacement(MaterialPageRoute(builder: (_) => ContactDetailScreen(contactId: row['id'].toString())));
  }

  @override
  Widget build(BuildContext context) {
    final s = context.s;
    final online = context.watch<SyncService>().online;
    return Scaffold(
      appBar: AppBar(
        title: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Text(s('scan.title')),
          Text(s('scan.point'), style: const TextStyle(fontSize: 12, color: DD.muted)),
        ]),
      ),
      body: Gate(
        flag: 'card_scanner',
        child: Column(children: [
          const OfflineBanner(),
          Expanded(
            child: Form(
              key: form,
              child: ListView(padding: const EdgeInsets.all(16), children: [
                if (!online) Padding(padding: const EdgeInsets.only(bottom: 10), child: Text(s('scan.offline'), style: const TextStyle(color: DD.warningInk))),
                Container(
                  height: 190,
                  decoration: BoxDecoration(color: DD.ink, borderRadius: BorderRadius.circular(14)),
                  clipBehavior: Clip.antiAlias,
                  child: imagePath == null
                      ? const Center(child: Icon(Icons.badge_outlined, size: 64, color: Colors.white54))
                      : Image.file(File(imagePath!), fit: BoxFit.cover, width: double.infinity),
                ),
                const SizedBox(height: 10),
                Row(children: [
                  Expanded(child: FilledButton.icon(onPressed: reading ? null : () => _take(ImageSource.camera), icon: const Icon(Icons.photo_camera_outlined), label: Text(imagePath == null ? s('scan.camera') : s('action.scan_again')))),
                  const SizedBox(width: 8),
                  Expanded(child: OutlinedButton.icon(onPressed: reading ? null : () => _take(ImageSource.gallery), icon: const Icon(Icons.photo_library_outlined), label: Text(s('scan.gallery')))),
                ]),
                const SizedBox(height: 10),
                if (reading) Text(s('scan.reading'), style: const TextStyle(color: DD.muted)),
                if (readCount > 0) Padding(padding: const EdgeInsets.only(bottom: 8), child: Pill(s('scan.read_n', {'n': readCount}), tone: PillTone.success)),
                TextFormField(controller: name, maxLength: 120, decoration: InputDecoration(labelText: s('contact.name')), validator: (x) => (x == null || x.trim().isEmpty) ? s('lead.need_name') : null),
                TextFormField(controller: company, maxLength: 120, decoration: InputDecoration(labelText: s('contact.company'))),
                TextFormField(
                  controller: phone,
                  keyboardType: TextInputType.phone,
                  decoration: InputDecoration(labelText: s('contact.phone'), prefixText: '+91 '),
                  validator: (x) => (x == null || x.trim().isEmpty || normalizeIndianMobile(x) != null) ? null : s('lead.bad_phone'),
                ),
                const SizedBox(height: 12),
                TextFormField(controller: city, maxLength: 60, decoration: InputDecoration(labelText: s('contact.city'))),
                TextFormField(controller: email, decoration: InputDecoration(labelText: s('contact.email'))),
                const SizedBox(height: 12),
                TextFormField(controller: gstin, textCapitalization: TextCapitalization.characters, decoration: InputDecoration(labelText: s('contact.gstin'))),
                const SizedBox(height: 16),
                FilledButton(key: const Key('btn-save-card'), onPressed: _save, child: Text(s('action.save_contact'))),
              ]),
            ),
          ),
        ]),
      ),
    );
  }
}
