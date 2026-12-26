// Phone-sized PNG captures of the OpenCode question card and stats sheet, for
// visual review. Skipped unless CAPTURE_DIR is set:
//   CAPTURE_DIR=/tmp/caps flutter test test/capture/opencode_capture_test.dart

import 'dart:io';
import 'dart:ui' as ui;

import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:nexuslink/src/rpc/rpc_client.dart';
import 'package:nexuslink/src/screens/agent_screen.dart';
import 'package:nexuslink/src/state/connection.dart';
import 'package:nexuslink/src/theme/nexus_theme.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../agent_running_state_test.dart' show settle, teardown;
import '../opencode_question_test.dart' show QuestionHost;

final _dir = Platform.environment['CAPTURE_DIR'];

Future<void> _font(String family, List<String> paths) async {
  final loader = FontLoader(family);
  for (final path in paths) {
    loader.addFont(
      Future.value(ByteData.view(File(path).readAsBytesSync().buffer)),
    );
  }
  await loader.load();
}

void main() {
  testWidgets('capture', skip: _dir == null, (tester) async {
    SharedPreferences.setMockInitialValues({});
    final flutter = File(
      Platform.resolvedExecutable,
    ).parent.parent.parent.parent.parent.parent.path;
    final material = '$flutter/bin/cache/artifacts/material_fonts';
    await tester.runAsync(() async {
      await _font('Roboto', [
        for (final w in ['Regular', 'Medium', 'Bold'])
          '$material/Roboto-$w.ttf',
      ]);
      await _font('MaterialIcons', ['$material/MaterialIcons-Regular.otf']);
    });
    tester.view.physicalSize = const Size(412, 892);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    final pc = QuestionHost()
      ..stats = {
        'model': 'llamacpp/qwen4-35b-a3b',
        'running': true,
        'live': {
          'phase': 'writing',
          'label': 'Writing game.js',
          'since': 1,
          'tokensPerSecond': 68.4,
        },
        'contextTokens': 59057,
        'contextLimit': 131072,
        'turn': {
          'outputTokens': 44501,
          'generateMs': 635460,
          'steps': 17,
          'tokensPerSecond': 70,
          'firstTokenMs': 8531,
        },
        'total': {
          'outputTokens': 44501,
          'generateMs': 635460,
          'tokensPerSecond': 70,
          'inputTokens': 33583,
          'cachedTokens': 538805,
          'toolCalls': 23,
        },
      };
    final key = GlobalKey();
    Future<void> shot(String name) async {
      final boundary =
          key.currentContext!.findRenderObject()! as RenderRepaintBoundary;
      await tester.runAsync(() async {
        final image = await boundary.toImage(pixelRatio: 2);
        final data = await image.toByteData(format: ui.ImageByteFormat.png);
        Directory(_dir!).createSync(recursive: true);
        File('$_dir/$name.png').writeAsBytesSync(data!.buffer.asUint8List());
      });
    }

    await tester.pumpWidget(
      RepaintBoundary(
        key: key,
        child: ProviderScope(
          overrides: [
            activeClientProvider.overrideWithValue(pc),
            connectionStatusProvider.overrideWithValue(RpcStatus.connected),
          ],
          child: MaterialApp(
            debugShowCheckedModeBanner: false,
            theme: nexusTheme(),
            home: const AgentScreen(initialTaskId: 'task-1'),
          ),
        ),
      ),
    );
    await settle(tester);
    await tester.tap(find.text('Home'));
    await settle(tester);
    await shot('question');
    await tester.tap(find.byIcon(Icons.speed));
    await settle(tester);
    await shot('stats');
    await teardown(tester);
  });
}
