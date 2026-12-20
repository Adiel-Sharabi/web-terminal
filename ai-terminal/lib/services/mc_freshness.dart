// #708 - which machine's data on Now is old or missing. ONE rule, read by the chips on Now.
//
// The home names every machine it asked (`servers`: name, ok). A machine that did not answer is
// UNREACHABLE; one that answered, in a read that is itself old (the latest ask failed, or the answer is
// the one saved at the last start), is OLD by that read's age. A machine read fresh has no chip: Now stays
// quiet when all is well. Pure; the feed supplies the clock-stamped inputs.

import '../api/mc_models.dart';

enum McFreshness { old, unreachable }

class McMachineFreshness {
  const McMachineFreshness(this.name, this.state, this.heardAt);
  final String name;
  final McFreshness state;

  /// When the data shown for it was read: the home's read for an old machine, the last read that
  /// reached it for an unreachable one (null: this app has not heard from it since it started).
  final DateTime? heardAt;
}

/// The machines of [servers] whose data on Now is not fresh. [stale]: the home on screen is not from the
/// latest ask; [homeAt]: when it was read; [heard]: when each machine last answered, by name.
List<McMachineFreshness> mcFreshness({
  required List<McServerState> servers,
  required Map<String, DateTime> heard,
  required bool stale,
  required DateTime? homeAt,
}) {
  return [
    for (final s in servers)
      if (!s.ok)
        McMachineFreshness(s.name, McFreshness.unreachable, heard[s.name])
      else if (stale)
        McMachineFreshness(s.name, McFreshness.old, homeAt),
  ];
}
