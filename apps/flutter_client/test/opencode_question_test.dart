import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:nexuslink/src/agents/agent_question_card.dart';
import 'package:nexuslink/src/agents/opencode_stats_sheet.dart';
import 'package:nexuslink/src/chats/chat_models.dart';
import 'package:nexuslink/src/chats/chat_repository.dart';
import 'package:nexuslink/src/rpc/rpc_client.dart';
import 'package:nexuslink/src/screens/agent_screen.dart';
import 'package:nexuslink/src/state/connection.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'agent_running_state_test.dart' show settle, teardown;
import 'chat_permissions_test.dart'
    show PermissionsHost, PermissionsRepository, openChat;

Map<String, dynamic> question({bool two = true}) => {
  'seq': 2,
  'ts': 1,
  'kind': 'permission-request',
  'refId': 'frm_1',
  'toolName': 'question',
  'text': 'Which folder?',
  'toolInput': jsonEncode({
    'questions': [
      {
        'key': 'q0',
        'question': 'Which folder?',
        'custom': true,
        'options': [
          {
            'value': 'here',
            'label': 'Here (Recommended)',
            'description': 'This folder',
          },
          {'value': 'home', 'label': 'Home'},
        ],
      },
      if (two)
        {
          'key': 'q1',
          'question': 'Which extras?',
          'multiple': true,
          'custom': false,
          'options': [
            {'value': 'Sound', 'label': 'Sound'},
            {'value': 'Undo', 'label': 'Undo'},
          ],
        },
    ],
  }),
};

class QuestionHost extends PermissionsHost {
  QuestionHost({this.two = true}) {
    agent = 'opencode';
    busy = true;
    taskState = 'waiting';
    history = [
      {'seq': 1, 'ts': 1, 'kind': 'user', 'text': 'make a game'},
      question(two: two),
    ];
  }
  final bool two;
  bool open = true;
  String? refuse;
  final answers = <Map<String, dynamic>>[];
  Map<String, dynamic>? stats;

  @override
  bool supports(String feature) =>
      feature == 'agent.opencodeStats' ||
      feature == 'agent.pendingApprovals' ||
      super.supports(feature);

  @override
  Future<dynamic> request(
    String method, [
    Map<String, dynamic> params = const {},
    Duration timeout = const Duration(seconds: 10),
  ]) async {
    if (method == 'agent.pendingApprovals') {
      return [if (open) question(two: two)];
    }
    if (method == 'agent.answerQuestion' || method == 'agent.permission') {
      answers.add({'method': method, ...params});
      if (refuse != null) return {'ok': false, 'reason': refuse};
      open = false;
      return {'ok': true};
    }
    if (method == 'agent.opencodeStats') return stats;
    return super.request(method, params, timeout);
  }
}

class QuestionRepository extends PermissionsRepository {
  QuestionRepository(this.questions) : super(questions);
  final QuestionHost questions;
  @override
  Map<String, dynamic> get summary => {
    ...super.summary,
    'managed': true,
    'agentSessionId': 'task-1',
    'execution': 'needsReply',
    'capabilities': {'continue': false, 'safety': 'busy'},
  };
  @override
  Future<Map<String, dynamic>> history(
    ChatSummary chat, {
    String? olderCursor,
  }) async => {
    'chat': summary,
    'events': [
      for (final e in questions.history) {...e, 'id': 'e${e['seq']}'},
    ],
    'revision': 'one',
    'completeness': 'complete',
  };
}

Finder get sendButton => find.widgetWithText(FilledButton, 'Send answer');

