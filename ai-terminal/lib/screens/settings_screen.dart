/// Settings screen — global app preferences plus the configured web-terminal
/// servers.
///
/// Reachable from a gear icon in the dashboard app bar. Two sections:
///
/// * **Terminal text size** — a global font-size slider (owner: "still need
///   an option to change font size"). This is the discoverable home for the
///   control; it reads/writes the same `wt.termFontSize` SharedPreferences key
///   as the session screen's "Terminal text size" menu item
///   (`session_screen.dart`'s `_showFontSizeDialog`), so a value set in either
///   place stays in sync. A change here applies to sessions opened
///   afterward — an already-open session keeps whatever size it loaded with.
/// * **Servers** — (owner: "there is no server selection" — this is how he
///   adds his real servers once more than the single spike-config one
///   exist). Backed by [ServerStore]: lists every configured server, and
///   opens an editor sheet to add/edit one (name + base URL + bearer token)
///   with a "Test" button that probes the server (`GET /api/version`) and
///   shows its resolved name/version or the failure reason before saving.
///
/// [store] and [probe] are injectable for tests (mirrors the new-session
/// sheet's `clientBuilder`); production callers use the defaults, which bind
/// to the real [ServerStore] singleton.
library;

import 'dart:async';

import 'package:flutter/material.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../api/api_client.dart';
import '../api/models.dart';
import '../services/launch_settings.dart';
import '../services/pin_started_settings.dart';
import '../services/push_service.dart';
import '../services/server_store.dart';
import '../services/speech_service.dart';
import '../services/token_renewal.dart';
import '../theme/app_theme.dart';
import '../theme/status_colors.dart';
import 'quiet_hours_screen.dart';
import 'relay_answers_screen.dart';
import '../widgets/app_bottom_sheet.dart';
import '../widgets/token_expiry_banner.dart';
import '../services/ui_events.dart';

/// The SharedPreferences key holding the global terminal font size, shared
/// with `session_screen.dart`'s font-size dialog.
const String kTermFontSizeKey = 'wt.termFontSize';

/// Probes a candidate [ServerConfig] and returns its [ServerInfo], or throws.
typedef ProbeFn = Future<ServerInfo> Function(ServerConfig config);

class SettingsScreen extends StatelessWidget {
  SettingsScreen({
    super.key,
    ServerStore? store,
    ProbeFn? probe,
    TokenRenewal? renewal,
    Future<void> Function(ServerConfig)? onRemoved,
  }) : _onRemoved = onRemoved ?? PushService.serverRemoved,
      _store = store ?? ServerStore.instance,
      _probe = probe ?? (store ?? ServerStore.instance).probe,
      _renewal = renewal ?? TokenRenewal.shared(store ?? ServerStore.instance);

  final ServerStore _store;
  final TokenRenewal _renewal;
  final ProbeFn _probe;
  final Future<void> Function(ServerConfig) _onRemoved;

  @override
  Widget build(BuildContext context) => UiScreen(name: 'settings', child: _buildUiScreen(context));

