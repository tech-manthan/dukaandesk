import 'package:material_ui/material_ui.dart';
import 'package:provider/provider.dart';
import 'package:qr_flutter/qr_flutter.dart';
import 'package:share_plus/share_plus.dart';
import 'package:url_launcher/url_launcher.dart';

import '../core/api_client.dart';
import '../core/format.dart';
import '../core/money.dart';
import '../state/app_state.dart';
import '../state/crm.dart';
import '../sync/sync_service.dart';
import '../theme/dukaandesk_theme.dart';
import '../widgets/common.dart';

/// Only real UPI intents go into the QR / UPI app.
bool isSafeUpiUri(String? s) {
  if (s == null) return false;
  final u = Uri.tryParse(s);
  return u != null && u.scheme == 'upi' && u.host == 'pay' && (u.queryParameters['pa'] ?? '').isNotEmpty;
}

bool isHttpUrl(String? s) {
  final u = s == null ? null : Uri.tryParse(s);
  return u != null && (u.scheme == 'https' || u.scheme == 'http') && u.host.isNotEmpty;
}

/// M08 Collect payment: invoice dues → UPI QR / payment link, or record cash /
/// cheque (POST /api/payments). Offline: cash goes to the khata as "you got".
class CollectPaymentScreen extends StatefulWidget {
  const CollectPaymentScreen({super.key, this.documentId, this.contactId});
  final String? documentId;
  final String? contactId;
  @override
  State<CollectPaymentScreen> createState() => _CollectPaymentScreenState();
}

