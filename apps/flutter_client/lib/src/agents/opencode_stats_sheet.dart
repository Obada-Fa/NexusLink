/// Speed, tokens and context of an OpenCode or Qwen Docker chat.
library;

import 'dart:async';

import 'package:flutter/material.dart';

import '../theme/nexus_theme.dart';

String compactCount(num value) {
  if (value >= 1e6) return '${(value / 1e6).toStringAsFixed(1)}M';
  if (value >= 1e4) return '${(value / 1e3).round()}k';
  if (value >= 1e3) return '${(value / 1e3).toStringAsFixed(1)}k';
  return '${value.round()}';
}

String shortDuration(num ms) {
  if (ms < 10000) return '${(ms / 1000).toStringAsFixed(1)} s';
  final s = (ms / 1000).round();
  if (s < 60) return '$s s';
  final m = s ~/ 60;
  if (m < 60) return '$m min ${s % 60} s';
  return '${m ~/ 60} h ${m % 60} min';
}

/// "Writing game.js · 1.2k tokens · 68/s": the running step in one line.
String liveStepLine(Map<String, dynamic> live) {
  final tokens = live['tokens'] as num?;
  final speed = live['tokensPerSecond'] as num?;
  return [
    '${live['label'] ?? 'Working'}',
    if (tokens != null && tokens > 0) '~${compactCount(tokens)} tokens',
    if (speed != null) '~${speed.round()}/s',
  ].join(' · ');
}

class OpencodeStatsSheet extends StatefulWidget {
  final String title;
  final Future<Map<String, dynamic>?> Function() load;
  final VoidCallback? onRename;
  final Duration refresh;

  const OpencodeStatsSheet({
    super.key,
    required this.title,
    required this.load,
    this.onRename,
    this.refresh = const Duration(seconds: 2),
  });

  @override
  State<OpencodeStatsSheet> createState() => _OpencodeStatsSheetState();
}