  Widget _buildUiScreen(BuildContext context) {
    final theme = Theme.of(context);
    return Scaffold(
      appBar: AppBar(title: const Text('Settings')),
      // One scrolling page: a fixed column over an Expanded server list let every setting
      // added above it (#595 was the fifth) squeeze the list until a 600 px window showed none.
      body: SingleChildScrollView(
        child: Column(
        children: [
          const _FontSizeSection(),
          if (SpeechService.supported) const _SpeechRateSection(),
          const _PinStartedSection(),
          const _HomeSection(),
          ListTile(
            key: const ValueKey('settings-quiet-hours'),
            title: const Text('Quiet hours'),
            subtitle: const Text('Hold notifications at night and on Shabbat and Yom Tov'),
            trailing: const Icon(Icons.chevron_right),
            onTap: () => Navigator.of(context).push(
              MaterialPageRoute<void>(builder: (_) => QuietHoursScreen()),
            ),
          ),
          ListTile(
            key: const ValueKey('settings-relay-answers'),
            title: const Text('Answers from Duet'),
            subtitle: const Text('Whether Claude in Duet may pass your answers on without a second Approve'),
            trailing: const Icon(Icons.chevron_right),
            onTap: () => Navigator.of(context).push(
              MaterialPageRoute<void>(builder: (_) => RelayAnswersScreen(servers: _store.servers)),
            ),
          ),
          const Divider(height: 1),
          Padding(
            padding: const EdgeInsets.fromLTRB(
              AppSpacing.screenPadding,
              16,
              AppSpacing.screenPadding,
              4,
            ),
            child: Align(
              alignment: Alignment.centerLeft,
              child: Text(
                'SERVERS',
                style: theme.textTheme.labelSmall?.copyWith(
                  fontWeight: FontWeight.w700,
                  letterSpacing: 0.08,
                  color: theme.colorScheme.onSurfaceVariant,
                ),
              ),
            ),
          ),
          StreamBuilder<List<ServerConfig>>(
              stream: _store.changes,
              initialData: _store.servers,
              builder: (context, snapshot) {
                final servers = snapshot.data ?? const <ServerConfig>[];
                if (servers.isEmpty) {
                  return Center(
                    child: Padding(
                      padding: const EdgeInsets.all(AppSpacing.screenPadding),
                      child: Text(
                        'No servers configured yet.\nTap + to add your first server.',
                        textAlign: TextAlign.center,
                        style: Theme.of(context).textTheme.bodyMedium,
                      ),
                    ),
                  );
                }
                return ListView.separated(
                  shrinkWrap: true,
                  physics: const NeverScrollableScrollPhysics(),
                  padding: const EdgeInsets.symmetric(vertical: 8),
                  itemCount: servers.length,
                  separatorBuilder: (context, _) => const Divider(height: 1),
                  itemBuilder: (context, i) {
                    final server = servers[i];
                    return ListTile(
                      title: Text(
                        server.name.isEmpty ? server.baseUrl : server.name,
                      ),
                      subtitle: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            server.baseUrl,
                            style: const TextStyle(fontFamily: 'monospace'),
                          ),
                          // #781: days left once under two weeks, the same threshold the
                          // server flags (`tokenExpiring`). Silent otherwise.
                          ListenableBuilder(
                            listenable: _renewal,
                            builder: (context, _) {
                              final st = _renewal.statusOf(server);
                              final now = _renewal.now();
                              if (st == null || !st.expiring(now)) return const SizedBox.shrink();
                              return Text(
                                key: ValueKey('token-days-${server.baseUrl}'),
                                'Token expires ${TokenExpiryBanner.when(st.daysLeft(now)!)}',
                                style: TextStyle(color: StatusColor.serverNeedsAuth),
                              );
                            },
                          ),
                        ],
                      ),
                      onTap: () =>
                          _openEditor(context, existing: server),
                      trailing: IconButton(
                        icon: const Icon(Icons.delete_outline),
                        tooltip: 'Remove server',
                        onPressed: () => _confirmRemove(context, server),
                      ),
                    );
                  },
                );
              },
            ),
          // Room to scroll the last server clear of the add button.
          const SizedBox(height: 88),
        ],
        ),
      ),
      floatingActionButton: FloatingActionButton(
        onPressed: () => _openEditor(context),
        tooltip: 'Add server',
        child: const Icon(Icons.add),
      ),
    );
  }

  Future<void> _confirmRemove(
    BuildContext context,
    ServerConfig server,
  ) async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('Remove server?'),
        content: Text(
          'Remove "${server.name.isEmpty ? server.baseUrl : server.name}"? '
          'Its sessions will no longer appear here.',
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context, false),
            child: const Text('Cancel'),
          ),
          FilledButton(
            style: FilledButton.styleFrom(
              backgroundColor: Theme.of(context).colorScheme.error,
            ),
            onPressed: () => Navigator.pop(context, true),
            child: const Text('Remove'),
          ),
        ],
      ),
    );
    if (confirmed == true) {
      await _store.remove(server);
      unawaited(_onRemoved(server)); // #930
    }
  }

  Future<void> _openEditor(
    BuildContext context, {
    ServerConfig? existing,
  }) {
    return showAppBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      showDragHandle: true,
      builder: (context) => _ServerEditorSheet(
        store: _store,
        probe: _probe,
        existing: existing,
      ),
    );
  }
}

