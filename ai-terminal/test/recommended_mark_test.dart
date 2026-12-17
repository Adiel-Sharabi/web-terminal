// Claude's "(Recommended)" mark on an option label: the app reads it, never guesses it.
import 'package:ai_terminal/util/recommended_mark.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  test('only a label that ENDS with the mark carries it', () {
    expect(isRecommendedLabel('Ship it (Recommended)'), isTrue);
    expect(isRecommendedLabel('Ship it (recommended) '), isTrue);
    expect(isRecommendedLabel('Recommended path'), isFalse);
    expect(isRecommendedLabel('Wait (Recommended later)'), isFalse);
  });

  test('withoutRecommendedMark strips only the mark', () {
    expect(withoutRecommendedMark('Ship it (Recommended)'), 'Ship it');
    expect(withoutRecommendedMark('Ship it'), 'Ship it');
  });
}
