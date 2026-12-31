// #1034 - Mission Control's Resources tab (it was Machines, #507): what the fleet has and how fast
// it is used. Top to bottom: every machine at a glance, each Claude account's week with its forecast, one card per
// configured server, then the leases (#428). The rules are elsewhere: the accounts' on the server
// (lib/account-usage.js), a machine's levels on the server (lib/machine-profile.js), what a session
// is doing in [countMachineSessions]. This asks, lays out by the width it is given, and never
// spends a token: every figure is one the servers already hold.

import 'dart:async';

import 'package:flutter/material.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../../api/api_client.dart';
import '../../api/models.dart';
import '../../api/resource_models.dart';
import '../../services/session_repository.dart';
import '../../theme/app_theme.dart';
import '../../util/machine_sessions.dart';
import '../../widgets/account_usage_card.dart';
import '../../widgets/claude_account_sheet.dart';
import '../../widgets/fleet_glance.dart';
import '../../widgets/lease_view.dart';
import '../../widgets/machine_card.dart';
import '../work_board_screen.dart' show askLeaseTable, machineNoteFor;

/// The chosen pace, kept on this device.
const String kResourcesPacePrefsKey = 'resources.pace';

/// Cards side by side from these widths of one card up.
const double kAccountCardMin = 340;
const double kMachineCardMin = 290;

class McResourcesView extends StatefulWidget {
  const McResourcesView({
    super.key,
    required this.servers,
    required this.client,
    required this.onOpenSession,
    this.repository,
    this.machineEvery = const Duration(seconds: 30),
    this.leaseEvery = const Duration(seconds: 10),
    this.usageEvery = const Duration(seconds: 60),
    this.now,
  });

  final List<ServerConfig> Function() servers;
  final ApiClient Function(ServerConfig) client;
  final void Function(Session session) onOpenSession;

  /// Injectable for tests; defaults to [SessionRepository.instance].
  final SessionRepository? repository;
  final Duration machineEvery;
  final Duration leaseEvery;

  /// The accounts, and the memory each session holds (a process query on every machine: seldom).
  final Duration usageEvery;

  /// Test seam.
  final DateTime Function()? now;

  @override
  State<McResourcesView> createState() => _McResourcesViewState();
}

class _McResourcesViewState extends State<McResourcesView> {
  late final SessionRepository _repo = widget.repository ?? SessionRepository.instance;
  final Map<String, ({MachineProfile? data, bool failed})> _machines = {};
  final Map<String, ServerResources?> _held = {};
  AccountUsageView? _usage;
  String? _usageDown;
  bool _usageAsking = false;
  bool _heldAsking = false;
  bool _usageAsked = false;
  int _hours = kPaceDefault;
  Timer? _usageTimer;
  LeaseListing? _leaseTable;
  String? _leaseDown;
  bool _asking = false;
  Timer? _machineTimer;
  Timer? _leaseTimer;
  StreamSubscription<List<Session>>? _sub;
  List<Session> _sessions = const [];

  @override
  void initState() {
    super.initState();
    _sessions = _repo.current;
    _sub = _repo.sessions.listen((list) {
      if (!mounted) return;
      setState(() => _sessions = list);
      // A server whose capabilities were not known yet at the first ask: ask it now,
      // not at the next tick.
      if (widget.servers().any((sv) =>
          !_machines.containsKey(sv.baseUrl) && _repo.supportsMachine(sv.baseUrl) && _repo.serverUsable[sv.baseUrl] == true)) {
        unawaited(_refreshMachines());
      }
      if (!_usageAsked && _usageServers.isNotEmpty) unawaited(_refreshUsage());
    });
    unawaited(_restorePace());
    unawaited(_refreshMachines());
    unawaited(_refreshUsage());
    unawaited(_refreshLeases());
    _machineTimer = Timer.periodic(widget.machineEvery, (_) {
      if (_repo.isForeground) unawaited(_refreshMachines());
    });
    _usageTimer = Timer.periodic(widget.usageEvery, (_) {
      if (_repo.isForeground) unawaited(_refreshUsage());
    });
    _leaseTimer = Timer.periodic(widget.leaseEvery, (_) {
      if (_repo.isForeground) unawaited(_refreshLeases());
    });
  }

