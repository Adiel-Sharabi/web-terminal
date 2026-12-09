// #512 - Mission Control's one "Start work" entry point.
//
// A sheet: the project -> its work items (the server's subjects, ticked, and any refs
// typed in), a hunt with no list, or (#650) the task described in words, whose agent finds
// or opens its work item -> the machine (the server's suggestion, the least loaded healthy
// one, preselected) -> Start. A first prompt that does not fit the launch command comes
// back as `firstPrompt` and is pasted into the new session's compose bar. The SERVER starts the session, names it,
// briefs its agent and binds it to the project and the work items at birth
// (`POST /api/mc/start`), so it is on its subject before it reports anything; this
// sheet only collects the choices and then opens the new session.

import 'package:flutter/material.dart';

import '../../api/api_client.dart';
import '../../api/mc_models.dart';
import '../../api/models.dart';
import '../../services/mc_feed.dart';
import '../../theme/app_theme.dart';
import '../../util/session_draft.dart';
import '../../widgets/app_bottom_sheet.dart';

/// Opens the Start work sheet; on a start, opens the new session with [onOpenSession]
/// (with the session object built from the answer, null when its server is not in this
/// app's list). [projectId] preselects a project (the Project screen passes its own).
Future<void> showStartWorkSheet(
  BuildContext context, {
  required McFeed feed,
  required void Function(String sessionId, Session? initial) onOpenSession,
  String? projectId,
  List<String> subjectKeys = const [],
  McStartMission? mission,
  void Function(String text)? onSay,
}) async {
  final started = await showAppBottomSheet<McStartResult>(
    context: context,
    isScrollControlled: true,
    showDragHandle: false,
    builder: (_) => McStartWorkSheet(feed: feed, projectId: projectId, subjectKeys: subjectKeys, mission: mission),
  );
  if (started == null) return;
  // #593 - a server too old to place it under the mission started it on its own: said, never hidden.
  if (mission != null && started.parentId == null) {
    onSay?.call('Started, but this server is too old to put it under ${mission.name}: it runs on its own');
  }
  // #650 - too long (or too odd) for the launch command: waiting in its compose bar, said so.
  final paste = started.firstPrompt;
  if (paste != null) {
    await stageFirstPrompt(started.sessionId, paste);
    onSay?.call('The task is in the new session\'s compose bar: send it once Claude is ready');
  }
  onOpenSession(started.sessionId, feed.startedSession(started));
}

/// The most work items one start may name: the server refuses more (`lib/mc-binding.js`
/// MAX_SUBJECTS; the two are held equal by scripts/check-shared-constants.js).
const int kMcStartMaxSubjects = 10;

/// #593 - the work items a mission's + ticks: its tracker items only (a session-local item,
/// `<key>@<session id>` from lib/mc-subjects.js subjectKeyOf, names nothing the server can bind),
/// at most [kMcStartMaxSubjects], in the mission's own order. A pre-fill the server would refuse
/// as it stands is never offered.
List<String> mcMissionPrefill(Iterable<String> keys) =>
    [for (final k in keys) if (!k.contains('@')) k].take(kMcStartMaxSubjects).toList();

/// #593 - the mission a start comes from: the new session is opened under its live lead.
class McStartMission {
  final String id;
  final String name;
  const McStartMission({required this.id, required this.name});
}

/// #650 - the longest brief (or described task) one start takes: the server refuses more
/// (`lib/mc-start.js` BRIEF_MAX; the two are held equal by scripts/check-shared-constants.js).
const int kMcStartBriefMax = 8000;

/// #512/#650 - what a start is about: work items, a bug hunt, or a task described in words.
enum McStartMode { items, hunt, describe }

/// The refs typed into the free field: split on commas and blanks.
List<String> mcTypedRefs(String text) =>
    [for (final p in text.split(RegExp(r'[,\s]+'))) if (p.trim().isNotEmpty) p.trim()];

class McStartWorkSheet extends StatefulWidget {
  const McStartWorkSheet({super.key, required this.feed, this.projectId, this.subjectKeys = const [], this.mission});

  /// #593 - started from a mission: the server opens the session under that mission's live lead.
  final McStartMission? mission;
  final McFeed feed;
  final String? projectId;