class _OpencodeStatsSheetState extends State<OpencodeStatsSheet> {
  Map<String, dynamic>? _stats;
  bool _loaded = false;
  String? _error;
  Timer? _timer;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  Future<void> _load() async {
    try {
      final stats = await widget.load();
      if (!mounted) return;
      setState(() {
        _stats = stats;
        _loaded = true;
        _error = null;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() => _error = 'No answer from the PC. Trying again…');
    }
    _timer = Timer(widget.refresh, _load);
  }

  @override
  Widget build(BuildContext context) {
    final stats = _stats;
    return SafeArea(
      child: SingleChildScrollView(
        padding: const EdgeInsets.fromLTRB(20, 4, 20, 20),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          mainAxisSize: MainAxisSize.min,
          children: [
            Row(
              children: [
                Expanded(
                  child: Text(
                    widget.title,
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(
                      color: NX.text,
                      fontSize: 17,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
                if (widget.onRename != null)
                  IconButton(
                    tooltip: 'Rename chat',
                    onPressed: widget.onRename,
                    icon: const Icon(Icons.edit_outlined, size: 20),
                  ),
              ],
            ),
            if (_error != null)
              Padding(
                padding: const EdgeInsets.only(top: 4),
                child: Text(
                  _error!,
                  style: const TextStyle(color: NX.waiting, fontSize: 13),
                ),
              ),
            if (stats != null)
              ..._content(stats)
            else if (_loaded)
              const Padding(
                padding: EdgeInsets.symmetric(vertical: 24),
                child: Text(
                  'No numbers yet. They appear once the first answer starts.',
                  style: TextStyle(color: NX.textDim),
                ),
              )
            else if (_error == null)
              const Padding(
                padding: EdgeInsets.symmetric(vertical: 32),
                child: Center(child: CircularProgressIndicator()),
              ),
          ],
        ),
      ),
    );
  }

  List<Widget> _content(Map<String, dynamic> stats) {
    final live = stats['live'] is Map
        ? Map<String, dynamic>.from(stats['live'] as Map)
        : null;
    final turn = stats['turn'] is Map
        ? Map<String, dynamic>.from(stats['turn'] as Map)
        : null;
    final total = Map<String, dynamic>.from(stats['total'] as Map? ?? const {});
    final running = stats['running'] == true;
    final liveSpeed = live?['tokensPerSecond'] as num?;
    final speed =
        liveSpeed ??
        turn?['tokensPerSecond'] as num? ??
        total['tokensPerSecond'] as num?;
    final used = stats['contextTokens'] as num?;
    final limit = stats['contextLimit'] as num?;
    final share = used != null && limit != null && limit > 0
        ? (used / limit).clamp(0.0, 1.0)
        : null;
    final contextColor = share == null || share < 0.7
        ? NX.cool
        : share < 0.9
        ? NX.warm
        : NX.hot;
    final model = stats['model'] as String?;
    final cost = stats['cost'] as num? ?? 0;
    return [
      if (model != null)
        Text(
          [model.split('/').last, ?stats['variant'] as String?].join(' · '),
          style: const TextStyle(color: NX.textDim, fontSize: 13),
        ),
      const SizedBox(height: 14),
      Row(
        crossAxisAlignment: CrossAxisAlignment.baseline,
        textBaseline: TextBaseline.alphabetic,
        children: [
          Text(
            speed == null ? '–' : speed.round().toString(),
            key: const ValueKey('stats-speed'),
            style: const TextStyle(
              color: NX.text,
              fontSize: 40,
              fontWeight: FontWeight.w700,
              fontFeatures: NX.tabular,
            ),
          ),
          const SizedBox(width: 8),
          Flexible(
            child: Text(
              'tokens per second${liveSpeed != null
                  ? ' now (estimate)'
                  : speed == null
                  ? ''
                  : turn?['tokensPerSecond'] != null
                  ? ', last answer'
                  : ', average'}',
              style: const TextStyle(color: NX.textDim, fontSize: 13),
            ),
          ),
        ],
      ),
      if (running)
        Padding(
          padding: const EdgeInsets.only(top: 2),
          child: Text(
            live == null ? 'Working' : '${live['label']}',
            style: const TextStyle(color: NX.working, fontSize: 13),
          ),
        ),
      if (used != null) ...[
        const SizedBox(height: 18),
        _line(
          'Context used',
          limit == null
              ? compactCount(used)
              : '${compactCount(used)} of ${compactCount(limit)}'
                    ' (${(share! * 100).round()}%)',
        ),
        if (share != null)
          Padding(
            padding: const EdgeInsets.only(top: 4),
            child: ClipRRect(
              borderRadius: BorderRadius.circular(4),
              child: LinearProgressIndicator(
                value: share.toDouble(),
                minHeight: 6,
                color: contextColor,
                backgroundColor: NX.surface3,
              ),
            ),
          ),
      ],
      if (turn != null) ...[
        _heading(running ? 'This answer so far' : 'Last answer'),
        _line(
          'Tokens written',
          compactCount(turn['outputTokens'] as num? ?? 0),
        ),
        if (turn['tokensPerSecond'] != null)
          _line(
            'Speed',
            '${(turn['tokensPerSecond'] as num).round()} tokens/s',
          ),
        if (turn['firstTokenMs'] != null)
          _line(
            'Wait for first word',
            shortDuration(turn['firstTokenMs'] as num),
          ),
        if (!running && turn['durationMs'] != null)
          _line('Time taken', shortDuration(turn['durationMs'] as num)),
        _line('Steps', '${turn['steps'] ?? 0}'),
      ],
      _heading('Whole chat'),
      _line('Tokens written', compactCount(total['outputTokens'] as num? ?? 0)),
      _line('Tokens read', compactCount(total['inputTokens'] as num? ?? 0)),
      _line(
        'Reused from memory',
        compactCount(total['cachedTokens'] as num? ?? 0),
      ),
      if (total['tokensPerSecond'] != null)
        _line(
          'Average speed',
          '${(total['tokensPerSecond'] as num).round()} tokens/s',
        ),
      _line(
        'Time spent writing',
        shortDuration(total['generateMs'] as num? ?? 0),
      ),
      _line('Tool calls', '${total['toolCalls'] ?? 0}'),
      if (cost > 0) _line('Cost', '\$${cost.toStringAsFixed(3)}'),
    ];
  }

  Widget _heading(String text) => Padding(
    padding: const EdgeInsets.only(top: 18, bottom: 2),
    child: Text(
      text,
      style: const TextStyle(
        color: NX.textFaint,
        fontSize: 12,
        fontWeight: FontWeight.w600,
      ),
    ),
  );

  Widget _line(String label, String value) => Padding(
    padding: const EdgeInsets.symmetric(vertical: 4),
    child: Row(
      children: [
        Expanded(
          child: Text(
            label,
            style: const TextStyle(color: NX.textDim, fontSize: 14),
          ),
        ),
        const SizedBox(width: 12),
        Text(
          value,
          style: const TextStyle(
            color: NX.text,
            fontSize: 14,
            fontFeatures: NX.tabular,
          ),
        ),
      ],
    ),
  );
}
