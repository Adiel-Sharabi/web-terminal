// #991 - what a waiting cloud session waits for. The answer is given in claude.ai: a message sent
// with the CLI leaves the question open, so the options here are text and never buttons.

import 'package:flutter/material.dart';

import '../api/cloud_models.dart';
import '../theme/app_theme.dart';
import '../theme/status_colors.dart';

/// Scrolls as a whole, so whoever bounds its height can never make it overflow. The button comes
/// first: it is in view however long the question is.
class CloudWaitingCard extends StatelessWidget {
  const CloudWaitingCard({super.key, required this.waiting, this.onAnswer});

  final CloudWaiting waiting;

  /// Opens the session in claude.ai; null when there is no address to open.
  final VoidCallback? onAnswer;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final muted = theme.textTheme.bodySmall?.copyWith(color: theme.colorScheme.onSurfaceVariant);
    return Container(
      key: const ValueKey('cloud-waiting'),
      width: double.infinity,
      decoration: BoxDecoration(
        color: theme.colorScheme.surfaceContainer,
        border: const Border(top: BorderSide(color: StatusColor.waiting, width: 2)),
      ),
      child: SingleChildScrollView(
        padding: const EdgeInsets.symmetric(horizontal: AppSpacing.screenPadding, vertical: 8),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            if (onAnswer != null) ...[
              FilledButton.icon(
                key: const ValueKey('cloud-answer'),
                onPressed: onAnswer,
                icon: const Icon(Icons.open_in_new),
                label: const Text('Answer in claude.ai'),
              ),
              const SizedBox(height: 4),
            ],
            Text('A message sent from here does not answer it.', style: muted),
            ...switch (waiting) {
              CloudQuestionWaiting(:final questions) => [for (final q in questions) ..._question(theme, muted, q)],
              CloudApprovalWaiting(:final tool) => [
                  const SizedBox(height: 8),
                  Text('It may be waiting for your approval to use this tool:', style: theme.textTheme.bodyMedium),
                  Text(tool, style: theme.textTheme.bodyMedium?.copyWith(fontFamily: 'monospace')),
                ],
            },
          ],
        ),
      ),
    );
  }

  List<Widget> _question(ThemeData theme, TextStyle? muted, CloudQuestion q) => [
        const SizedBox(height: 10),
        if (q.header != null) Text(q.header!, style: muted),
        Text(q.text, style: theme.textTheme.titleSmall),
        if (q.multiSelect) Text('More than one can be picked.', style: muted),
        for (final o in q.options)
          Padding(
            padding: const EdgeInsets.only(left: 12, top: 6),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(o.label, style: theme.textTheme.bodyMedium),
                if (o.description != null) Text(o.description!, style: muted),
              ],
            ),
          ),
      ];
}
