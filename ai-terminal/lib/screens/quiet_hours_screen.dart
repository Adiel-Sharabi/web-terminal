/// Quiet hours (#699): when a server HOLDS its pushes (nights, Shabbat, Yom Tov) and sends
/// one summary when they end. One form, saved on EVERY server, because each server keeps
/// its own `supervisor.quietHours` and holds its own sessions' pushes. The form starts from
/// the first server that answers; a server that cannot be reached is named, never skipped
/// silently. A session can opt out on its own (its action sheet: "Ignore quiet hours").
///
/// #868 - "Mute everything until" sends the mute ALONE to every server (never the form, which
/// would overwrite servers that differ), with one instant for all.
library;

import 'package:flutter/material.dart';

import '../api/api_client.dart';
import '../api/models.dart';
import '../services/server_store.dart';
import '../theme/app_theme.dart';

typedef ApiFor = ApiClient Function(ServerConfig server);

/// The next time the clock reads [t]: today when still ahead of [now], else tomorrow.
DateTime nextOccurrence(DateTime now, TimeOfDay t) {
  final today = DateTime(now.year, now.month, now.day, t.hour, t.minute);
  return today.isAfter(now) ? today : DateTime(now.year, now.month, now.day + 1, t.hour, t.minute);
}

class QuietHoursScreen extends StatefulWidget {
  QuietHoursScreen({super.key, List<ServerConfig>? servers, ApiFor? apiFor, DateTime Function()? now})
      : servers = servers ?? ServerStore.instance.servers,
        apiFor = apiFor ?? ApiClient.new,
        now = now ?? DateTime.now;

  final List<ServerConfig> servers;
  final ApiFor apiFor;
  final DateTime Function() now;

  @override
  State<QuietHoursScreen> createState() => _QuietHoursScreenState();
}

class _QuietHoursScreenState extends State<QuietHoursScreen> {
  bool _loading = true;
  bool _saving = false;
  bool _readAny = false; // Save stays off until one server answered: never overwrite blind
  bool _enabled = true;
  bool _nightsOn = true;
  bool _holyDays = true;
  int _from = 22 * 60;
  int _to = 8 * 60;
  final Map<String, String> _status = {}; // server name -> short result line
  bool _muting = false;
  final Map<String, int> _muted = {}; // server name -> muted until (epoch ms)
  final Map<String, String> _muteFailed = {}; // server name -> what did not happen

  @override
  void initState() {
    super.initState();
    _load();
  }

  String _label(ServerConfig s) => s.name.isEmpty ? s.baseUrl : s.name;

  /// One line a server's setting reads as, so two servers compare by what they say.
  static String _summary(QuietHours q) {
    if (!q.enabled) return 'off';
    final n = QuietHours.parseNights(q.nights);
    final nights = n == null ? 'no nights' : QuietHours.formatNights(n.from, n.to);
    return '$nights${q.holyDays ? ', Shabbat + Yom Tov' : ''}';
  }

  Future<void> _load() async {
    var seeded = false;
    String? seedSummary;
    final read = <String, QuietHours>{};
    for (final s in widget.servers) {
      try {
        final q = await widget.apiFor(s).quietHours();
        read[_label(s)] = q;
        if (q.muteUntil != null) _muted[_label(s)] = q.muteUntil!;
        if (!seeded) {
          seeded = true;
          _readAny = true;
          seedSummary = _summary(q);
          _enabled = q.enabled;
          _holyDays = q.holyDays;
          final n = QuietHours.parseNights(q.nights);
          _nightsOn = n != null;
          if (n != null) {
            _from = n.from;
            _to = n.to;
          }
        }
      } catch (e) {
        _status[_label(s)] = 'could not be read';
      }
    }
    // Show what each server holds now; a server that differs from the form says so, so
    // saving is a visible decision to overwrite it (#699).
    for (final e in read.entries) {
      final sum = _summary(e.value);
      final differs = sum != seedSummary;
      _status[e.key] = '$sum${e.value.quietNow ? ' (quiet now)' : ''}${differs ? ' - differs, Save will replace it' : ''}';
    }
    if (mounted) setState(() => _loading = false);
  }

  Future<void> _pick(bool start) async {
    final cur = start ? _from : _to;
    final t = await showTimePicker(
      context: context,
      initialTime: TimeOfDay(hour: cur ~/ 60, minute: cur % 60),
    );
    if (t == null) return;
    setState(() {
      if (start) {
        _from = t.hour * 60 + t.minute;
      } else {
        _to = t.hour * 60 + t.minute;
      }
    });
  }