  @override
  void dispose() {
    _machineTimer?.cancel();
    _leaseTimer?.cancel();
    _usageTimer?.cancel();
    _sub?.cancel();
    super.dispose();
  }

  Future<void> _refreshMachines() async {
    final due = widget.servers()
        .where((sv) => _repo.supportsMachine(sv.baseUrl) && _repo.serverUsable[sv.baseUrl] == true)
        .toList();
    await Future.wait(due.map((sv) async {
      final p = await widget.client(sv).machine();
      // Unknown, not the previous reading: an old number would age into a confident lie.
      _machines[sv.baseUrl] = (data: p, failed: p == null);
    }));
    if (mounted) setState(() {});
  }

  DateTime get _now => (widget.now ?? DateTime.now)();

  Future<void> _restorePace() async {
    final saved = (await SharedPreferences.getInstance()).getInt(kResourcesPacePrefsKey);
    if (mounted && saved != null && kPaceChoices.contains(saved)) setState(() => _hours = saved);
  }

  void _pickPace(int hours) {
    setState(() => _hours = hours);
    unawaited(SharedPreferences.getInstance().then((p) => p.setInt(kResourcesPacePrefsKey, hours)));
  }

  /// The servers that can answer for the accounts. Any one of them answers for the whole cluster.
  List<ServerConfig> get _usageServers => widget.servers()
      .where((sv) => _repo.supportsAccountUsage(sv.baseUrl) && _repo.serverUsable[sv.baseUrl] == true)
      .toList();

  /// Each on its own: a machine slow to list its processes never holds up the accounts.
  Future<void> _refreshUsage() => Future.wait([_refreshAccounts(), _refreshHeld()]);

  Future<void> _refreshAccounts() async {
    final servers = _usageServers;
    if (servers.isEmpty || _usageAsking) return;
    _usageAsking = true;
    try {
      await _askAccounts(servers);
    } finally {
      _usageAsking = false;
    }
  }

  Future<void> _askAccounts(List<ServerConfig> servers) async {
    _usageAsked = true;
    String? why;
    for (final sv in servers) {
      try {
        final got = await widget.client(sv).accountUsage();
        if (!mounted) return;
        setState(() {
          _usage = got;
          _usageDown = null;
        });
        return;
      } on Exception catch (e) {
        why ??= '${sv.name}: ${e is ApiException ? e.message : 'no answer'}';
      }
    }
    // The last answer stays: its own times say how old it is.
    if (mounted) setState(() => _usageDown = why);
  }

  /// What each session holds in memory, for "asleep sessions hold ...".
  Future<void> _refreshHeld() async {
    if (_heldAsking) return;
    _heldAsking = true;
    await Future.wait(widget.servers()
      .where((sv) => _repo.supportsSessionResources(sv.baseUrl) && _repo.serverUsable[sv.baseUrl] == true)
      .map((sv) async {
        final got = await widget.client(sv).resources();
        if (!mounted) return;
        setState(() => _held[sv.baseUrl] = got);
      })).whenComplete(() => _heldAsking = false);
  }

  List<ServerConfig> get _leaseServers =>
      widget.servers().where((sv) => _repo.supportsLeases(sv.baseUrl)).toList();

  Future<void> _refreshLeases() async {
    if (_asking) return;
    final usable = _leaseServers.where((sv) => _repo.serverUsable[sv.baseUrl] == true).toList();
    if (usable.isEmpty) {
      if (mounted) {
        setState(() {
          _leaseTable = null;
          _leaseDown = _leaseServers.isEmpty ? null : 'no server that answers lease calls is reachable';
        });
      }
      return;
    }
    _asking = true;
    try {
      final got = await askLeaseTable(usable, widget.client);
      if (!mounted) return;
      setState(() {
        _leaseTable = got.table;
        _leaseDown = got.down;
      });
    } finally {
      _asking = false;
    }
  }

