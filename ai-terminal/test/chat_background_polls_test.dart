// #1009 - an open chat reads its transcript every 4 s while the session works, and an open agent
// card reads its own. Both stay mounted when the app is left, so each read asks whether the app is
// on screen.
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:ai_terminal/widgets/conversation_view.dart';

void main() {
  testWidgets('the chat and an open agent card stop reading in the background', (tester) async {
    addTearDown(() => tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed));
    var chatReads = 0;
    var agentReads = 0;
    const page = TranscriptPage(
      messages: [
        TranscriptTurn(role: 'assistant', text: 'Delegating.', ts: null, toolUses: [
          ToolUse(
            name: 'Task',
            inputPreview: '',
            id: 't1',
            input: {'description': 'look around', 'subagent_type': 'Explore'},
            subagent: SubagentTrace(agentType: 'Explore', description: 'look around', running: true),
          ),
        ]),
      ],
      cursor: null,
      hasMore: false,
    );
    await tester.pumpWidget(MaterialApp(
      theme: AppTheme.dark,
      home: Scaffold(
        body: ConversationView(
          session: const Session(
            id: 's',
            name: 'proj',
            cwd: '/x',
            status: 'working',
            claudeSessionId: 'c',
            lastActivity: 1000,
            notifyLevel: 'important',
            server: ServerConfig(name: 'Home', baseUrl: 'http://x', bearerToken: 't'),
            autoCommand: '',
          ),
          fetchPage: (id, {before, limit}) async {
            chatReads++;
            return page;
          },
          fetchSubagent: (toolUseId, {before, limit}) async {
            agentReads++;
            return const SubagentPage(
                agentType: 'Explore', description: 'look around', running: true, messages: [], cursor: null, hasMore: false);
          },
        ),
      ),
    ));
    Future<void> pass(int seconds) async {
      for (var i = 0; i < seconds; i++) {
        await tester.pump(const Duration(seconds: 1));
      }
    }

    await pass(2);
    await tester.tap(find.text('look around').first); // opens the agent's page
    await pass(2);
    final chatOn = chatReads, agentOn = agentReads;
    await pass(9);
    expect(chatReads, greaterThan(chatOn), reason: 'on screen the chat is read');
    expect(agentReads, greaterThan(agentOn), reason: 'on screen the agent is read');

    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
    await pass(1);
    final chatOff = chatReads, agentOff = agentReads;
    await pass(20);
    expect(chatReads, chatOff, reason: 'in the background the chat is not read');
    expect(agentReads, agentOff, reason: 'in the background the agent is not read');

    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await pass(5);
    expect(chatReads, greaterThan(chatOff), reason: 'back on screen');
    expect(agentReads, greaterThan(agentOff), reason: 'back on screen');
    await tester.pumpWidget(const SizedBox());
  });
}
