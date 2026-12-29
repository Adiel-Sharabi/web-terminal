// #1027 - two option previews side by side on a wide card: Choose only selects and
// Send commits, which two are picked with three or four options, what stays a list
// (narrow, multi-select, one preview), notes, several questions, Hebrew with large
// text, and a fold in the middle of choosing.
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:ai_terminal/util/window_layout.dart';
import 'package:ai_terminal/widgets/question_answer_panel.dart';
import 'package:ai_terminal/widgets/question_overlay.dart';
import 'package:ai_terminal/widgets/split_list_scope.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

const _open = Size(752, 835);
const _closed = Size(360, 840);

PendingQuestionItem _item(List<String> labels,
        {Set<int>? without, bool multi = false, bool preview = true, String header = 'H', String question = 'Which one?'}) =>
    PendingQuestionItem(
      header: header,
      question: question,
      multiSelect: multi,
      hasPreview: preview,
      options: [
        for (var i = 0; i < labels.length; i++)
          QuestionOption(
              label: labels[i],
              description: 'About ${labels[i]}',
              preview: preview && !(without?.contains(i) ?? false) ? 'body of ${labels[i]}\n  indented' : ''),
      ],
    );

PendingQuestion _pq(List<PendingQuestionItem> items) => PendingQuestion(toolUseId: 't1', questions: items);

Finder _column(int i) => find.byKey(ValueKey('compare-column-$i'));
Finder _choose(int i) => find.byKey(ValueKey('compare-choose-$i'));
Finder _chip(int i) => find.byKey(ValueKey('compare-pick-$i'));
final _view = find.byKey(const ValueKey('option-compare'));

List<int> _shown(int n) => [for (var i = 0; i < n; i++) if (_column(i).evaluate().isNotEmpty) i];

Future<void> _mount(WidgetTester tester, PendingQuestion q,
    {Size size = _open, void Function(List<AnswerFrame>)? onSend,
    double textScale = 1,
    bool autofocus = false,
    Widget Function(Widget)? wrap}) async {
  tester.view.devicePixelRatio = 1.0;
  tester.view.physicalSize = size;
  addTearDown(tester.view.reset);
  final panel = QuestionAnswerPanel(question: q, onSend: onSend ?? (_) {}, onDismiss: () {}, autofocus: autofocus);
  await tester.pumpWidget(MaterialApp(
    theme: AppTheme.dark,
    builder: (context, child) => MediaQuery(
        data: MediaQuery.of(context).copyWith(textScaler: TextScaler.linear(textScale)), child: child!),
    home: Scaffold(body: Center(child: wrap == null ? panel : wrap(panel))),
  ));
  await tester.pumpAndSettle();
}

Future<void> _tap(WidgetTester tester, Finder f) async {
  await tester.ensureVisible(f);
  await tester.pumpAndSettle();
  await tester.tap(f);
  await tester.pumpAndSettle();
}

