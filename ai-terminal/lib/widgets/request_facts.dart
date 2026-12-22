// #829 - the facts of a request waiting for approval, drawn the same on the card on Now and in the pop-up.

import 'package:flutter/material.dart';

import '../theme/app_theme.dart';
import 'directional_text.dart';

/// #763 - the start of a request's long detail (a task can be thousands of characters of instructions), shown before a
/// tap opens the rest; null when [text] is short enough to show whole.
String? mcFactStart(String text) {
  final lines = text.split('\n');
  if (text.length <= 500 && lines.length <= 10) return null;
  return '${String.fromCharCodes(lines.take(6).join('\n').runes.take(280)).trimRight()}...';
}

class RequestFacts extends StatefulWidget {
  const RequestFacts(this.facts, {super.key});

  final List<({String label, String value})> facts;

  @override
  State<RequestFacts> createState() => _RequestFactsState();
}

class _RequestFactsState extends State<RequestFacts> {
  /// The long details that are open, by label.
  final Set<String> _open = {};

  /// One detail: whole, or its start with a button that opens the rest in place.
  Widget _value(({String label, String value}) f, TextStyle? style) {
    final start = mcFactStart(f.value);
    if (start == null) return DirectionalText(f.value, style: style);
    final open = _open.contains(f.label);
    return Column(crossAxisAlignment: CrossAxisAlignment.start, mainAxisSize: MainAxisSize.min, children: [
      DirectionalText(open ? f.value : start, key: ValueKey('req-fact-${f.label}'), style: style),
      TextButton(
        key: ValueKey('req-fact-more-${f.label}'),
        style: TextButton.styleFrom(padding: EdgeInsets.zero),
        onPressed: () => setState(() => open ? _open.remove(f.label) : _open.add(f.label)),
        child: Text(open ? 'Show less' : 'Read all of it (${f.value.length} characters)'),
      ),
    ]);
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final muted = theme.textTheme.bodySmall?.copyWith(color: AppColors.onSurfaceVariant);
    return Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      for (final f in widget.facts)
        Padding(
          padding: const EdgeInsets.only(top: 6),
          child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
            SizedBox(width: 76, child: Text(f.label, style: muted)),
            Expanded(child: _value(f, theme.textTheme.bodyLarge)),
          ]),
        ),
    ]);
  }
}
