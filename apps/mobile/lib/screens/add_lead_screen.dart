import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';

import '../core/format.dart';
import '../state/crm.dart';
import '../widgets/common.dart';
import 'contact_detail_screen.dart';

/// Add a lead / customer. Saved on the phone first and synced (works offline).
/// Card scanner passes `prefill`.
class AddLeadScreen extends StatefulWidget {
  const AddLeadScreen({super.key, this.prefill, this.source});
  final Map<String, dynamic>? prefill;
  final String? source;
  @override
  State<AddLeadScreen> createState() => _AddLeadScreenState();
}

class _AddLeadScreenState extends State<AddLeadScreen> {
  final form = GlobalKey<FormState>();
  late final name = TextEditingController(text: widget.prefill?['name']?.toString());
  late final company = TextEditingController(text: widget.prefill?['company']?.toString());
  late final phone = TextEditingController(text: _localDigits(widget.prefill?['phone']?.toString()));
  late final city = TextEditingController(text: widget.prefill?['city']?.toString());
  late final email = TextEditingController(text: widget.prefill?['email']?.toString());
  late final gstin = TextEditingController(text: widget.prefill?['gstin']?.toString());
  late final notes = TextEditingController(text: widget.prefill?['notes']?.toString());
  String type = 'lead';
  bool saving = false;

  static String? _localDigits(String? p) {
    if (p == null) return null;
    final n = normalizeIndianMobile(p);
    return n == null ? p : n.substring(3);
  }

  @override
  void dispose() {
    for (final c in [name, company, phone, city, email, gstin, notes]) {
      c.dispose();
    }
    super.dispose();
  }

  Future<void> _save() async {
    if (!form.currentState!.validate()) return;
    setState(() => saving = true);
    final crm = context.read<Crm>();
    String? v(TextEditingController c) => c.text.trim().isEmpty ? null : c.text.trim();
    final data = <String, dynamic>{
      'name': name.text.trim(),
      'type': type,
      'company': ?v(company),
      if (v(phone) != null) 'phone': normalizeIndianMobile(phone.text) ?? phone.text.trim(),
      'city': ?v(city),
      'email': ?v(email),
      if (v(gstin) != null) 'gstin': gstin.text.trim().toUpperCase(),
      'notes': ?v(notes),
      'source': widget.source ?? 'mobile app',
      if (widget.prefill?['address'] != null) 'address': widget.prefill!['address'],
      if (widget.prefill?['pincode'] != null) 'pincode': widget.prefill!['pincode'],
    };
    final row = await crm.addContact(data);
    if (!mounted) return;
    toast(context, context.tr('lead.saved'));
    Navigator.of(context).pushReplacement(MaterialPageRoute(builder: (_) => ContactDetailScreen(contactId: row['id'].toString())));
  }

  @override
  Widget build(BuildContext context) {
    final s = context.s;
    return Scaffold(
      appBar: AppBar(title: Text(widget.prefill == null ? s('lead.title') : s('contact.new'))),
      body: Column(children: [
        const OfflineBanner(),
        Expanded(
          child: Form(
            key: form,
            child: ListView(padding: const EdgeInsets.all(16), children: [
              SegmentedButton<String>(
                segments: [
                  for (final t in ['lead', 'customer', 'supplier']) ButtonSegment(value: t, label: Text(s('contact.$t'))),
                ],
                selected: {type},
                onSelectionChanged: (v) => setState(() => type = v.first),
              ),
              const SizedBox(height: 12),
              TextFormField(
                key: const Key('f-name'),
                controller: name,
                textCapitalization: TextCapitalization.words,
                maxLength: 120,
                decoration: InputDecoration(labelText: s('contact.name')),
                validator: (x) => (x == null || x.trim().isEmpty) ? s('lead.need_name') : null,
              ),
              TextFormField(controller: company, maxLength: 120, decoration: InputDecoration(labelText: s('contact.company'))),
              TextFormField(
                key: const Key('f-phone'),
                controller: phone,
                keyboardType: TextInputType.phone,
                decoration: InputDecoration(labelText: s('contact.phone'), prefixText: '+91 '),
                validator: (x) => (x == null || x.trim().isEmpty || normalizeIndianMobile(x) != null) ? null : s('lead.bad_phone'),
              ),
              const SizedBox(height: 12),
              TextFormField(controller: city, maxLength: 60, decoration: InputDecoration(labelText: s('contact.city'))),
              TextFormField(
                controller: email,
                keyboardType: TextInputType.emailAddress,
                decoration: InputDecoration(labelText: s('contact.email')),
                validator: (x) => (x == null || x.trim().isEmpty || RegExp(r'^[^@\s]+@[^@\s]+\.[^@\s]+$').hasMatch(x.trim())) ? null : s('contact.email'),
              ),
              const SizedBox(height: 12),
              TextFormField(
                controller: gstin,
                textCapitalization: TextCapitalization.characters,
                decoration: InputDecoration(labelText: s('contact.gstin')),
                validator: (x) => (x == null || x.trim().isEmpty || RegExp(r'^[0-9]{2}[A-Z0-9]{13}$').hasMatch(x.trim().toUpperCase())) ? null : s('contact.gstin'),
              ),
              const SizedBox(height: 12),
              TextFormField(controller: notes, minLines: 2, maxLines: 4, maxLength: 1000, decoration: InputDecoration(labelText: s('contact.notes'))),
              const SizedBox(height: 8),
              FilledButton(key: const Key('btn-save-lead'), onPressed: saving ? null : _save, child: Text(s('action.save'))),
            ]),
          ),
        ),
      ]),
    );
  }
}