void main() {
  test('the size rule: a card of medium width in a window that is high enough', () {
    expect(comparesPreviews(window: _open, width: _open.width), isTrue);
    expect(comparesPreviews(window: _closed, width: _closed.width), isFalse);
    expect(comparesPreviews(window: _open, width: kCompareMinWidth - 1), isFalse, reason: 'the pane beside a list');
    expect(comparesPreviews(window: const Size(900, 400), width: 900), isFalse, reason: 'a phone on its side');
  });

  testWidgets('two options stand side by side; Choose only selects, Send commits', (tester) async {
    final q = _pq([_item(['Red', 'Green'])]);
    final sent = <List<AnswerFrame>>[];
    await _mount(tester, q, onSend: sent.add);
    expect(_view, findsOneWidget);
    expect(_shown(2), [0, 1]);
    expect(_chip(0), findsNothing, reason: 'two options leave nothing to pick between');
    expect(find.textContaining('body of Red'), findsOneWidget);
    expect(find.textContaining('body of Green'), findsOneWidget);
    expect(tester.getTopLeft(_column(0)).dy, tester.getTopLeft(_column(1)).dy);
    expect(tester.getTopRight(_column(0)).dx, lessThan(tester.getTopLeft(_column(1)).dx));

    await _tap(tester, _choose(1));
    expect(sent, isEmpty, reason: 'Choose never sends');
    expect(find.descendant(of: _choose(1), matching: find.text('Chosen')), findsOneWidget);
    await _tap(tester, _choose(1));
    expect(find.text('Chosen'), findsOneWidget, reason: 'choosing again keeps it');

    await _tap(tester, find.text('Send answer'));
    expect(sent.single.map((f) => f.keys), buildAnswerFrames(q.questions, [{1}]).map((f) => f.keys));
  });

  testWidgets('four options: a third asked for takes the column that showed longest', (tester) async {
    await _mount(tester, _pq([_item(['A', 'B', 'C', 'D'])]));
    expect(_shown(4), [0, 1]);
    final rightB = tester.getTopLeft(_column(1));
    await _tap(tester, _chip(2));
    expect(_shown(4), [1, 2]);
    expect(tester.getTopLeft(_column(1)), rightB, reason: 'the other column stays where it was');
    await _tap(tester, _chip(3));
    expect(_shown(4), [2, 3]);
    await _tap(tester, _chip(3));
    expect(_shown(4), [2, 3], reason: 'one already in view changes nothing');
    await _tap(tester, _choose(3));
    await _tap(tester, _chip(0));
    await _tap(tester, _chip(1));
    await _tap(tester, _chip(2));
    expect(_shown(4), [2, 3], reason: 'what Send would send never leaves the screen');
    expect(find.textContaining('✓ 4. D'), findsOneWidget);
    await _tap(tester, _choose(2));
    await _tap(tester, _chip(0));
    expect(_shown(4), [0, 2], reason: 'the column follows the new pick, not the old one');
  });

  testWidgets('Enter on a focused Choose presses it, it does not send the earlier pick', (tester) async {
    final sent = <List<AnswerFrame>>[];
    await _mount(tester, _pq([_item(['A', 'B'])]), onSend: sent.add, autofocus: true);
    await _tap(tester, _choose(0));
    Focus.of(tester.element(find.descendant(of: _choose(1), matching: find.text('Choose')))).requestFocus();
    await tester.pumpAndSettle();
    await tester.sendKeyEvent(LogicalKeyboardKey.enter, platform: 'windows');
    await tester.pumpAndSettle();
    expect(sent, isEmpty);
    expect(find.descendant(of: _choose(1), matching: find.text('Chosen')), findsOneWidget);
    // Focus stays on the button pressed: a second Enter cannot move the pick.
    await tester.sendKeyEvent(LogicalKeyboardKey.enter, platform: 'windows');
    await tester.pumpAndSettle();
    expect(sent, isEmpty);
    expect(find.descendant(of: _choose(1), matching: find.text('Chosen')), findsOneWidget);
  }, variant: TargetPlatformVariant.only(TargetPlatform.windows));

  testWidgets('a long preview under the did-not-land notice leaves Send on the card', (tester) async {
    final q = _pq([
      PendingQuestionItem(header: 'H', question: 'Which?', multiSelect: false, hasPreview: true, options: [
        QuestionOption(label: 'A', preview: List.generate(40, (i) => 'line $i').join('\n')),
        const QuestionOption(label: 'B', preview: 'short'),
      ])
    ]);
    final drafts = QuestionDrafts()
      ..key = 'sig'
      ..notLanded = true
      ..sentWords = ['why this one', 'and more', 'and more again'];
    tester.view.devicePixelRatio = 1.0;
    tester.view.physicalSize = _open;
    addTearDown(tester.view.reset);
    var dismissed = 0;
    await tester.pumpWidget(MaterialApp(
      theme: AppTheme.dark,
      home: Scaffold(
          body: QuestionAnswerPanel(
              question: q, drafts: drafts, draftKey: 'sig', onSend: (_) {}, onDismiss: () => dismissed++)),
    ));
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);
    await tester.tap(find.text('Answer in terminal'));
    expect(dismissed, 1);
  });

  testWidgets('a digit key brings its option into view and picks it', (tester) async {
    await _mount(tester, _pq([_item(['A', 'B', 'C'])]), autofocus: true);
    await tester.sendKeyEvent(LogicalKeyboardKey.digit3, platform: 'windows');
    await tester.pumpAndSettle();
    expect(_shown(3), contains(2));
    expect(find.descendant(of: _choose(2), matching: find.text('Chosen')), findsOneWidget);
  }, variant: TargetPlatformVariant.only(TargetPlatform.windows));

  testWidgets('options without a preview: the first two with one stand, the others can still be chosen', (tester) async {
    await _mount(tester, _pq([_item(['Keep', 'A', 'B'], without: {0})]));
    expect(_shown(3), [1, 2]);
    await _tap(tester, _chip(0));
    expect(find.descendant(of: _column(0), matching: find.text('No preview')), findsOneWidget);
    await _tap(tester, _choose(0));
    expect(find.text('Send answer'), findsOneWidget);
  });

  testWidgets('one preview, or a multi-select question, stays a list', (tester) async {
    await _mount(tester, _pq([_item(['A', 'B', 'C'], without: {1, 2})]));
    expect(_view, findsNothing);
    await tester.pumpWidget(const SizedBox());
    await _mount(tester, _pq([_item(['A', 'B'], multi: true)]));
    expect(_view, findsNothing);
    expect(find.byIcon(Icons.check_box_outline_blank), findsNWidgets(2));
  });

  testWidgets('several questions: each tab compares or lists for itself, and keeps its pick', (tester) async {
    final q = _pq([
      _item(['A', 'B', 'C'], header: 'First'),
      _item(['S', 'M'], header: 'Second', preview: false),
      _item(['X', 'Y'], header: 'Third'),
    ]);
    final sent = <List<AnswerFrame>>[];
    await _mount(tester, q, onSend: sent.add);
    await _tap(tester, _chip(2));
    await _tap(tester, _choose(2));
    await _tap(tester, find.textContaining('Second'));
    expect(_view, findsNothing);
    await _tap(tester, find.text('M'));
    await _tap(tester, find.textContaining('Third'));
    expect(_shown(2), [0, 1]);
    await _tap(tester, _choose(0));
    await _tap(tester, find.textContaining('First'));
    expect(_shown(3), [1, 2]);
    expect(find.descendant(of: _choose(2), matching: find.text('Chosen')), findsOneWidget);
    await _tap(tester, find.text('Send answer'));
    expect(sent.single.map((f) => f.keys), buildAnswerFrames(q.questions, [{2}, {1}, {0}]).map((f) => f.keys));
  });

  testWidgets('a note goes with the pick, and offering it does not push the columns down', (tester) async {
    final q = _pq([_item(['A', 'B'])]);
    final sent = <List<AnswerFrame>>[];
    await _mount(tester, q, onSend: sent.add);
    expect(find.text('Add a note').hitTestable(), findsNothing);
    final before = tester.getTopLeft(_column(0));
    await _tap(tester, _choose(1));
    expect(tester.getTopLeft(_column(0)), before);
    await _tap(tester, find.text('Add a note'));
    await tester.enterText(find.byType(TextField), 'why this one');
    await tester.pumpAndSettle();
    await _tap(tester, find.text('Send answer'));
    expect(sent.single.map((f) => f.keys),
        buildAnswerFrames(q.questions, [{1}], noteText: ['why this one']).map((f) => f.keys));
  });

  testWidgets('a fold while choosing keeps the pick and the note, and shows the pick in the list', (tester) async {
    final q = _pq([_item(['A', 'B', 'C', 'D'])]);
    final sent = <List<AnswerFrame>>[];
    await _mount(tester, q, size: _closed, onSend: sent.add);
    expect(_view, findsNothing);
    await _tap(tester, find.text('D'));

    tester.view.physicalSize = _open;
    await tester.pumpAndSettle();
    expect(_shown(4), contains(3), reason: 'the pick made folded is one of the two');
    expect(find.descendant(of: _choose(3), matching: find.text('Chosen')), findsOneWidget);
    await _tap(tester, find.text('Add a note'));
    await tester.enterText(find.byType(TextField), 'kept');
    await tester.pumpAndSettle();

    tester.view.physicalSize = _closed;
    await tester.pumpAndSettle();
    expect(_view, findsNothing);
    expect(find.text('kept'), findsOneWidget);
    expect(find.textContaining('body of D').hitTestable(), findsOneWidget, reason: 'scrolled to the pick');
    expect(sent, isEmpty, reason: 'folding never sends');
    await _tap(tester, find.text('Send answer'));
    expect(sent.single.map((f) => f.keys), buildAnswerFrames(q.questions, [{3}], noteText: ['kept']).map((f) => f.keys));
  });

  testWidgets('a soft keyboard over the open card neither flips the layout nor overflows it', (tester) async {
    await _mount(tester, _pq([_item(['A', 'B'])]));
    await _tap(tester, _choose(0));
    await _tap(tester, find.text('Add a note'));
    tester.view.viewInsets = const FakeViewPadding(bottom: 420);
    addTearDown(tester.view.resetViewInsets);
    await tester.pumpAndSettle();
    expect(_view, findsOneWidget);
    expect(find.byType(TextField).hitTestable(), findsOneWidget, reason: 'the note stays typable');
    expect(tester.takeException(), isNull);
  });

  testWidgets('narrow: the list as it was', (tester) async {
    await _mount(tester, _pq([_item(['A', 'B', 'C'])]), size: _closed);
    expect(_view, findsNothing);
    expect(find.textContaining('body of'), findsNothing);
    await _tap(tester, find.text('B'));
    expect(find.textContaining('body of'), findsOneWidget, reason: 'the preview of the picked row only');
    expect(find.byKey(const ValueKey('compare-widen')), findsNothing);
  });

  testWidgets('Hebrew and large text: no overflow, and each label reads from the right', (tester) async {
    const long = 'אפשרות ארוכה מאוד עם הרבה מילים שצריכות לרדת שורה';
    for (final size in [const Size(600, 500), _open]) {
      await _mount(tester, _pq([_item(['$long (Recommended)', 'שנייה', 'שלישית'], question: 'איזו אפשרות?')]),
          size: size, textScale: 2.0);
      expect(_view, findsOneWidget);
      expect(tester.takeException(), isNull, reason: '$size');
      expect(tester.getSize(_view).height, greaterThan(100), reason: '$size: the options keep room');
      final label = tester.widget<Text>(find.descendant(of: _column(0), matching: find.text(long)));
      expect(label.textDirection, TextDirection.rtl);
      await tester.pumpWidget(const SizedBox());
    }
  });

  group('a wide window whose pane is narrow (the list open beside the session)', () {
    final widen = find.byKey(const ValueKey('compare-widen'));

    Widget pane(Widget p, {required bool closed, required VoidCallback toggle}) =>
        SizedBox(width: 404, child: SplitListScope(closed: closed, toggle: toggle, child: p));

    testWidgets('offers to close the list, and only closes it when asked', (tester) async {
      var toggled = 0;
      await _mount(tester, _pq([_item(['A', 'B'])]), wrap: (p) => pane(p, closed: false, toggle: () => toggled++));
      expect(_view, findsNothing);
      expect(toggled, 0);
      await _tap(tester, widen);
      expect(toggled, 1);
    });

    testWidgets('no offer with the list closed, with nothing to compare, or in a narrow window', (tester) async {
      await _mount(tester, _pq([_item(['A', 'B'])]), wrap: (p) => pane(p, closed: true, toggle: () {}));
      expect(widen, findsNothing);
      await tester.pumpWidget(const SizedBox());
      await _mount(tester, _pq([_item(['A', 'B'], preview: false)]), wrap: (p) => pane(p, closed: false, toggle: () {}));
      expect(widen, findsNothing);
      await tester.pumpWidget(const SizedBox());
      await _mount(tester, _pq([_item(['A', 'B'])]),
          size: const Size(500, 840), wrap: (p) => pane(p, closed: false, toggle: () {}));
      expect(widen, findsNothing);
    });
  });
}
