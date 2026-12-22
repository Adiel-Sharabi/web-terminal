// #829 - the facts of a request waiting for approval, drawn the same on the card on Now and in the pop-up.

import 'package:flutter/material.dart';

import '../theme/app_theme.dart';
import 'directional_text.dart';

class RequestFacts extends StatelessWidget {
  const RequestFacts(this.facts, {super.key});

  final List<({String label, String value})> facts;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final muted = theme.textTheme.bodySmall?.copyWith(color: AppColors.onSurfaceVariant);
    return Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      for (final f in facts)
        Padding(
          padding: const EdgeInsets.only(top: 6),
          child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
            SizedBox(width: 76, child: Text(f.label, style: muted)),
            Expanded(child: DirectionalText(f.value, style: theme.textTheme.bodyLarge)),
          ]),
        ),
    ]);
  }
}
