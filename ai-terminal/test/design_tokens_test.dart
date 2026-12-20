// #723: DESIGN.md's front-matter tokens (colours, type scale, radii, spacing) must equal the theme.
// DESIGN.md is the design SSOT; app_theme.dart implements it. A drift on either side fails here.
import 'dart:io';

import 'package:ai_terminal/theme/app_theme.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

/// The front matter as `section -> token -> field -> value` (two-level tokens use field '').
/// Only the shapes DESIGN.md uses: `key:` / `key: "value"` / `key: 700`, indented by two spaces.
Map<String, Map<String, Map<String, String>>> parseFrontMatter(String md) {
  final lines = md.replaceAll('\r\n', '\n').split('\n');
  if (lines.first.trim() != '---') throw StateError('DESIGN.md must open with front matter');
  final out = <String, Map<String, Map<String, String>>>{};
  String? section, token;
  for (final raw in lines.skip(1)) {
    if (raw.trim() == '---') return out;
    if (raw.trim().isEmpty) continue;
    final indent = raw.length - raw.trimLeft().length;
    final m = RegExp(r'^([\w-]+):\s*(?:"([^"]*)"|(\S.*))?$').firstMatch(raw.trim());
    if (m == null) continue;
    final key = m.group(1)!;
    final value = m.group(2) ?? m.group(3);
    if (indent == 0) {
      section = key;
      out[key] = {};
    } else if (indent == 2) {
      token = key;
      out[section]![key] = {};
      if (value != null) out[section]![key]![''] = value;
    } else if (indent == 4 && value != null) {
      out[section]![token]![key] = value;
    }
  }
  throw StateError('DESIGN.md front matter is not closed by a second ---');
}

String hex(Color c) =>
    '#${(c.toARGB32() & 0xFFFFFF).toRadixString(16).padLeft(6, '0').toUpperCase()}';

double sp(String v) => double.parse(v.replaceAll(RegExp(r'[a-z]+$'), ''));

