// #705 - one status vocabulary. The same state has the same colour and the same words on every
// Mission Control screen (ai-terminal/DESIGN.md "Status vocabulary"), and a screen that maps a state to
// a colour on its own fails this file.
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:ai_terminal/screens/mission_control/board_view.dart';
import 'package:ai_terminal/screens/mission_control/home_view.dart';
import 'package:ai_terminal/screens/mission_control/effort_screen.dart';
import 'package:ai_terminal/screens/mission_control/sessions_parts.dart';
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:ai_terminal/theme/status_vocabulary.dart';

void main() {
  group('the vocabulary', () {
    test('five statuses, the colours and exact labels of DESIGN.md', () {
      expect({for (final s in WorkStatus.values) s.name: (s.color, s.label)}, {
        'you': (const Color(0xFFFFB020), 'Needs you'),
        'stuck': (const Color(0xFFFF2D4B), 'Stuck'),
        'working': (const Color(0xFF6B9CF0), 'Working'),
        'waiting': (const Color(0xFF8899AA), 'Waiting'),
        'done': (const Color(0xFF44AA44), 'Done'),
      });
    });

    test('no status is the brand accent, and no two share a colour', () {
      final colors = WorkStatus.values.map((s) => s.color).toSet();
      expect(colors.length, WorkStatus.values.length);
      expect(colors.contains(AppColors.primary), isFalse, reason: 'teal means "you can act", never "healthy"');
    });
  });

  group('every Mission Control screen maps its source state to the same status', () {
    // One row per status: [Now pill, mission/Sessions state, Board badge kind].
    final byStatus = <WorkStatus, List<String>>{
      WorkStatus.you: ['you', 'needs-you', 'you'],
      WorkStatus.stuck: ['stuck', 'stuck', 'suspect'],
      WorkStatus.working: ['in-review', 'moving', ''],
      WorkStatus.waiting: ['waiting', 'waiting', 'legit'],
    };
    byStatus.forEach((status, src) {
      test('${status.name} is ${status.color} on Now, Missions, Sessions and the Board', () {
        expect(mcNowPillColor(src[0]), status.color);
        expect(mcEffortColor(src[1]), status.color);
        expect(mcRowDot(src[1]), status.color);
        if (src[2].isNotEmpty) expect(mcBadgeColor(src[2]), status.color);
      });
    });

    test('the words follow the colour', () {
      expect(mcNowPillLabel('you'), WorkStatus.you.label);
      expect(mcEffortStateLabel('needs-you'), WorkStatus.you.label);
      expect(mcEffortStateLabel('moving'), WorkStatus.working.label);
      expect(mcEffortStateLabel('stuck'), WorkStatus.stuck.label);
    });

    test('unknown states fall to the quiet status, never a colour of their own', () {
      expect(mcEffortColor('from-the-future'), WorkStatus.waiting.color);
      expect(mcRowDot(null), WorkStatus.waiting.color);
      expect(mcBadgeColor('unknown'), WorkStatus.waiting.color);
      expect(workStatusOfKid(asksYou: false, status: 'idle'), WorkStatus.waiting);
      expect(mcEffortStateLabel('waiting'), WorkStatus.waiting.label);
      expect(workStatusOfKid(asksYou: true, status: 'working'), WorkStatus.you);
      expect(workStatusOfKid(asksYou: false, status: 'working'), WorkStatus.working);
    });
  });

  group('the gate: a screen never picks a status colour itself', () {
    final dir = Directory('lib/screens/mission_control');
    final files = dir.listSync().whereType<File>().where((f) => f.path.endsWith('.dart')).toList();

    test('there are Mission Control files to scan', () => expect(files.length, greaterThan(10)));

    test('no string-case arm maps a state to a colour', () {
      // `'needs-you' => AppColors.error`, `'moving' || 'stuck' => Colors.x` and the like.
      final arm = RegExp(r"'[^']+'\s*(\|\|\s*'[^']+'\s*)*=>\s*(const\s+)?(AppColors|Colors|StatusColor)\.");
      final bad = <String>[];
      for (final f in files) {
        final lines = f.readAsLinesSync();
        for (var i = 0; i < lines.length; i++) {
          if (arm.hasMatch(lines[i])) bad.add('${f.path}:${i + 1}: ${lines[i].trim()}');
        }
      }
      expect(bad, isEmpty, reason: 'map the state in lib/theme/status_vocabulary.dart instead');
    });

    test('no ternary on a verdict, badge or kid state picks a colour', () {
      // The form #705 removed: `v.isSuspect ? AppColors.caution : AppColors.onSurfaceVariant`.
      final tern = RegExp(r'\.(isSuspect|isLegit|isYou|isNeedsYou|asksYou)\b[^;\n]*\?\s*(const\s+)?(AppColors|Colors)\.');
      final bad = <String>[];
      for (final f in files) {
        final lines = f.readAsLinesSync();
        for (var i = 0; i < lines.length; i++) {
          if (tern.hasMatch(lines[i])) bad.add('${f.path}:${i + 1}: ${lines[i].trim()}');
        }
      }
      expect(bad, isEmpty, reason: 'use a WorkStatus colour (workStatusOfBadge / workStatusOfMissionState / workStatusOfKid)');
    });

    test('Fault Red and the status blue and green are the vocabulary\'s alone', () {
      final bad = <String>[];
      final token = RegExp(r'AppColors\.(error|signalBlue|signalGreen)\b|StatusColor\.(waiting|apiError|working)\b');
      for (final f in files) {
        final lines = f.readAsLinesSync();
        for (var i = 0; i < lines.length; i++) {
          if (token.hasMatch(lines[i])) bad.add('${f.path}:${i + 1}: ${lines[i].trim()}');
        }
      }
      expect(bad, isEmpty, reason: 'take it from a WorkStatus');
    });

    test('the retired words are gone', () {
      for (final f in files) {
        final s = f.readAsStringSync();
        expect(s.contains("'Waits on you'"), isFalse, reason: f.path);
        expect(s.contains("'Moving'"), isFalse, reason: f.path);
        expect(s.contains('"Moving"'), isFalse, reason: f.path);
      }
    });
  });
}