Future<void> tapOn(WidgetTester tester, Finder finder) async {
  await tester.ensureVisible(finder);
  await tester.pump();
  await tester.tap(finder);
  await settle(tester);
}

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));

  testWidgets('a question shows its answers and sends what was picked', (
    tester,
  ) async {
    final pc = QuestionHost();
    await openChat(tester, pc);
    expect(find.text('Waiting for your answer'), findsOneWidget);
    expect(find.byKey(const ValueKey('chat-waiting-answer')), findsOneWidget);
    expect(find.text('Working…'), findsNothing);
    expect(find.text('Allow'), findsNothing);
    expect(tester.widget<FilledButton>(sendButton).onPressed, isNull);
    await tapOn(tester, find.text('Here (Recommended)'));
    await tapOn(tester, find.text('Home'));
    await tapOn(tester, find.text('Sound'));
    await tapOn(tester, find.text('Undo'));
    await tapOn(tester, sendButton);
    expect(pc.answers.single['method'], 'agent.answerQuestion');
    expect(pc.answers.single['requestId'], 'frm_1');
    expect(pc.answers.single['answers'], {
      'q0': 'home',
      'q1': ['Sound', 'Undo'],
    });
    expect(sendButton, findsNothing);
    expect(find.text('Question closed'), findsOneWidget);
    expect(find.text('Working…'), findsOneWidget);
    await teardown(tester);
  });

  testWidgets('a typed answer replaces the picked one; a refusal is shown', (
    tester,
  ) async {
    final pc = QuestionHost(two: false)..refuse = 'Too long.';
    await openChat(tester, pc);
    await tapOn(tester, find.text('Home'));
    final own = find.descendant(
      of: find.byType(AgentQuestionCard),
      matching: find.byType(TextField),
    );
    await tester.ensureVisible(own);
    await tester.enterText(own, 'games/chess');
    await tester.pump();
    await tapOn(tester, sendButton);
    expect(pc.answers.single['answers'], {'q0': 'games/chess'});
    expect(find.text('Too long.'), findsOneWidget);
    expect(sendButton, findsOneWidget);
    await teardown(tester);
  });

  testWidgets('Skip lets the agent decide', (tester) async {
    final pc = QuestionHost();
    await openChat(tester, pc);
    await tapOn(tester, find.widgetWithText(OutlinedButton, 'Skip'));
    expect(pc.answers.single, containsPair('method', 'agent.permission'));
    expect(pc.answers.single, containsPair('allow', false));
    await teardown(tester);
  });

  testWidgets('a question answered elsewhere closes by itself', (tester) async {
    final pc = QuestionHost();
    await openChat(tester, pc);
    pc.emit('agent-event', {
      'agentSessionId': 'task-1',
      'event': {
        'seq': 3,
        'ts': 2,
        'kind': 'status',
        'refId': 'frm_1',
        'approvalOutcome': 'allowed',
        'text': 'Answered on the PC.',
      },
    });
    await settle(tester);
    expect(sendButton, findsNothing);
    await teardown(tester);
  });

  testWidgets('a chat opened from the library can answer too, on a small '
      'phone with large text', (tester) async {
    tester.view.physicalSize = const Size(320, 640);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    final pc = QuestionHost();
    final repository = QuestionRepository(pc);
    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          activeClientProvider.overrideWithValue(pc),
          connectionStatusProvider.overrideWithValue(RpcStatus.connected),
          chatRepositoryProvider.overrideWithValue(repository),
          chatCacheProvider.overrideWithValue(repository.cache),
        ],
        child: MaterialApp(
          builder: (context, child) => MediaQuery(
            data: MediaQuery.of(
              context,
            ).copyWith(textScaler: const TextScaler.linear(1.6)),
            child: child!,
          ),
          home: AgentScreen(libraryChat: ChatSummary(repository.summary)),
        ),
      ),
    );
    await settle(tester);
    expect(find.text('Waiting for your answer'), findsOneWidget);
    await tapOn(tester, find.text('Home'));
    await tapOn(tester, find.text('Undo'));
    await tapOn(tester, sendButton);
    expect(pc.answers.single['answers'], {
      'q0': 'home',
      'q1': ['Undo'],
    });
    await teardown(tester);
  });

  testWidgets('the running step replaces Working… and leaves when it ends', (
    tester,
  ) async {
    final pc = QuestionHost()
      ..history = []
      ..open = false
      ..taskState = 'running';
    await openChat(tester, pc);
    expect(find.text('Working…'), findsOneWidget);
    pc.emit('agent-live', {
      'agentSessionId': 'task-1',
      'live': {
        'phase': 'writing',
        'label': 'Writing game.js',
        'since': 1,
        'tokens': 1240,
        'tokensPerSecond': 68.4,
      },
    });
    await tester.pump();
    expect(find.text('Writing game.js · ~1.2k tokens · ~68/s'), findsOneWidget);
    pc.emit('agent-live', {'agentSessionId': 'task-1', 'live': null});
    await tester.pump();
    expect(find.text('Working…'), findsOneWidget);
    await teardown(tester);
  });

  testWidgets('tapping the chat name shows the numbers and offers rename', (
    tester,
  ) async {
    final pc = QuestionHost()
      ..history = []
      ..open = false
      ..stats = {
        'model': 'llamacpp/qwen4',
        'contextTokens': 59057,
        'contextLimit': 131072,
        'turn': {
          'outputTokens': 44501,
          'generateMs': 635460,
          'steps': 17,
          'tokensPerSecond': 70,
          'startedAt': 1,
          'durationMs': 675492,
          'firstTokenMs': 8531,
        },
        'total': {
          'outputTokens': 44501,
          'generateMs': 635460,
          'steps': 17,
          'tokensPerSecond': 70,
          'inputTokens': 33583,
          'cachedTokens': 538805,
          'toolCalls': 23,
        },
        'cost': 0,
        'createdAt': 1,
      };
    await openChat(tester, pc);
    await tester.tap(find.byIcon(Icons.speed));
    await settle(tester);
    expect(find.byType(OpencodeStatsSheet), findsOneWidget);
    expect(
      tester.widget<Text>(find.byKey(const ValueKey('stats-speed'))).data,
      '70',
    );
    expect(find.text('59k of 131k (45%)'), findsOneWidget);
    expect(find.text('8.5 s'), findsOneWidget);
    expect(find.text('11 min 15 s'), findsOneWidget);
    await tester.tap(find.byTooltip('Rename chat'));
    await settle(tester);
    expect(find.widgetWithText(FilledButton, 'Save'), findsOneWidget);
    await teardown(tester);
  });

  testWidgets('other agents keep rename behind the chat name', (tester) async {
    final pc = QuestionHost()
      ..history = []
      ..open = false
      ..agent = 'codex';
    await openChat(tester, pc);
    expect(find.byIcon(Icons.speed), findsNothing);
    await teardown(tester);
  });
}
