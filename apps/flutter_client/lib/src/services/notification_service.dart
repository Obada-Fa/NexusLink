import 'dart:io';
import 'package:flutter/foundation.dart';
import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../rpc/models.dart';
import '../rpc/rpc_client.dart';

class NotificationService {
  NotificationService._();
  static final NotificationService instance = NotificationService._();

  final FlutterLocalNotificationsPlugin _plugin =
      FlutterLocalNotificationsPlugin();
  bool _initialized = false;
  final Set<String> _processedEvents = <String>{};

  Future<void> registerWithHost(RpcClient client) async {
    try {
      final prefs = await SharedPreferences.getInstance();
      String? token = prefs.getString('nexuslink_push_token');
      String? provider = prefs.getString('nexuslink_push_provider') ?? 'ntfy';
      String? endpoint = prefs.getString('nexuslink_push_endpoint');

      if (token == null ||
          token.isEmpty ||
          endpoint == null ||
          endpoint.isEmpty) {
        return;
      }

      final deviceName = pairedDeviceName();

      await client.request('push.registerToken', {
        'token': token,
        'provider': provider,
        if (endpoint.isNotEmpty) 'endpoint': endpoint,
        'name': deviceName,
      });
    } catch (e) {
      debugPrint(
        '[NotificationService] failed to register push token with host: $e',
      );
    }
  }

  Future<void> init() async {
    if (_initialized) return;

    const androidSettings = AndroidInitializationSettings(
      '@mipmap/ic_launcher',
    );
    const darwinSettings = DarwinInitializationSettings(
      requestAlertPermission: true,
      requestBadgePermission: true,
      requestSoundPermission: true,
    );
    const linuxSettings = LinuxInitializationSettings(
      defaultActionName: 'Open',
    );

    const initSettings = InitializationSettings(
      android: androidSettings,
      iOS: darwinSettings,
      macOS: darwinSettings,
      linux: linuxSettings,
    );

    try {
      await _plugin.initialize(settings: initSettings);
      _initialized = true;
    } catch (e) {
      debugPrint('NotificationService init error: $e');
    }
  }

  Future<void> requestPermissions() async {
    if (kIsWeb) return;
    try {
      if (Platform.isAndroid) {
        final androidImpl = _plugin
            .resolvePlatformSpecificImplementation<
              AndroidFlutterLocalNotificationsPlugin
            >();
        await androidImpl?.requestNotificationsPermission();
      } else if (Platform.isIOS) {
        final iosImpl = _plugin
            .resolvePlatformSpecificImplementation<
              IOSFlutterLocalNotificationsPlugin
            >();
        await iosImpl?.requestPermissions(
          alert: true,
          badge: true,
          sound: true,
        );
      } else if (Platform.isMacOS) {
        final macImpl = _plugin
            .resolvePlatformSpecificImplementation<
              MacOSFlutterLocalNotificationsPlugin
            >();
        await macImpl?.requestPermissions(
          alert: true,
          badge: true,
          sound: true,
        );
      }
    } catch (e) {
      debugPrint('Error requesting notification permissions: $e');
    }
  }

  /// Whether this service posts agent alerts itself. On Android the native
  /// live activity owns task notifications, so feeding events here (and
  /// fetching history to do so) is wasted work.
  bool get showsAgentAlerts => !kIsWeb && !Platform.isAndroid;

  /// Running sub-agents per session (`agentId` → name), from the
  /// `agent-start` / `agent-end` events this service has seen.
  final Map<String, Map<String, String>> _runningAgents = {};

  /// Track sub-agent starts and ends without raising anything. Catch-up
  /// replays feed older events here so a later `result` knows whether
  /// background agents were still running.
  void observeAgentEvent(String? sessionId, AgentEvent event) {
    final id = event.agentId;
    if (sessionId == null || id == null || !event.isAgentRecord) return;
    final running = _runningAgents.putIfAbsent(sessionId, () => {});
    if (event.kind == 'agent-end') {
      running.remove(id);
      if (running.isEmpty) _runningAgents.remove(sessionId);
    } else {
      running[id] = event.agentName ?? 'Agent';
    }
  }

  /// Name of a running sub-agent, for labelling its approval requests.
  String? agentName(String sessionId, String? agentId) =>
      agentId == null ? null : _runningAgents[sessionId]?[agentId];

  int runningAgentsFor(String sessionId) =>
      _runningAgents[sessionId]?.length ?? 0;

