/// Says it BEFORE a token dies (#781): a held server token with fewer than
/// [kTokenWarnBeforeDays] days left that the renewal has not been able to replace.
///
/// A token the server already refuses is the offline banner's business ("needs sign-in");
/// this one is the warning ahead of it, so the lock-out of 2026-12-20 is not the first sign.
/// Silent while every token has time left, while the server does not say, and for a server
/// too old to renew (nothing to tell the user that they could act on).
library;

import 'package:flutter/material.dart';

import '../services/token_renewal.dart';
import '../theme/app_theme.dart';
import '../theme/status_colors.dart';

class TokenExpiryBanner extends StatelessWidget {
  const TokenExpiryBanner({super.key, required this.expiring});

  /// The tokens running out, soonest first ([TokenRenewal.expiringAmong]).
  final List<ExpiringToken> expiring;

  /// "today", "in 1 day", "in 9 days" - also what the servers list says under a server.
  static String when(int days) => days <= 0 ? 'today' : days == 1 ? 'in 1 day' : 'in $days days';

  /// The words, public so a test can assert them without pumping the widget.
  static String messageFor(List<ExpiringToken> expiring) {
    String name(ExpiringToken e) => e.server.name.isEmpty ? e.server.baseUrl : e.server.name;
    if (expiring.length == 1) {
      final e = expiring.first;
      return '${name(e)}\'s token expires ${when(e.daysLeft)} and could not be renewed. '
          'Settings › Servers › ${name(e)}';
    }
    final each = [for (final e in expiring) '${name(e)} ${when(e.daysLeft)}'];
    return 'Tokens expire soon and could not be renewed: ${each.join(', ')}. Settings › Servers';
  }

  @override
  Widget build(BuildContext context) {
    if (expiring.isEmpty) return const SizedBox.shrink();
    final theme = Theme.of(context);
    return Container(
      key: const ValueKey('token-expiry-banner'),
      margin: const EdgeInsets.fromLTRB(
        AppSpacing.screenPadding,
        8,
        AppSpacing.screenPadding,
        0,
      ),
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
      decoration: BoxDecoration(
        color: StatusColor.serverNeedsAuth.withValues(alpha: 0.12),
        borderRadius: BorderRadius.circular(AppShape.medium),
        border: Border(left: BorderSide(color: StatusColor.serverNeedsAuth, width: 4)),
      ),
      child: Row(
        children: [
          const Icon(Icons.schedule, size: 16),
          const SizedBox(width: 8),
          Expanded(child: Text(messageFor(expiring), style: theme.textTheme.bodyMedium)),
        ],
      ),
    );
  }
}
