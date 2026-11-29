/// The one-time "What's new" dialog, shown on the first start after an update.
library;

import 'package:flutter/material.dart';
import 'package:package_info_plus/package_info_plus.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../util/whats_new.dart';

/// SharedPreferences key: the version whose notes were last shown.
const String kWhatsNewSeenKey = 'whatsNewSeenVersion';

/// Shows the notes if this build is newer than the last one that showed them.
/// Never throws: release notes are chrome, a failed probe just shows nothing.
Future<void> maybeShowWhatsNew(BuildContext context) async {
  try {
    final info = await PackageInfo.fromPlatform();
    final prefs = await SharedPreferences.getInstance();
    final entries =
        whatsNewToShow(prefs.getString(kWhatsNewSeenKey), info.version);
    // Remember before showing: a crash while open must not loop it forever.
    await prefs.setString(kWhatsNewSeenKey, info.version);
    if (entries.isEmpty || !context.mounted) return;
    await showDialog<void>(
      context: context,
      builder: (c) => WhatsNewDialog(entries: entries),
    );
  } catch (_) {}
}

class WhatsNewDialog extends StatelessWidget {
  const WhatsNewDialog({super.key, required this.entries});
  final List<WhatsNewEntry> entries;

  @override
  Widget build(BuildContext context) {
    final t = Theme.of(context).textTheme;
    return AlertDialog(
      title: const Text("What's new"),
      content: SizedBox(
        width: 420,
        child: SingleChildScrollView(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            mainAxisSize: MainAxisSize.min,
            children: [
              for (final e in entries) ...[
                Text('Version ${e.version}', style: t.titleSmall),
                const SizedBox(height: 6),
                for (final i in e.items)
                  Padding(
                    padding: const EdgeInsets.only(bottom: 6),
                    child: Row(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        const Text('•  '),
                        Expanded(child: SelectableText(i)),
                      ],
                    ),
                  ),
                const SizedBox(height: 8),
              ],
            ],
          ),
        ),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(context).pop(),
          child: const Text('Got it'),
        ),
      ],
    );
  }
}