/// Add/edit form for one server: name, base URL, bearer token, plus a "Test"
/// button that probes the in-progress field values before saving.
class _ServerEditorSheet extends StatefulWidget {
  const _ServerEditorSheet({
    required this.store,
    required this.probe,
    this.existing,
  });

  final ServerStore store;
  final ProbeFn probe;

  /// The server being edited, or `null` when adding a new one.
  final ServerConfig? existing;

  @override
  State<_ServerEditorSheet> createState() => _ServerEditorSheetState();
}

class _ServerEditorSheetState extends State<_ServerEditorSheet> {
  late final _name = TextEditingController(text: widget.existing?.name ?? '');
  late final _baseUrl = TextEditingController(
    text: widget.existing?.baseUrl ?? '',
  );
  late final _bearerToken = TextEditingController(
    text: widget.existing?.bearerToken ?? '',
  );
  // #96: credentials are held ONLY for the moment of the exchange. They are
  // never put in a ServerConfig and never persisted — only the token they buy.
  final _user = TextEditingController(text: 'admin');
  final _password = TextEditingController();

  /// Sign in with a username + password, or paste a token directly.
  ///
  /// Credentials are the default because a bearer token is not something a user
  /// can obtain from the UI — it had to be read off the server's disk, which is
  /// exactly the complaint this fixes.
  bool _useCredentials = true;