void main() {
  late final Map<String, Map<String, Map<String, String>>> fm;
  setUpAll(() => fm = parseFrontMatter(File('DESIGN.md').readAsStringSync()));

  // Every DESIGN.md colour token and the theme constant that must carry it. A token missing
  // from this map fails the completeness test, so a new colour cannot skip the check.
  const colours = <String, Color>{
    'background': AppColors.background,
    'surface': AppColors.surface,
    'surface-container': AppColors.surfaceContainer,
    'surface-container-high': AppColors.surfaceContainerHigh,
    'outline': AppColors.outline,
    'outline-variant': AppColors.outlineVariant,
    'on-surface': AppColors.onSurface,
    'on-surface-variant': AppColors.onSurfaceVariant,
    'on-surface-disabled': AppColors.onSurfaceDisabled,
    'primary': AppColors.primary,
    'on-primary': AppColors.onPrimary,
    'primary-container': AppColors.primaryContainer,
    'favorite': AppColors.favorite,
    'caution': AppColors.caution,
    'caution-container': AppColors.cautionContainer,
    'error': AppColors.error,
    'error-container': AppColors.errorContainer,
    'signal-blue': AppColors.signalBlue,
    'signal-green': AppColors.signalGreen,
  };

  test('front matter parses with the sections the test reads', () {
    for (final s in ['colors', 'typography', 'rounded', 'spacing']) {
      expect(fm[s], isNotNull, reason: 'DESIGN.md front matter lost `$s:`');
      expect(fm[s], isNotEmpty);
    }
  });

  test('colour tokens: DESIGN.md and the test map list the same names', () {
    expect(fm['colors']!.keys.toSet(), colours.keys.toSet(),
        reason: 'a colour token exists on one side only: add it to both (and to `colours` here)');
  });

  test('colour tokens: every DESIGN.md value equals AppColors', () {
    for (final e in colours.entries) {
      expect(hex(e.value), fm['colors']![e.key]!['']!.toUpperCase(),
          reason: 'colour `${e.key}`: AppColors differs from DESIGN.md');
    }
  });

  test('ColorScheme slots carry the DESIGN.md colours', () {
    final cs = AppTheme.dark.colorScheme;
    final slots = <String, Color>{
      'surface': cs.surface,
      'surface-container': cs.surfaceContainer,
      'surface-container-high': cs.surfaceContainerHigh,
      'outline': cs.outline,
      'outline-variant': cs.outlineVariant,
      'on-surface': cs.onSurface,
      'on-surface-variant': cs.onSurfaceVariant,
      'primary': cs.primary,
      'on-primary': cs.onPrimary,
      'primary-container': cs.primaryContainer,
      'error': cs.error,
      'error-container': cs.errorContainer,
    };
    for (final e in slots.entries) {
      expect(hex(e.value), fm['colors']![e.key]!['']!.toUpperCase(),
          reason: 'ColorScheme slot for `${e.key}` differs from DESIGN.md');
    }
    expect(hex(AppTheme.dark.scaffoldBackgroundColor), fm['colors']!['background']!['']!.toUpperCase(),
        reason: 'scaffold background differs from DESIGN.md `background`');
  });

  testWidgets('type scale: size, weight, line height and letter spacing equal the theme', (tester) async {
    // Resolved through Theme.of: line height and letter spacing are Flutter's M3 defaults, merged at lookup.
    late TextTheme t;
    await tester.pumpWidget(MaterialApp(
      theme: AppTheme.dark,
      home: Builder(builder: (c) {
        t = Theme.of(c).textTheme;
        return const SizedBox();
      }),
    ));
    // DESIGN.md name -> Flutter TextTheme slot (the M3 names; `headline` is headlineSmall).
    final styles = <String, TextStyle?>{
      'headline': t.headlineSmall,
      'title-large': t.titleLarge,
      'title-medium': t.titleMedium,
      'title-small': t.titleSmall,
      'body-large': t.bodyLarge,
      'body-medium': t.bodyMedium,
      'body-small': t.bodySmall,
      'label-large': t.labelLarge,
      'label-medium': t.labelMedium,
      'label-small': t.labelSmall,
    };
    expect(fm['typography']!.keys.toSet(), styles.keys.toSet(),
        reason: 'a type token exists on one side only (add it to `styles` here)');
    for (final e in styles.entries) {
      final d = fm['typography']![e.key]!;
      final s = e.value!;
      expect(s.fontSize, sp(d['fontSize']!), reason: '${e.key}: fontSize');
      expect(int.parse(d['fontWeight']!) % 100, 0, reason: '${e.key}: weight must be a multiple of 100');
      expect(s.fontWeight, FontWeight.values[int.parse(d['fontWeight']!) ~/ 100 - 1],
          reason: '${e.key}: fontWeight');
      expect(s.height! * s.fontSize!, closeTo(sp(d['lineHeight']!), 0.25) /* M3 stores height as a 2-decimal ratio */,
          reason: '${e.key}: lineHeight');
      expect(s.letterSpacing ?? 0, closeTo(d.containsKey('letterSpacing') ? sp(d['letterSpacing']!) : 0, 0.001),
          reason: '${e.key}: letterSpacing');
    }
  });

  test('the headline and Title Small weights do not leak into dialog titles or tab labels (#723)', () {
    final th = AppTheme.dark;
    expect(th.dialogTheme.titleTextStyle!.fontWeight, FontWeight.w400);
    expect(th.tabBarTheme.labelStyle!.fontWeight, FontWeight.w500);
    expect(th.tabBarTheme.unselectedLabelStyle!.fontWeight, FontWeight.w500);
  });

  test('radii and spacing tokens equal AppShape / AppSpacing', () {
    // mc-list and mc-card-gap are layout constants with no theme constant; every other name is checked below.
    const unthemed = {'mc-list', 'mc-card-gap'};
    expect(fm['rounded']!.keys.toSet(), {'small', 'medium', 'large'}, reason: 'a rounded token was added: map it below');
    expect(fm['spacing']!.keys.toSet().difference(unthemed),
        {'grid', 'screen', 'card', 'list-row-vertical', 'list-row-horizontal'},
        reason: 'a spacing token was added: map it below or list it in unthemed');
    final r = fm['rounded']!;
    expect(AppShape.small, sp(r['small']![''] ?? ''), reason: 'rounded.small');
    expect(AppShape.medium, sp(r['medium']![''] ?? ''), reason: 'rounded.medium');
    expect(AppShape.large, sp(r['large']![''] ?? ''), reason: 'rounded.large');
    final s = fm['spacing']!;
    expect(AppSpacing.grid, sp(s['grid']![''] ?? ''), reason: 'spacing.grid');
    expect(AppSpacing.screenPadding, sp(s['screen']![''] ?? ''), reason: 'spacing.screen');
    expect(AppSpacing.cardPadding, sp(s['card']![''] ?? ''), reason: 'spacing.card');
    expect(AppSpacing.listRowVertical, sp(s['list-row-vertical']![''] ?? ''), reason: 'spacing.list-row-vertical');
    expect(AppSpacing.listRowHorizontal, sp(s['list-row-horizontal']![''] ?? ''), reason: 'spacing.list-row-horizontal');
  });
}