  Future<void> _save() async {
    if (_nightsOn && _from == _to) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('Night start and end must differ')),
      );
      return;
    }
    setState(() => _saving = true);
    final q = QuietHours(
      enabled: _enabled,
      nights: _nightsOn ? QuietHours.formatNights(_from, _to) : null,
      holyDays: _holyDays,
    );
    final failed = <String>[];
    for (final s in widget.servers) {
      try {
        await widget.apiFor(s).setQuietHours(q);
        _status[_label(s)] = 'saved';
      } catch (e) {
        failed.add(_label(s));
        _status[_label(s)] = 'NOT saved';
      }
    }
    if (!mounted) return;
    setState(() => _saving = false);
    final total = widget.servers.length;
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(
      content: Text(failed.isEmpty
          ? 'Saved on ${total == 1 ? 'the server' : 'all $total servers'}'
          : 'Saved on ${total - failed.length} of $total. Not saved: ${failed.join(', ')}'),
    ));
  }

  Future<void> _pickMute() async {
    final t = await showTimePicker(
      context: context,
      helpText: 'Mute everything until',
      initialTime: TimeOfDay.fromDateTime(widget.now().add(const Duration(hours: 1))),
    );
    if (t == null || !mounted) return;
    await _mute(nextOccurrence(widget.now(), t).millisecondsSinceEpoch);
  }

  /// Mutes until [until] on every server, or unmutes (null). A server counts only when its reply
  /// says what was asked: an older one refuses, or answers without it.
  Future<void> _mute(int? until) async {
    setState(() {
      _muting = true;
      _muteFailed.clear();
    });
    final failed = until == null ? 'NOT unmuted' : 'NOT muted';
    await Future.wait(widget.servers.map((s) async {
      final name = _label(s);
      try {
        final got = (await widget.apiFor(s).setMute(until)).muteUntil;
        got == null ? _muted.remove(name) : _muted[name] = got;
        if (got != until) _muteFailed[name] = failed;
      } catch (_) {
        _muteFailed[name] = failed;
      }
    }));
    if (!mounted) return;
    setState(() => _muting = false);
    final total = widget.servers.length;
    final done = until == null ? 'Unmuted' : 'Muted until ${_clock(until)}';
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(
      content: Text(_muteFailed.isEmpty
          ? '$done on ${total == 1 ? 'the server' : 'all $total servers'}'
          : '$done on ${total - _muteFailed.length} of $total. $failed: ${_muteFailed.keys.join(', ')}'),
    ));
  }

  /// An instant as the person reads it: `HH:MM`, with "tomorrow" when it is not today.
  String _clock(int ms) {
    final at = DateTime.fromMillisecondsSinceEpoch(ms);
    final today = widget.now();
    final sameDay = at.year == today.year && at.month == today.month && at.day == today.day;
    return '${_hm(at.hour * 60 + at.minute)}${sameDay ? '' : ' tomorrow'}';
  }

  /// The mute in force, as one line: the time alone when every server holds the same one.
  String? _muteState() {
    final now = widget.now().millisecondsSinceEpoch;
    final live = {for (final e in _muted.entries) if (e.value > now) e.key: e.value};
    if (live.isEmpty) return null;
    if (live.length == widget.servers.length && live.values.toSet().length == 1) {
      return 'Muted until ${_clock(live.values.first)}';
    }
    return 'Muted: ${[for (final e in live.entries) '${e.key} until ${_clock(e.value)}'].join(', ')}';
  }

  String _hm(int m) =>
      '${(m ~/ 60).toString().padLeft(2, '0')}:${(m % 60).toString().padLeft(2, '0')}';

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final muted = _muteState();
    return Scaffold(
      appBar: AppBar(title: const Text('Quiet hours')),
      body: _loading
          ? const Center(child: CircularProgressIndicator())
          : ListView(
              padding: const EdgeInsets.only(bottom: 32),
              children: [
                Padding(
                  padding: const EdgeInsets.all(AppSpacing.screenPadding),
                  child: Text(
                    'In quiet hours a notification is held, not dropped: one summary '
                    'arrives when they end. A session can ignore quiet hours from its '
                    'notification menu.',
                    style: theme.textTheme.bodyMedium,
                  ),
                ),
                ListTile(
                  key: const ValueKey('quiet-mute'),
                  leading: const Icon(Icons.notifications_off_outlined),
                  title: Text(muted ?? 'Mute everything until...'),
                  subtitle: const Text('Also sessions that ignore quiet hours.'),
                  trailing: muted == null
                      ? null
                      : TextButton(
                          key: const ValueKey('quiet-unmute'),
                          onPressed: _muting ? null : () => _mute(null),
                          child: const Text('Unmute'),
                        ),
                  onTap: _muting ? null : _pickMute,
                ),
                for (final e in _muteFailed.entries)
                  ListTile(
                    dense: true,
                    title: Text('${e.key}: ${e.value}', style: TextStyle(color: theme.colorScheme.error)),
                  ),
                SwitchListTile(
                  key: const ValueKey('quiet-enabled'),
                  title: const Text('Quiet hours'),
                  value: _enabled,
                  onChanged: (v) => setState(() => _enabled = v),
                ),
                SwitchListTile(
                  key: const ValueKey('quiet-nights'),
                  title: const Text('Every night'),
                  value: _nightsOn,
                  onChanged: _enabled ? (v) => setState(() => _nightsOn = v) : null,
                ),
                ListTile(
                  key: const ValueKey('quiet-from'),
                  enabled: _enabled && _nightsOn,
                  title: const Text('From'),
                  trailing: Text(_hm(_from)),
                  onTap: _enabled && _nightsOn ? () => _pick(true) : null,
                ),
                ListTile(
                  key: const ValueKey('quiet-to'),
                  enabled: _enabled && _nightsOn,
                  title: const Text('Until'),
                  trailing: Text(_hm(_to)),
                  onTap: _enabled && _nightsOn ? () => _pick(false) : null,
                ),
                SwitchListTile(
                  key: const ValueKey('quiet-holy'),
                  title: const Text('Shabbat and Yom Tov'),
                  value: _holyDays,
                  onChanged: _enabled ? (v) => setState(() => _holyDays = v) : null,
                ),
                Padding(
                  padding: const EdgeInsets.all(AppSpacing.screenPadding),
                  child: FilledButton(
                    key: const ValueKey('quiet-save'),
                    onPressed: (_saving || !_readAny) ? null : _save,
                    child: Text(_saving ? 'Saving...' : 'Save on every server'),
                  ),
                ),
                for (final e in _status.entries)
                  ListTile(
                    dense: true,
                    title: Text(e.key),
                    subtitle: Text(e.value),
                  ),
              ],
            ),
    );
  }
}
