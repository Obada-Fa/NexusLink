import 'dart:async';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:nexuslink/src/chats/chat_cache.dart';
import 'package:nexuslink/src/chats/chat_models.dart';
import 'package:nexuslink/src/chats/chat_repository.dart';
import 'package:nexuslink/src/chats/chat_library_screen.dart';
import 'package:nexuslink/src/state/connection.dart';
import 'package:nexuslink/src/rpc/rpc_client.dart';

class MemoryCache extends ChatCache {
  @override
  Future<List<Map<String, dynamic>>> summaries(String host) async => [];
  @override
  Future<int?> lastSync(String host) async => null;
}

class FakeRepository extends ChatRepository {
  FakeRepository() : super(null, 'test-pc', MemoryCache());
  final queries = <Map<String, dynamic>>[];
  @override
  bool get online => true;
  @override
  bool get supported => true;
  @override
  Future<String?> host() async => 'pc';
  @override
  Future<Map<String, dynamic>> list(
    Map<String, dynamic> query, {
    bool folders = false,
  }) async {
    queries.add(Map.of(query));
    return {
      'items': folders
          ? [
              {
                'id': 'folder',
                'name': 'NexusLink',
                'path': r'D:\projects\mobile\NexusLink',
                'count': 2,
                'latestTitle': 'Fix login',
              },
            ]
          : [
              if (!(query['query'] as String? ?? '').contains('missing'))
                {
                  'id': 'chat',
                  'hostId': 'pc',
                  'source': 'codex',
                  'sourceName': 'Codex',
                  'title': 'Fix login',
                  'preview': 'Ready for review',
                  'folderId': 'folder',
                  'folderName': 'NexusLink',
                  'folderPath': r'D:\projects\mobile\NexusLink',
                  'activityAt': DateTime.now().millisecondsSinceEpoch,
                  'capabilities': {'continue': false},
                  'execution': 'unknown',
                },
            ],
      'nextCursor': null,
      'sources': [],
    };
  }
}