class _CollectPaymentScreenState extends State<CollectPaymentScreen> {
  List<Map<String, dynamic>> dues = [];
  Map<String, dynamic>? invoice;
  String mode = 'upi';
  Map<String, dynamic>? link;
  Map<String, dynamic>? paid;
  final amount = TextEditingController();
  final cheque = TextEditingController();
  bool busy = false;
  bool loaded = false;

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    amount.dispose();
    cheque.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    final all = await context.read<Crm>().dues();
    final rows = widget.contactId == null ? all : all.where((d) => d['contact_id'] == widget.contactId).toList();
    Map<String, dynamic>? pick;
    if (widget.documentId != null) {
      pick = rows.where((d) => d['id'] == widget.documentId).firstOrNull;
    }
    pick ??= rows.length == 1 ? rows.first : null;
    if (!mounted) return;
    setState(() {
      dues = rows;
      loaded = true;
      if (pick != null) _select(pick);
    });
  }

  void _select(Map<String, dynamic> d) {
    invoice = d;
    link = null;
    paid = null;
    amount.text = (((d['due_paise'] as num?) ?? 0) / 100).toStringAsFixed(2);
  }

  Future<void> _makeLink() async {
    setState(() => busy = true);
    try {
      final r = await context.read<Crm>().paymentLink(invoice!['id'].toString());
      if (mounted) setState(() => link = r);
    } on NetworkException {
      if (mounted) toast(context, context.tr('pay.offline'));
    } on ApiException catch (e) {
      if (mounted) toast(context, e.message);
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  Future<void> _record() async {
    final strings = context.read<AppState>().strings;
    final p = parseRupeesToPaise(amount.text);
    final due = (invoice?['due_paise'] as num?)?.toInt() ?? 0;
    if (p == null || p > due) {
      toast(context, p == null ? strings.t('khata.amount') : 'Max ${formatINR(due)}');
      return;
    }
    if (mode == 'cheque' && cheque.text.trim().isEmpty) {
      toast(context, strings.t('pay.cheque_no'));
      return;
    }
    final crm = context.read<Crm>();
    final online = context.read<SyncService>().online;
    final app = context.read<AppState>();
    setState(() => busy = true);
    try {
      if (!online) throw NetworkException('offline');
      final r = await crm.recordPayment(
        documentId: invoice!['id'].toString(),
        amountPaise: p,
        method: mode,
        reference: mode == 'cheque' ? 'cheque-${cheque.text.trim()}' : null,
      );
      if (mounted) setState(() => paid = r);
    } on NetworkException {
      if (mode == 'cash' && app.on('khata') && invoice?['contact_id'] != null) {
        await crm.addKhata(
            contactId: invoice!['contact_id'].toString(),
            kind: 'got',
            amountPaise: p,
            note: 'Cash for ${invoice!['number']}',
            contactName: (invoice!['contact_name'] ?? '').toString());
        if (mounted) {
          toast(context, strings.t('pay.khata_saved'));
          setState(() => paid = {'amount_paise': p, 'method': 'cash', 'queued': true, 'paid_at': DateTime.now().toUtc().toIso8601String()});
        }
      } else if (mounted) {
        toast(context, strings.t('pay.offline'));
      }
    } on ApiException catch (e) {
      if (mounted) toast(context, e.message);
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final s = context.s;
    final app = context.watch<AppState>();
    final online = context.watch<SyncService>().online;
    final inv = invoice;
    return Scaffold(
      appBar: AppBar(
        title: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Text(s('pay.title')),
          if (inv != null) Text((inv['contact_name'] ?? '').toString(), style: const TextStyle(fontSize: 12, color: DD.muted)),
        ]),
      ),
      body: Gate(
        flag: 'payments',
        child: Column(children: [
          const OfflineBanner(),
          Expanded(
            child: !loaded
                ? Center(child: Text(s('common.loading')))
                : ListView(padding: const EdgeInsets.all(16), children: [
                    if (!online) Padding(padding: const EdgeInsets.only(bottom: 10), child: Text(s('pay.offline'), style: const TextStyle(color: DD.warningInk))),
                    if (inv == null) ..._pickList(context) else ..._collect(context, app, inv, online),
                  ]),
          ),
        ]),
      ),
    );
  }

  List<Widget> _pickList(BuildContext context) {
    final s = context.s;
    if (dues.isEmpty) return [Text(s('pay.no_dues'), style: const TextStyle(color: DD.muted))];
    return [
      SectionTitle(s('pay.pick_invoice')),
      for (final d in dues)
        Padding(
          padding: const EdgeInsets.only(bottom: 8),
          child: ItemTile(
            key: Key('due-${d['id']}'),
            icon: Icons.receipt_long_outlined,
            iconColor: DD.success,
            title: '${d['contact_name']} · ${formatINR(d['due_paise'] as num? ?? 0, decimals: false)}',
            subtitle: [d['number'], if (((d['days_overdue'] as num?) ?? 0) > 0) '${d['days_overdue']} days overdue'].join(' · '),
            onTap: () => setState(() => _select(d)),
          ),
        ),
    ];
  }

  List<Widget> _collect(BuildContext context, AppState app, Map<String, dynamic> inv, bool online) {
    final s = context.s;
    final due = (inv['due_paise'] as num?) ?? 0;
    final vpa = ((app.tenant['settings'] as Map?)?['upi_vpa'] ?? '').toString();
    if (paid != null) {
      final at = parseTime(paid!['paid_at']) ?? DateTime.now();
      final amt = (paid!['amount_paise'] as num?) ?? 0;
      return [
        Card(
          key: const Key('paid-card'),
          color: DD.successTint,
          child: Padding(
            padding: const EdgeInsets.all(16),
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              const Icon(Icons.check_circle, color: DD.success, size: 32),
              const SizedBox(height: 8),
              Text('${s('pay.received', {'amount': formatINR(amt)})} · ${formatClock(at, s.lang)}', style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 16)),
              if (paid!['queued'] == true) Text(s('pay.khata_saved')),
              if (paid!['queued'] != true) Text(s('pay.invoice_line', {'number': inv['number'], 'paid': formatINR(((inv['paid_paise'] as num?) ?? 0) + amt)})),
            ]),
          ),
        ),
        const SizedBox(height: 12),
        Row(children: [
          Expanded(
            child: OutlinedButton.icon(
              icon: const Icon(Icons.share_outlined),
              label: Text(s('action.share')),
              onPressed: () => SharePlus.instance.share(ShareParams(
                  text: 'Received ${formatINR(amt)} for invoice ${inv['number']} on ${formatShortDate(at, 'en')}. Thank you! – ${app.tenant['name'] ?? ''}')),
            ),
          ),
          const SizedBox(width: 8),
          Expanded(child: FilledButton(onPressed: () => Navigator.of(context).pop(), child: Text(s('action.done')))),
        ]),
      ];
    }
    return [
      Card(
        child: Padding(
          padding: const EdgeInsets.all(14),
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text(s('pay.amount'), style: const TextStyle(fontSize: 12, color: DD.muted)),
            Text(formatINR(due, decimals: false), key: const Key('pay-amount'), style: Theme.of(context).textTheme.headlineMedium?.copyWith(fontWeight: FontWeight.w700)),
            Text(s('pay.invoice_line', {'number': inv['number'], 'paid': formatINR((inv['paid_paise'] as num?) ?? 0, decimals: false)}), style: const TextStyle(fontSize: 12, color: DD.muted)),
          ]),
        ),
      ),
      const SizedBox(height: 12),
      SegmentedButton<String>(
        segments: [
          ButtonSegment(value: 'upi', label: Text(s('pay.upi')), icon: const Icon(Icons.qr_code_2)),
          ButtonSegment(value: 'cash', label: Text(s('pay.cash')), icon: const Icon(Icons.payments_outlined)),
          ButtonSegment(value: 'cheque', label: Text(s('pay.cheque')), icon: const Icon(Icons.edit_note)),
        ],
        selected: {mode},
        onSelectionChanged: (v) => setState(() => mode = v.first),
      ),
      const SizedBox(height: 12),
      if (mode == 'upi') ..._upi(context, vpa, online),
      if (mode != 'upi') ...[
        TextField(
          key: const Key('pay-cash-amount'),
          controller: amount,
          keyboardType: const TextInputType.numberWithOptions(decimal: true),
          decoration: InputDecoration(labelText: s('khata.amount'), prefixText: '₹ '),
        ),
        if (mode == 'cheque') ...[
          const SizedBox(height: 10),
          TextField(controller: cheque, keyboardType: TextInputType.number, maxLength: 12, decoration: InputDecoration(labelText: s('pay.cheque_no'))),
        ],
        const SizedBox(height: 12),
        FilledButton(
          key: const Key('btn-record-pay'),
          onPressed: busy || (mode == 'cheque' && !online) ? null : _record,
          child: Text(mode == 'cash' ? s('pay.record_cash') : s('pay.record_cheque')),
        ),
      ],
    ];
  }

  List<Widget> _upi(BuildContext context, String vpa, bool online) {
    final s = context.s;
    final l = link;
    final uri = l?['upi_uri']?.toString();
    final url = l?['link_url']?.toString();
    if (l == null) {
      return [FilledButton.icon(key: const Key('btn-make-qr'), onPressed: busy || !online ? null : _makeLink, icon: const Icon(Icons.qr_code_2), label: Text(s('pay.make_qr')))];
    }
    return [
      if (isSafeUpiUri(uri))
        Center(
          child: Container(
            padding: const EdgeInsets.all(12),
            decoration: BoxDecoration(color: Colors.white, borderRadius: BorderRadius.circular(14), border: Border.all(color: DD.border)),
            child: QrImageView(key: const Key('upi-qr'), data: uri!, size: 220, backgroundColor: Colors.white),
          ),
        ),
      const SizedBox(height: 8),
      Text(s('pay.scan_hint'), textAlign: TextAlign.center),
      if (vpa.isNotEmpty) Text(vpa, textAlign: TextAlign.center, style: const TextStyle(fontWeight: FontWeight.w700, color: DD.teal)),
      const SizedBox(height: 12),
      Row(children: [
        Expanded(
          child: OutlinedButton.icon(
            icon: const Icon(Icons.share_outlined),
            label: Text(s('pay.share_link')),
            onPressed: () {
              final parts = <String>[
                'Payment for invoice ${invoice?['number']}: ${formatINR((l['amount_paise'] as num?) ?? 0)}',
                if (isHttpUrl(url)) url!,
                if (isSafeUpiUri(uri)) uri!,
              ];
              SharePlus.instance.share(ShareParams(text: parts.join('\n')));
            },
          ),
        ),
        const SizedBox(width: 8),
        if (isSafeUpiUri(uri))
          Expanded(
            child: OutlinedButton.icon(
              icon: const Icon(Icons.open_in_new),
              label: Text(s('pay.open_upi')),
              onPressed: () async {
                try {
                  await launchUrl(Uri.parse(uri!), mode: LaunchMode.externalApplication);
                } catch (_) {}
              },
            ),
          ),
      ]),
    ];
  }
}