  /// A `result` while sub-agents still run is not the end of the work: the
  /// CLI starts another round when they finish, and that round's result is
  /// the one worth a "finished" alert.
  bool shouldAnnounceResult(String? sessionId, {int? runningAgents}) {
    final tracked = sessionId == null ? 0 : runningAgentsFor(sessionId);
    return (runningAgents ?? 0) <= 0 && tracked <= 0;
  }

  void handleAgentEvent(
    String? sessionId,
    AgentEvent event, {
    String? sessionTitle,
    int? runningAgents,
  }) {
    observeAgentEvent(sessionId, event);
    if (!showsAgentAlerts) return;
    if (sessionId != null) {
      final key = '${sessionId}_${event.seq}_${event.kind}';
      if (_processedEvents.contains(key)) return;
      _processedEvents.add(key);
      if (_processedEvents.length > 500) {
        _processedEvents.removeAll(_processedEvents.take(100).toList());
      }
    }

    if (event.kind == 'result' &&
        !shouldAnnounceResult(sessionId, runningAgents: runningAgents)) {
      return;
    }
    if (event.kind == 'result') {
      showAgentFinishedNotification(
        sessionTitle: sessionTitle,
        summary: event.text,
      );
    } else if (event.kind == 'permission-request') {
      final agentName = sessionId == null || event.agentId == null
          ? null
          : _runningAgents[sessionId]?[event.agentId];
      showPermissionRequiredNotification(
        toolName: agentName == null
            ? event.toolName ?? 'Action'
            : '${event.toolName ?? 'Action'} · $agentName',
        sessionTitle: sessionTitle,
        input: event.toolName == 'question' ? event.text : event.toolInput,
      );
    } else if (event.kind == 'error') {
      final raw = (event.text ?? '').trim();
      final summary =
          (raw.isEmpty ||
              raw.toLowerCase().startsWith(
                'declaring permissions: cortex tool',
              ) ||
              raw.toLowerCase().contains(
                'is not a valid artifact path; artifacts must be in',
              ))
          ? 'The agent has finished working.'
          : raw;
      showAgentFinishedNotification(
        sessionTitle: sessionTitle,
        summary: summary,
      );
    }
  }

  Future<void> showAgentFinishedNotification({
    String? sessionTitle,
    String? summary,
  }) async {
    final title = sessionTitle != null && sessionTitle.isNotEmpty
        ? 'Agent Done ($sessionTitle)'
        : 'Agent is Done';
    final body = (summary != null && summary.trim().isNotEmpty)
        ? summary.trim()
        : 'The agent has finished working.';

    await _show(
      id: 1001,
      title: title,
      body: body,
      channelId: 'agent_status',
      channelName: 'Agent Status',
      channelDescription: 'Notifications when an AI agent finishes working',
    );
  }

  Future<void> showPermissionRequiredNotification({
    required String toolName,
    String? sessionTitle,
    String? input,
  }) async {
    final title = sessionTitle != null && sessionTitle.isNotEmpty
        ? 'Permission Required ($sessionTitle)'
        : 'Agent Permission Required';
    final body =
        'Agent wants to run $toolName${input != null && input.isNotEmpty ? ': $input' : ''}';

    await _show(
      id: 1002,
      title: title,
      body: body,
      channelId: 'agent_permissions',
      channelName: 'Agent Permissions',
      channelDescription: 'Notifications when an AI agent requests permission',
    );
  }

  Future<void> _show({
    required int id,
    required String title,
    required String body,
    required String channelId,
    required String channelName,
    required String channelDescription,
  }) async {
    if (!_initialized) {
      await init();
    }

    final androidDetails = AndroidNotificationDetails(
      channelId,
      channelName,
      channelDescription: channelDescription,
      importance: Importance.max,
      priority: Priority.high,
      showWhen: true,
    );

    const darwinDetails = DarwinNotificationDetails(
      presentAlert: true,
      presentBadge: true,
      presentSound: true,
    );

    const linuxDetails = LinuxNotificationDetails();

    final details = NotificationDetails(
      android: androidDetails,
      iOS: darwinDetails,
      macOS: darwinDetails,
      linux: linuxDetails,
    );

    try {
      await _plugin.show(
        id: id,
        title: title,
        body: body,
        notificationDetails: details,
      );
    } catch (e) {
      debugPrint('Error displaying notification: $e');
    }
  }
}