  bool _testing = false;
  bool _saving = false;
  bool _signingIn = false;
  String? _testResult;
  bool _testOk = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    // Editing a server that already has a token: default to the token view so
    // its presence is visible, rather than looking like it has no auth.
    if ((widget.existing?.bearerToken ?? '').isNotEmpty) _useCredentials = false;
  }

  @override
  void dispose() {
    _name.dispose();
    _baseUrl.dispose();
    _bearerToken.dispose();
    _user.dispose();
    _password.dispose();
    super.dispose();
  }

  /// Exchanges the typed credentials for a token and drops it into the token
  /// field. The password is discarded the moment this returns.
  Future<void> _signIn() async {
    final base = _baseUrl.text.trim();
    if (base.isEmpty) {
      setState(() => _error = 'Enter a base URL first');
      return;
    }
    if (_password.text.isEmpty) {
      setState(() => _error = 'Enter the password');
      return;
    }
    setState(() {
      _signingIn = true;
      _error = null;
      _testResult = null;
    });
    try {
      final token = await ApiClient.fetchToken(
        baseUrl: base,
        user: _user.text.trim(),
        password: _password.text,
        label: 'companion',
      );
      if (!mounted) return;
      setState(() {
        _bearerToken.text = token;
        _password.clear(); // not kept a moment longer than needed
        _testOk = true;
        _testResult = 'Signed in — token received';
      });
    } on ApiException catch (e) {
      if (mounted) {
        setState(() {
          _testOk = false;
          _testResult = e.message;
        });
      }
    } catch (e) {
      if (mounted) {
        setState(() {
          _testOk = false;
          _testResult = 'Could not reach server: $e';
        });
      }
    } finally {
      if (mounted) setState(() => _signingIn = false);
    }
  }

  ServerConfig _draft() => ServerConfig(
    name: _name.text.trim(),
    baseUrl: _baseUrl.text.trim(),
    bearerToken: _bearerToken.text.trim(),
  );

  Future<void> _test() async {
    final draft = _draft();
    if (draft.baseUrl.isEmpty) {
      setState(() {
        _testResult = null;
        _error = 'Enter a base URL first';
      });
      return;
    }
    setState(() {
      _testing = true;
      _testResult = null;
      _error = null;
    });
    try {
      final info = await widget.probe(draft);
      if (!mounted) return;
      final name = info.serverName.isEmpty ? 'Reachable' : info.serverName;
      final version = info.version.isEmpty ? '?' : info.version;
      setState(() {
        _testOk = true;
        _testResult = '$name (v$version)';
      });
    } on ApiException catch (e) {
      if (mounted) {
        setState(() {
          _testOk = false;
          _testResult = e.message;
        });
      }
    } catch (e) {
      if (mounted) {
        setState(() {
          _testOk = false;
          _testResult = 'Could not reach server: $e';
        });
      }
    } finally {
      if (mounted) setState(() => _testing = false);
    }
  }

  Future<void> _save() async {
    final draft = _draft();
    if (draft.baseUrl.isEmpty) {
      setState(() => _error = 'Base URL is required');
      return;
    }
    setState(() {
      _saving = true;
      _error = null;
    });
    try {
      if (widget.existing != null) {
        await widget.store.update(widget.existing!, draft);
      } else {
        await widget.store.add(draft);
      }
      if (mounted) Navigator.of(context).pop();
    } catch (e) {
      if (mounted) setState(() => _error = 'Could not save: $e');
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final isEditing = widget.existing != null;

    return Padding(
      padding: EdgeInsets.only(
        left: AppSpacing.screenPadding,
        right: AppSpacing.screenPadding,
        top: 4,
        bottom:
            MediaQuery.of(context).viewInsets.bottom + AppSpacing.screenPadding,
      ),
      child: SingleChildScrollView(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              isEditing ? 'Edit server' : 'Add server',
              style: theme.textTheme.titleMedium,
            ),
            const SizedBox(height: 16),
            TextField(
              controller: _name,
              decoration: const InputDecoration(labelText: 'Name'),
              textInputAction: TextInputAction.next,
            ),
            const SizedBox(height: 12),
            TextField(
              controller: _baseUrl,
              decoration: const InputDecoration(
                labelText: 'Base URL',
                hintText: 'http://100.x.x.x:7681',
              ),
              keyboardType: TextInputType.url,
              autocorrect: false,
              textInputAction: TextInputAction.next,
            ),
            const SizedBox(height: 12),
            // #96: a bearer token could only be obtained by reading it off the
            // server's disk. Signing in with the same credentials you use for
            // the web UI exchanges them for a token via POST /api/auth/token.
            SegmentedButton<bool>(
              segments: const [
                ButtonSegment(
                  value: true,
                  label: Text('Username + password'),
                  icon: Icon(Icons.person_outline),
                ),
                ButtonSegment(
                  value: false,
                  label: Text('Bearer token'),
                  icon: Icon(Icons.key_outlined),
                ),
              ],
              selected: {_useCredentials},
              onSelectionChanged: (s) =>
                  setState(() => _useCredentials = s.first),
            ),
            const SizedBox(height: 12),
            if (_useCredentials) ...[
              TextField(
                controller: _user,
                decoration: const InputDecoration(labelText: 'Username'),
                autocorrect: false,
                textInputAction: TextInputAction.next,
              ),
              const SizedBox(height: 12),
              TextField(
                controller: _password,
                decoration: const InputDecoration(labelText: 'Password'),
                autocorrect: false,
                obscureText: true,
                textInputAction: TextInputAction.done,
                onSubmitted: (_) => _signingIn ? null : _signIn(),
              ),
              const SizedBox(height: 8),
              Row(
                children: [
                  FilledButton.tonal(
                    onPressed: _signingIn ? null : _signIn,
                    child: _signingIn
                        ? const SizedBox(
                            width: 16,
                            height: 16,
                            child: CircularProgressIndicator(strokeWidth: 2),
                          )
                        : const Text('Sign in'),
                  ),
                  const SizedBox(width: 12),
                  Expanded(
                    child: Text(
                      _bearerToken.text.isEmpty
                          ? 'The password is exchanged for a token and never stored.'
                          : 'Token received — Save to keep this server.',
                      style: theme.textTheme.bodySmall?.copyWith(
                        color: theme.colorScheme.onSurfaceVariant,
                      ),
                    ),
                  ),
                ],
              ),
            ] else
              TextField(
                controller: _bearerToken,
                decoration: const InputDecoration(labelText: 'Bearer token'),
                autocorrect: false,
                obscureText: true,
                textInputAction: TextInputAction.done,
              ),
            const SizedBox(height: 12),
            Row(
              children: [
                OutlinedButton(
                  onPressed: _testing ? null : _test,
                  child: _testing
                      ? const SizedBox(
                          width: 16,
                          height: 16,
                          child: CircularProgressIndicator(strokeWidth: 2),
                        )
                      : const Text('Test'),
                ),
                const SizedBox(width: 12),
                if (_testResult != null)
                  Expanded(
                    child: Text(
                      _testResult!,
                      style: theme.textTheme.bodySmall?.copyWith(
                        color: _testOk
                            ? theme.colorScheme.primary
                            : theme.colorScheme.error,
                      ),
                    ),
                  ),
              ],
            ),
            if (_error != null) ...[
              const SizedBox(height: 8),
              Text(_error!, style: TextStyle(color: theme.colorScheme.error)),
            ],
            const SizedBox(height: 20),
            Row(
              children: [
                Expanded(
                  child: OutlinedButton(
                    onPressed: () => Navigator.pop(context),
                    child: const Text('Cancel'),
                  ),
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: FilledButton(
                    onPressed: _saving ? null : _save,
                    child: _saving
                        ? const SizedBox(
                            width: 18,
                            height: 18,
                            child: CircularProgressIndicator(strokeWidth: 2),
                          )
                        : const Text('Save'),
                  ),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}

/// Global "Terminal text size" control (owner: "still need an option to
/// change font size"). Reads/writes [kTermFontSizeKey] directly — the same
/// key the session screen's font-size dialog uses — so this is just another
/// Read-aloud pace (#70). Pace is the single biggest listenability lever and the
/// comfortable value is personal, so it is a setting rather than a constant. The
/// value lives in [SpeechService] — this widget is a control over that one key,
/// never a second source of truth. Android-only, like the feature itself.
class _SpeechRateSection extends StatefulWidget {
  const _SpeechRateSection();

  @override
  State<_SpeechRateSection> createState() => _SpeechRateSectionState();
}

class _SpeechRateSectionState extends State<_SpeechRateSection> {
  double _rate = SpeechService.defaultRate;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    final v = await SpeechService.loadRate();
    if (mounted) setState(() => _rate = v);
  }

  void _onChanged(double value) {
    setState(() => _rate = value);
    unawaited(SpeechService.saveRate(value));
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Padding(
      padding: const EdgeInsets.fromLTRB(
        AppSpacing.screenPadding,
        16,
        AppSpacing.screenPadding,
        0,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Text('Read-aloud speed', style: theme.textTheme.titleMedium),
              const Spacer(),
              Text(
                '${_rate.toStringAsFixed(2)}x',
                style: theme.textTheme.titleMedium?.copyWith(
                  color: theme.colorScheme.primary,
                  fontWeight: FontWeight.w600,
                ),
              ),
            ],
          ),
          Slider(
            min: 0.6,
            max: 2,
            divisions: 28,
            value: _rate.clamp(0.6, 2),
            label: '${_rate.toStringAsFixed(2)}x',
            onChanged: _onChanged,
          ),
          // Preview uses the SAME speak path as the button, so what you hear
          // here is what you will hear from an answer.
          Align(
            alignment: Alignment.centerLeft,
            child: TextButton.icon(
              icon: const Icon(Icons.play_arrow),
              label: const Text('Preview'),
              onPressed: () => SpeechService.speak(
                'This is how the assistant will read its answers to you.',
                rate: _rate,
              ),
            ),
          ),
          Text(
            'Voice quality is set by your device: Settings › General management › '
            'Text-to-speech. Google\'s engine usually sounds better than the default.',
            style: theme.textTheme.bodySmall?.copyWith(
              color: theme.colorScheme.onSurfaceVariant,
            ),
          ),
        ],
      ),
    );
  }
}

/// place to reach the one persisted value, not a second source of truth.
class _FontSizeSection extends StatefulWidget {
  const _FontSizeSection();

  @override
  State<_FontSizeSection> createState() => _FontSizeSectionState();
}

class _FontSizeSectionState extends State<_FontSizeSection> {
  static const double _defaultSize = 10;

  double _size = _defaultSize;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    final prefs = await SharedPreferences.getInstance();
    final stored = prefs.getDouble(kTermFontSizeKey);
    if (mounted && stored != null && stored >= 6 && stored <= 24) {
      setState(() => _size = stored);
    }
  }

  void _onChanged(double value) {
    setState(() => _size = value);
    unawaited(_persist(value));
  }

  Future<void> _persist(double value) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setDouble(kTermFontSizeKey, value);
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Padding(
      padding: const EdgeInsets.fromLTRB(
        AppSpacing.screenPadding,
        16,
        AppSpacing.screenPadding,
        0,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Text('Terminal text size', style: theme.textTheme.titleMedium),
              const Spacer(),
              Text(
                '${_size.round()} pt',
                style: theme.textTheme.titleMedium?.copyWith(
                  color: theme.colorScheme.primary,
                  fontWeight: FontWeight.w600,
                ),
              ),
            ],
          ),
          Slider(
            min: 6,
            max: 24,
            divisions: 18,
            value: _size,
            label: '${_size.round()}',
            onChanged: _onChanged,
          ),
          Text(
            'Smaller fits more columns — less line wrapping.',
            style: theme.textTheme.bodySmall?.copyWith(
              color: theme.colorScheme.onSurfaceVariant,
            ),
          ),
        ],
      ),
    );
  }
}