  Session? _sessionById(String id) {
    final want = id.toLowerCase();
    for (final s in _sessions) {
      if (s.id.toLowerCase() == want) return s;
    }
    return null;
  }

  MachineSessions _sessionsOf(ServerConfig sv) => countMachineSessions(
      _sessions.where((s) => s.server.baseUrl == sv.baseUrl), now: _now, resources: _held[sv.baseUrl]);

  /// `1.220.2 (abc)` as `1.220.2`, and as numbers to compare.
  static String? _short(String? version) => version?.split(' ').first;
  static int _compare(String a, String b) {
    List<int> n(String v) => [for (final p in v.split('.')) int.tryParse(p) ?? 0];
    final x = n(a), y = n(b);
    for (var i = 0; i < 3; i++) {
      final c = (i < x.length ? x[i] : 0).compareTo(i < y.length ? y[i] : 0);
      if (c != 0) return c;
    }
    return 0;
  }

  /// [children] in as many equal columns as fit, each at least [min] wide; a row's cards are one height.
  static List<Widget> _grid(double width, double min, List<Widget> children) {
    const gap = 10.0;
    final cols = ((width + gap) / (min + gap)).floor().clamp(1, children.isEmpty ? 1 : children.length);
    return [
      for (var i = 0; i < children.length; i += cols)
        Padding(
          padding: const EdgeInsets.only(bottom: gap),
          child: cols == 1
              ? children[i]
              : IntrinsicHeight(
                  child: Row(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                    for (var j = i; j < i + cols; j++) ...[
                      if (j > i) const SizedBox(width: gap),
                      Expanded(child: j < children.length ? children[j] : const SizedBox.shrink()),
                    ],
                  ]),
                ),
        ),
    ];
  }

  @override
  Widget build(BuildContext context) {
    final servers = widget.servers();
    final cards = [for (final sv in servers) _machine(sv, servers)];
    final theme = Theme.of(context);
    final muted = theme.textTheme.bodySmall?.copyWith(color: AppColors.onSurfaceVariant);
    return RefreshIndicator(
      onRefresh: () async {
        await _repo.refresh();
        await Future.wait([_refreshMachines(), _refreshLeases(), _refreshUsage()]);
      },
      child: LayoutBuilder(builder: (context, box) {
        // Centred past this: wider only spreads the cards apart.
        final side = ((box.maxWidth - 1500) / 2).clamp(12.0, double.infinity);
        final width = box.maxWidth - side * 2;
        return ListView(
          key: const ValueKey('mc-resources-list'),
          physics: const AlwaysScrollableScrollPhysics(),
          padding: EdgeInsets.fromLTRB(side, 8, side, 88),
          children: [
            Text('At a glance', style: theme.textTheme.titleMedium),
            const SizedBox(height: 8),
            if (servers.isEmpty) const Text('No server yet.') else FleetGlance(machines: cards),
            const SizedBox(height: 16),
            ..._accounts(theme, muted, width),
            Text('Machines', style: theme.textTheme.titleMedium),
            Text('Where there is room for a new session', style: muted),
            const SizedBox(height: 8),
            ..._grid(width, kMachineCardMin, cards),
            if (_leaseServers.isNotEmpty) ...[
              const SizedBox(height: 6),
              Text('Leases', style: theme.textTheme.titleMedium),
              Text('Who holds each cluster resource, and who waits', style: muted),
              const SizedBox(height: 8),
              LeasesPanel(
                listing: _leaseTable,
                down: _leaseDown,
                sessionOf: _sessionById,
                onOpen: widget.onOpenSession,
              ),
            ],
          ],
        );
      }),
    );
  }

  List<Widget> _accounts(ThemeData theme, TextStyle? muted, double width) {
    final u = _usage;
    final now = _now.millisecondsSinceEpoch;
    final read = [for (final a in u?.accounts ?? const <AccountUsage>[]) if (a.used != null && a.reset != null) a];
    final silent = [for (final a in u?.accounts ?? const <AccountUsage>[]) if (!read.contains(a)) a.account ?? a.key];
    final wide = width >= kAccountCardMin * 2 + 10;
    return [
      Text('Claude accounts', style: theme.textTheme.titleMedium),
      if (u == null)
        Padding(
          padding: const EdgeInsets.symmetric(vertical: 8),
          child: Text(
              _usageDown != null
                  ? 'Could not read the accounts ($_usageDown)'
                  : _usageServers.isEmpty
                      ? 'No server that answers can report the accounts. It needs a newer server.'
                      : 'reading…',
              style: muted),
        )
      else ...[
        Text(_headline(u), key: const ValueKey('usage-headline'), style: theme.textTheme.bodyMedium),
        const SizedBox(height: 8),
        Wrap(spacing: 6, runSpacing: 4, crossAxisAlignment: WrapCrossAlignment.center, children: [
          Text('Forecast from the pace over', style: muted),
          for (final h in kPaceChoices)
            ChoiceChip(
              key: ValueKey('usage-pace-$h'),
              label: Text(paceLabel(h)),
              selected: _hours == h,
              showCheckmark: false,
              onSelected: (_) => _pickPace(h),
            ),
        ]),
        const SizedBox(height: 8),
        if (u.accounts.isEmpty) Text('No account has reported yet.', style: muted),
        ..._grid(width, kAccountCardMin, [
          for (final a in read)
            AccountUsageCard(
              key: ValueKey('usage-account-${a.key}'),
              usage: a,
              hours: _hours,
              now: now,
              recommended: u.use == a.key,
              openPaces: wide,
            ),
        ]),
        if (silent.isNotEmpty)
          Text('No reading yet for ${silent.join(', ')}: it appears after the next answer Claude gives on it.', style: muted),
        if (_usageDown != null) Text('Not refreshed just now ($_usageDown)', style: muted),
        if (u.unheard.isNotEmpty) Text('Not heard from: ${u.unheard.join(', ')}', style: muted),
        Text('Counted from what Claude reports to the sessions on these machines. Use elsewhere shows after the next answer here.',
            style: muted),
      ],
      const SizedBox(height: 16),
    ];
  }

  /// The advice in one line. The server judged it on the last 24 hours, whatever pace is chosen.
  static String _headline(AccountUsageView u) {
    String name(String key) => u.account(key)?.account ?? 'an unnamed account';
    String said(List<String> keys, String one, String many) => '${keys.map(name).join(' and ')} ${keys.length == 1 ? one : many}';
    final lines = [
      if (u.use != null) 'Put new work on ${name(u.use!)}: it has the most to use up for the time left before its reset.',
      if (u.ease.isNotEmpty)
        'At the last day\'s pace ${said(u.ease, 'runs out before its reset', 'run out before their resets')}: slow down there.',
      if (u.spent.isNotEmpty) '${said(u.spent, 'is', 'are')} almost used up.',
    ];
    return lines.isEmpty ? 'Each account\'s week, and where its pace leads.' : lines.join(' ');
  }

  MachineCard _machine(ServerConfig sv, List<ServerConfig> servers) {
    final data = _machines[sv.baseUrl];
    final name = data?.data?.name ?? sv.name;
    final version = _short(_repo.serverVersion(sv.baseUrl));
    final usable = _repo.serverUsable[sv.baseUrl] == true;
    return MachineCard(
      key: ValueKey('mc-machine-${sv.baseUrl}'),
      name: sv.name,
      color: colorFromHex(_repo.serverColor(sv.baseUrl)),
      note: machineNoteFor(_repo, sv, hasData: data?.data != null, failed: data?.failed == true),
      profile: data?.data,
      sessions: _sessionsOf(sv),
      account: _usage?.accountOf[name],
      version: version,
      outdated: version != null &&
          servers.any((o) {
            final v = _short(_repo.serverVersion(o.baseUrl));
            return v != null && _compare(v, version) > 0;
          }),
      sharePct: _usage?.share[name],
      onAccount: _repo.supportsClaudeAccount(sv.baseUrl) && usable
          ? () => showClaudeAccountSheet(context, client: widget.client(sv), machineName: sv.name)
          : null,
    );
  }
}
