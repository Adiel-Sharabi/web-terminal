// Claude marks the option it recommends in its label; the question card says it another way.

/// Claude's own mark for the option it recommends: the label ENDS with "(Recommended)"
/// (its AskUserQuestion instructions put it there). Nothing else counts: the app never
/// guesses a recommendation.
final RegExp _recommendedMark = RegExp(r'\s*\(\s*recommended\s*\)\s*$', caseSensitive: false);

/// Whether [label] carries Claude's "(Recommended)" mark.
bool isRecommendedLabel(String label) => _recommendedMark.hasMatch(label);

/// [label] without the mark, for a button that says it another way.
String withoutRecommendedMark(String label) => label.replaceFirst(_recommendedMark, '').trim();
