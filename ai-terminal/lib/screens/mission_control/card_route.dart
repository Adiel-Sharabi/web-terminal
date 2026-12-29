// #1028 - the page of a card opened full screen (its answer sheet, its context), tracked so an unfold can
// move its card into Now's pane.
import 'package:flutter/material.dart';

import '../../api/mc_models.dart';

class McCardRoute extends MaterialPageRoute<void> {
  McCardRoute({required this.card, required super.builder, super.fullscreenDialog});

  final McCard card;

  static final List<McCardRoute> _open = <McCardRoute>[];

  /// The card pages on [navigator], oldest first.
  static List<McCardRoute> allOn(NavigatorState navigator) =>
      [for (final r in _open) if (r.navigator == navigator && r.isActive) r];

  @override
  void install() {
    _open.add(this);
    super.install();
  }

  @override
  void dispose() {
    _open.remove(this);
    super.dispose();
  }
}