  /// #561 - work items to start on, from an item the Running home lists as not running: ticked
  /// when the project's list has them, else put in the free field as typed refs.
  final List<String> subjectKeys;

  @override
  State<McStartWorkSheet> createState() => _McStartWorkSheetState();
}

class _McStartWorkSheetState extends State<McStartWorkSheet> {
  final _refs = TextEditingController();
  final _brief = TextEditingController();
  String? _project;
  McStartMode _mode = McStartMode.items;
  bool get _hunt => _mode == McStartMode.hunt;
  final Set<String> _ticked = {};

  /// [McStartWorkSheet.subjectKeys] until the first list of the project has been read.
  late List<String> _preselect = widget.subjectKeys;
  List<McSubject>? _subjects;
  String? _subjectsError;
  McMachines? _machines;
  String? _machinesError;
  String? _server;

  /// #523 - the line to bind to: null none, [_newLine] a new name, else a line id.
  String? _line;
  static const String _newLine = '+new';
  final _lineName = TextEditingController();
  List<(String, String, String?)> _lineChoices = const [];
  bool _busy = false;
  String? _error;
  int _seq = 0;

  /// The configured projects a session can be started in (`other` has no folder).
  List<McProject> get _projects =>
      [for (final p in widget.feed.now?.projects ?? const <McProject>[]) if (p.id != 'other') p];

  @override
  void initState() {
    super.initState();
    final ps = _projects;
    _project = ps.any((p) => p.id == widget.projectId) ? widget.projectId : (ps.isEmpty ? null : ps.first.id);
    _refs.addListener(() => setState(() {}));
    _brief.addListener(() => setState(() {}));
    _lineName.addListener(() => setState(() {}));
    _loadSubjects();
    _loadLines();
    _loadMachines();
  }

  @override
  void dispose() {
    _refs.dispose();
    _brief.dispose();
    _lineName.dispose();
    super.dispose();
  }

  int _linesSeq = 0;

  /// The lines of the chosen project to pick from. A server without lines (404) or any
  /// failure leaves the picker out: starting work never waits on it.
  Future<void> _loadLines() async {
    final p = _project;
    final seq = ++_linesSeq;
    setState(() {
      _lineChoices = const [];
      _line = null;
      _lineName.clear();
    });
    if (p == null) return;
    try {
      final r = await widget.feed.lines(project: p);
      if (!mounted || seq != _linesSeq) return;
      setState(() => _lineChoices = [
            for (final c in r.choices)
              if (_inProject(r, c.$1, p)) c
          ]);
    } catch (_) {
      // No picker: the session starts on the rules' line.
    }
  }

  /// Whether line [id] belongs to project [p] (the server filters by project; this only
  /// keeps a line of another project out of the picker should it send one).
  static bool _inProject(McLines r, String id, String p) {
    for (final c in r.configured) {
      if (c.id == id) return c.project == null || c.project == p;
    }
    for (final l in r.lines) {
      if (l.id == id) return l.project == null || l.project == p;
    }
    return true;
  }

  Future<void> _loadSubjects() async {
    final p = _project;
    final seq = ++_seq;
    setState(() {
      _subjects = null;
      _subjectsError = null;
      _ticked.clear();
    });
    if (p == null) return;
    try {
      final r = await widget.feed.subjects(project: p);
      if (!mounted || seq != _seq) return;
      // Only a tracker's work item can be started on: a subject of one session alone
      // (`<key>@<session id>`) names nothing the server could bind to.
      final list = [
        for (final s in r.subjects)
          if (s.inFilter(McSubjectFilter.active) && !s.key.contains('@')) s
      ];
      // #561 - the item this sheet was opened on: ticked when listed, else typed in for the person to see.
      final listed = {for (final s in list) s.key};
      final rest = [for (final k in _preselect) if (!listed.contains(k)) k];
      if (rest.isNotEmpty && _refs.text.isEmpty) _refs.text = rest.join(', ');
      setState(() {
        _subjects = list;
        _ticked.addAll(_preselect.where(listed.contains));
        _preselect = const [];
      });
    } on ApiException catch (e) {
      if (mounted && seq == _seq) setState(() => _subjectsError = e.message);
    } catch (e) {
      if (mounted && seq == _seq) setState(() => _subjectsError = '$e');
    }
  }

