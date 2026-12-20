/// #705 - the ONE status vocabulary of Mission Control (DESIGN.md "Status vocabulary").
///
/// Five statuses, each with one colour and one label. A screen maps its own source state to a
/// [WorkStatus] through a `workStatusOf...` function here and reads the colour and the words from
/// the status; it never picks a colour for a state itself. `test/status_vocabulary_test.dart`
/// fails when a Mission Control file maps a state to a colour on its own.
library;

import 'package:flutter/material.dart';

import 'app_theme.dart';

enum WorkStatus {
  /// A person must answer, approve, decide or do something before this moves.
  you(AppColors.caution, 'Needs you'),

  /// It should be moving and is not: an API error, a suspect wait, a stranded item.
  stuck(AppColors.error, 'Stuck'),

  /// It is moving on its own right now.
  working(AppColors.signalBlue, 'Working'),

  /// It waits on something other than the person; the no-signal status (idle is this, with a narrower label).
  waiting(AppColors.onSurfaceVariant, 'Waiting'),

  /// Finished, delivered or taken.
  done(AppColors.signalGreen, 'Done');

  const WorkStatus(this.color, this.label);
  final Color color;
  final String label;
}

/// A Now row's pill (`McNowRow.pill`): `you`, `stuck`, `waiting`; anything else is a stage and moves.
WorkStatus workStatusOfNowPill(String pill) => switch (pill) {
      'you' => WorkStatus.you,
      'stuck' => WorkStatus.stuck,
      'waiting' => WorkStatus.waiting,
      _ => WorkStatus.working,
    };

/// A mission's state (`McEffort.state`, and a Sessions row's `state`): `needs-you`, `stuck`, `moving`; anything else waits.
WorkStatus workStatusOfMissionState(String? state) => switch (state) {
      'needs-you' => WorkStatus.you,
      'stuck' => WorkStatus.stuck,
      'moving' => WorkStatus.working,
      _ => WorkStatus.waiting,
    };

/// A Board card's wait badge (`McBadge.kind`): `you`, `suspect` (stuck), `legit` and anything else wait.
WorkStatus workStatusOfBadge(String kind) => switch (kind) {
      'you' => WorkStatus.you,
      'suspect' => WorkStatus.stuck,
      _ => WorkStatus.waiting,
    };

/// A child session of a mission: it asks the person, or it works, or it waits.
WorkStatus workStatusOfKid({required bool asksYou, String? status}) => asksYou
    ? WorkStatus.you
    : (status == 'working' ? WorkStatus.working : WorkStatus.waiting);