/// "Pin sessions I start" (#595): [PinStartedSettings] holds the choice (ON by default).
class _PinStartedSection extends StatefulWidget {
  const _PinStartedSection();

  @override
  State<_PinStartedSection> createState() => _PinStartedSectionState();
}

class _PinStartedSectionState extends State<_PinStartedSection> {
  bool? _on;

  @override
  void initState() {
    super.initState();
    PinStartedSettings.instance.restore().then((v) {
      if (mounted) setState(() => _on = v);
    });
  }

  @override
  Widget build(BuildContext context) {
    return SwitchListTile(
      key: const ValueKey('settings-pin-started'),
      title: const Text('Pin sessions I start'),
      subtitle: const Text('New, forked and resumed sessions go to your favorites'),
      value: _on ?? true,
      onChanged: _on == null
          ? null
          : (v) {
              setState(() => _on = v);
              PinStartedSettings.instance.setEnabled(v);
            },
    );
  }
}

/// "Open on" (#507, #513): Mission Control's Now or its Sessions (under Browse). [LaunchSettings]
/// holds the choice; it takes effect at the next launch (switching now is a tap in the nav).
class _HomeSection extends StatefulWidget {
  const _HomeSection();

  @override
  State<_HomeSection> createState() => _HomeSectionState();
}

class _HomeSectionState extends State<_HomeSection> {
  AppHome? _home;

  @override
  void initState() {
    super.initState();
    LaunchSettings.instance.restoreHome().then((v) {
      if (mounted) setState(() => _home = v);
    });
  }

  @override
  Widget build(BuildContext context) {
    // The choice sits UNDER the words, not beside them: two segments beside a title leave
    // a phone's title a sliver wide.
    return ListTile(
      title: const Text('Open on'),
      subtitle: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        const Text('What the app shows at launch. Now and Sessions (under Browse) are a tap apart.'),
        const SizedBox(height: 8),
        SegmentedButton<AppHome>(
        key: const ValueKey('settings-launch-home'),
        showSelectedIcon: false,
        segments: const [
          ButtonSegment(value: AppHome.missionControl, label: Text('Now')),
          ButtonSegment(value: AppHome.sessions, label: Text('Sessions')),
        ],
        selected: {_home ?? AppHome.unchosen},
        onSelectionChanged: _home == null
            ? null
            : (v) {
                setState(() => _home = v.first);
                LaunchSettings.instance.setHome(v.first);
              },
        ),
      ]),
    );
  }
}