  Future<void> _loadMachines() async {
    try {
      final m = await widget.feed.machines();
      if (!mounted) return;
      setState(() {
        _machines = m;
        _server ??= m.suggested;
      });
    } on ApiException catch (e) {
      if (mounted) setState(() => _machinesError = e.message);
    } catch (e) {
      if (mounted) setState(() => _machinesError = '$e');
    }
  }

  /// The work items sent (a hunt starts from the ticked ones, as ever); none when the task is described
  /// (its agent finds or opens one).
  List<String> get _chosen => _mode == McStartMode.describe ? const [] : [..._ticked, ...mcTypedRefs(_refs.text)];

  bool get _canStart =>
      !_busy &&
      _project != null &&
      _server != null &&
      switch (_mode) {
        McStartMode.items => _chosen.isNotEmpty,
        McStartMode.hunt => true,
        McStartMode.describe => _brief.text.trim().isNotEmpty,
      };

  Future<void> _start() async {
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final brief = _brief.text.trim();
      final newName = _lineName.text.trim();
      final r = await widget.feed.start(
        line: _line != null && _line != _newLine ? _line : null,
        lineName: _line == _newLine && newName.isNotEmpty ? newName : null,
        project: _project!,
        subjects: _chosen,
        hunt: _hunt,
        server: _server!,
        brief: brief.isEmpty ? null : brief,
        mission: widget.mission?.id,
      );
      if (mounted) Navigator.of(context).pop(r);
    } on ApiException catch (e) {
      if (mounted) setState(() => _error = e.message);
    } catch (e) {
      if (mounted) setState(() => _error = '$e');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final muted = theme.textTheme.bodySmall?.copyWith(color: AppColors.onSurfaceVariant);
    final projects = _projects;
    final machines = _machines?.machines ?? const <McMachine>[];
    return Padding(
      padding: EdgeInsets.only(bottom: MediaQuery.of(context).viewInsets.bottom),
      child: ListView(
        key: const ValueKey('mc-start-sheet'),
        shrinkWrap: true,
        padding: const EdgeInsets.fromLTRB(16, 16, 16, 24),
        children: [
          Text('Start work', style: theme.textTheme.titleLarge),
          if (widget.mission != null) ...[
            const SizedBox(height: 4),
            Text('In mission ${widget.mission!.name}: the session joins it, under its lead.',
                key: const ValueKey('mc-start-mission'), style: muted),
          ],
          const SizedBox(height: 12),
          if (projects.isEmpty)
            Text('No project yet: add one under Projects in Settings, with the folder its sessions start in.',
                key: const ValueKey('mc-start-no-projects'), style: muted)
          else
            DropdownButtonFormField<String>(
              key: const ValueKey('mc-start-project'),
              initialValue: _project,
              decoration: const InputDecoration(labelText: 'Project'),
              items: [for (final p in projects) DropdownMenuItem(value: p.id, child: Text(p.name))],
              onChanged: (v) {
                setState(() => _project = v);
                _loadSubjects();
                _loadLines();
              },
            ),
          const SizedBox(height: 12),
          SegmentedButton<McStartMode>(
            key: const ValueKey('mc-start-mode'),
            segments: const [
              ButtonSegment(value: McStartMode.items, label: Text('Work items'), icon: Icon(Icons.task_alt)),
              ButtonSegment(value: McStartMode.hunt, label: Text('Hunt'), icon: Icon(Icons.bug_report_outlined)),
              ButtonSegment(value: McStartMode.describe, label: Text('Describe'), icon: Icon(Icons.edit_note)),
            ],
            selected: {_mode},
            onSelectionChanged: (s) => setState(() => _mode = s.first),
          ),
          const SizedBox(height: 8),
          if (_hunt)
            Text('A bug hunt in the project, with no list: what it finds becomes its own work items.', style: muted),
          if (_mode == McStartMode.describe)
            Text('Say what it should do. It finds the work item this belongs to in the project\'s tracker, or opens one, '
                'then does it.',
                key: const ValueKey('mc-start-describe-note'), style: muted),
          if (_mode == McStartMode.items) ...[
            if (_subjectsError != null)
              Text('Could not read the work items: $_subjectsError', style: muted)
            else if (_subjects == null && _project != null)
              const Padding(padding: EdgeInsets.all(8), child: LinearProgressIndicator())
            else
              for (final s in _subjects ?? const <McSubject>[])
                CheckboxListTile(
                  key: ValueKey('mc-start-subject-${s.key}'),
                  dense: true,
                  contentPadding: EdgeInsets.zero,
                  controlAffinity: ListTileControlAffinity.leading,
                  value: _ticked.contains(s.key),
                  title: Text('${s.ref ?? s.key}  ${s.title ?? ''}', maxLines: 1, overflow: TextOverflow.ellipsis),
                  onChanged: (on) => setState(() => on == true ? _ticked.add(s.key) : _ticked.remove(s.key)),
                ),
            TextField(
              key: const ValueKey('mc-start-refs'),
              controller: _refs,
              decoration: const InputDecoration(
                labelText: 'Other work items',
                hintText: '#123, owner/repo#123, ado:123',
              ),
            ),
          ],
          if (_lineChoices.isNotEmpty) ...[
            const SizedBox(height: 12),
            DropdownButtonFormField<String?>(
              key: const ValueKey('mc-start-line'),
              initialValue: _line,
              isExpanded: true,
              decoration: const InputDecoration(labelText: 'Line of work (optional)'),
              items: [
                const DropdownMenuItem<String?>(value: null, child: Text('None - the rules choose')),
                for (final (id, name, project) in _lineChoices)
                  DropdownMenuItem<String?>(
                      value: id, child: Text(project == null ? name : '$name ($project)', overflow: TextOverflow.ellipsis)),
                const DropdownMenuItem<String?>(value: _newLine, child: Text('New line...')),
              ],
              onChanged: (v) => setState(() => _line = v),
            ),
            if (_line == _newLine)
              TextField(
                key: const ValueKey('mc-start-line-new'),
                controller: _lineName,
                maxLength: kMcLineNameMax,
                maxLines: 1,
                decoration: const InputDecoration(labelText: 'New line name'),
              ),
          ],
          const SizedBox(height: 12),
          if (_machinesError != null)
            Text('Could not read the machines: $_machinesError', style: muted)
          else if (_machines == null)
            const Padding(padding: EdgeInsets.all(8), child: LinearProgressIndicator())
          else
            DropdownButtonFormField<String>(
              key: const ValueKey('mc-start-machine'),
              initialValue: _server,
              isExpanded: true,
              decoration: const InputDecoration(labelText: 'Machine'),
              items: [
                for (final m in machines)
                  DropdownMenuItem(
                    value: m.name,
                    enabled: m.ok,
                    child: Text(
                      '${m.name}${m.name == _machines?.suggested ? ' (suggested)' : ''} - ${m.line}',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: m.ok ? null : muted,
                    ),
                  ),
              ],
              onChanged: (v) => setState(() => _server = v),
            ),
          const SizedBox(height: 12),
          TextField(
            key: const ValueKey('mc-start-brief'),
            controller: _brief,
            maxLength: kMcStartBriefMax,
            minLines: _mode == McStartMode.describe ? 3 : 1,
            maxLines: 8,
            decoration: InputDecoration(
              labelText: _mode == McStartMode.describe ? 'What should it do?' : 'Brief for the agent (optional)',
              helperText: 'Too long for the launch command? It waits in the new session\'s compose bar for you to send.',
              helperMaxLines: 2,
            ),
          ),
          if (_error != null)
            Padding(
              padding: const EdgeInsets.only(bottom: 8),
              child: Text(_error!, key: const ValueKey('mc-start-error'), style: TextStyle(color: theme.colorScheme.error)),
            ),
          Align(
            alignment: Alignment.centerRight,
            child: FilledButton.icon(
              key: const ValueKey('mc-start-go'),
              onPressed: _canStart ? _start : null,
              icon: _busy
                  ? const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2))
                  : const Icon(Icons.play_arrow),
              label: const Text('Start'),
            ),
          ),
        ],
      ),
    );
  }
}
