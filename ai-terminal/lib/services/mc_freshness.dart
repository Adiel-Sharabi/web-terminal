// #708 - which machine's data on Now is missing. ONE rule, read by the chips on Now.
//
// The home names every machine it asked (`servers`: name, ok). A machine that did not answer is
// UNREACHABLE: its cards and rows may be missing, and the chip says when it was last heard. A machine
// read fresh has no chip: Now stays quiet when all is well.
//
// #793 - there is no per-machine "old" chip. When the home's own read is old (the authority did not
// answer, or the answer is the one saved at the last start), every machine in it is old by the SAME
// age, and the stale banner above already says so with that age: six identical "<machine> under 1 min
// old" chips beside it said nothing about any one machine, and read as if all of them were cut off.
// Pure; the feed supplies the clock-stamped inputs.

import '../api/mc_models.dart';

/// A machine the home says did not answer.
class McMachineFreshness {
  const McMachineFreshness(this.name, this.heardAt);
  final String name;

  /// When a read last reached it (null: this app has not heard from it since it started).
  final DateTime? heardAt;
}

/// The machines of [servers] that did not answer; [heard]: when each machine last answered, by name.
List<McMachineFreshness> mcFreshness({
  required List<McServerState> servers,
  required Map<String, DateTime> heard,
}) {
  return [
    for (final s in servers)
      if (!s.ok) McMachineFreshness(s.name, heard[s.name]),
  ];
}