class DelayedRepository extends FakeRepository {
  final oldSearch = Completer<Map<String, dynamic>>();
  @override
  Future<Map<String, dynamic>> list(
    Map<String, dynamic> query, {
    bool folders = false,
  }) {
    if (query['query'] == 'old') return oldSearch.future;
    return super.list(query, folders: folders);
  }
}

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));
  testWidgets('a delayed older search cannot replace the current results', (
    tester,
  ) async {
    final repository = DelayedRepository();
    await tester.pumpWidget(
      ProviderScope(
        overrides: [chatRepositoryProvider.overrideWithValue(repository)],
        child: const MaterialApp(home: ChatLibraryScreen()),
      ),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.byTooltip('Search chats'));
    await tester.pumpAndSettle();
    await tester.enterText(find.byType(TextField), 'old');
    await tester.pump(const Duration(milliseconds: 260));
    await tester.enterText(find.byType(TextField), 'missing');
    await tester.pump(const Duration(milliseconds: 260));
    await tester.pumpAndSettle();
    expect(find.text('No matching chats'), findsOneWidget);
    repository.oldSearch.complete({
      'items': [
        {
          'id': 'stale',
          'title': 'Expired search',
          'source': 'codex',
          'sourceName': 'Codex',
          'hostId': 'pc',
        },
      ],
      'sources': [],
      'nextCursor': null,
    });
    await tester.pumpAndSettle();
    expect(find.text('Expired search'), findsNothing);
    expect(find.text('No matching chats'), findsOneWidget);
  });
  test(
    'date groups use local calendar boundaries including daylight saving',
    () {
      final now = DateTime(2026, 10, 4, 1);
      expect(chatDateGroup(DateTime(2026, 10, 4), now: now), 'Today');
      expect(chatDateGroup(DateTime(2026, 10, 3, 23), now: now), 'Yesterday');
      expect(chatDateGroup(DateTime(2026, 9, 29), now: now), 'Last 7 days');
      expect(chatDateGroup(null, now: now), 'Older');
    },
  );
  testWidgets(
    'Monitor opens first and folder navigation preserves recorded Windows paths',
    (tester) async {
      final repository = FakeRepository();
      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            chatRepositoryProvider.overrideWithValue(repository),
            connectionStatusProvider.overrideWithValue(RpcStatus.connected),
          ],
          child: const MaterialApp(home: ChatLibraryScreen()),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('Fix login'), findsOneWidget);
      expect(find.text('Mission Control'), findsOneWidget);
      expect(repository.queries.last['sort'], 'monitor');
      expect(
        find.textContaining('NexusLink · Ready for review'),
        findsOneWidget,
      );
      await tester.tap(find.text('Projects'));
      await tester.pumpAndSettle();
      expect(find.text('NexusLink'), findsWidgets);
      expect(find.text('Fix login'), findsOneWidget);
      await tester.tap(find.text('NexusLink').first);
      await tester.pumpAndSettle();
      expect(repository.queries.last['folderId'], 'folder');
      expect(
        find.textContaining(r'D:\projects\mobile\NexusLink'),
        findsOneWidget,
      );
      expect(find.text('Fix login'), findsOneWidget);
      await tester.pageBack();
      await tester.pumpAndSettle();
      expect(find.text('Projects'), findsOneWidget);
    },
  );
  testWidgets('search debounces and distinguishes no search results', (
    tester,
  ) async {
    final repository = FakeRepository();
    await tester.pumpWidget(
      ProviderScope(
        overrides: [chatRepositoryProvider.overrideWithValue(repository)],
        child: const MaterialApp(home: ChatLibraryScreen()),
      ),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.byTooltip('Search chats'));
    await tester.pumpAndSettle();
    final before = repository.queries.length;
    await tester.enterText(find.byType(TextField), 'missing');
    await tester.pump(const Duration(milliseconds: 200));
    expect(repository.queries.length, before);
    await tester.pump(const Duration(milliseconds: 60));
    await tester.pumpAndSettle();
    expect(find.text('No matching chats'), findsOneWidget);
  });
  testWidgets('chat rows fit at 320 dp with large accessible text', (
    tester,
  ) async {
    final repository = FakeRepository();
    tester.view.physicalSize = const Size(320, 900);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    await tester.pumpWidget(
      ProviderScope(
        overrides: [chatRepositoryProvider.overrideWithValue(repository)],
        child: MaterialApp(
          builder: (context, child) => MediaQuery(
            data: MediaQuery.of(
              context,
            ).copyWith(textScaler: const TextScaler.linear(1.8)),
            child: child!,
          ),
          home: const ChatLibraryScreen(),
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);
    await tester.scrollUntilVisible(
      find.text('Fix login'),
      200,
      scrollable: find.byType(Scrollable).first,
    );
    await tester.pumpAndSettle();
    expect(find.text('Fix login'), findsOneWidget);
  });

  Map<String, dynamic> chat(
    String id,
    int hoursAgo, {
    String source = 'codex',
  }) => {
    'id': id,
    'hostId': 'pc',
    'source': source,
    'sourceName': source,
    'title': 'Chat $id',
    'activityAt': DateTime.now()
        .subtract(Duration(hours: hoursAgo))
        .millisecondsSinceEpoch,
    'execution': 'idle',
  };

  Future<void> open(WidgetTester tester, ChatRepository repository) async {
    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          chatRepositoryProvider.overrideWithValue(repository),
          connectionStatusProvider.overrideWithValue(RpcStatus.connected),
        ],
        child: const MaterialApp(home: ChatLibraryScreen()),
      ),
    );
    await tester.pumpAndSettle();
  }

  testWidgets('Done today shows the chats it counts', (tester) async {
    final repository = RowsRepository([chat('new', 0), chat('old', 72)]);
    await open(tester, repository);
    expect(find.text('Chat old'), findsOneWidget);
    expect(find.bySemanticsLabel(RegExp('^1 Done today')), findsOneWidget);
    await tester.tap(find.text('Done today'));
    await tester.pumpAndSettle();
    expect(find.text('Chat new'), findsOneWidget);
    expect(find.text('Chat old'), findsNothing);
  });

  testWidgets('picking an app applies at once and can be undone', (
    tester,
  ) async {
    final repository = RowsRepository([
      chat('one', 1),
      chat('two', 2, source: 'opencode'),
    ]);
    await open(tester, repository);
    await tester.tap(find.byTooltip('Filter by app'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('OpenCode'));
    await tester.pumpAndSettle();
    expect(find.byType(BottomSheet), findsNothing);
    expect(find.text('Chat two'), findsOneWidget);
    expect(find.text('Chat one'), findsNothing);
    expect(find.text('Only OpenCode'), findsOneWidget);
    await tester.tap(find.byTooltip('Show all apps'));
    await tester.pumpAndSettle();
    expect(find.text('Chat one'), findsOneWidget);
    await tester.tap(find.byTooltip('Filter by app'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Qwen Docker'));
    await tester.pumpAndSettle();
    expect(find.textContaining('No Qwen Docker chats yet'), findsOneWidget);
  });

  testWidgets('scrolling keeps loading while chats change on the PC', (
    tester,
  ) async {
    final repository = RowsRepository([
      for (var i = 0; i < 90; i++) chat('$i', 100 + i),
    ]);
    await open(tester, repository);
    await tester.drag(find.byType(CustomScrollView), const Offset(0, -9000));
    await tester.pump();
    // The oldest chat got a message: every page boundary shifts by one.
    repository.rows.insert(0, repository.rows.removeLast());
    await tester.pumpAndSettle();
    await tester.drag(find.byType(CustomScrollView), const Offset(0, -9000));
    await tester.pumpAndSettle();
    expect(find.text('Chat 88'), findsOneWidget);
    expect(find.textContaining('Couldn’t load'), findsNothing);
    await tester.tap(find.byTooltip('Filter by app'));
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);
  });
}

/// Pages and filters like the PC does.
class RowsRepository extends FakeRepository {
  RowsRepository(this.rows);
  final List<Map<String, dynamic>> rows;
  @override
  Future<Map<String, dynamic>> list(
    Map<String, dynamic> query, {
    bool folders = false,
  }) async {
    final found = [
      for (final row in rows)
        if (query['source'] == null || row['source'] == query['source']) row,
    ];
    final offset = int.parse(query['cursor'] as String? ?? '0');
    final end = offset + 50;
    return {
      'items': found.skip(offset).take(50).toList(),
      'nextCursor': end < found.length ? '$end' : null,
      'sources': [],
    };
  }
}
