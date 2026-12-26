/// The question an agent is waiting on, with the answers to tap.
///
/// It arrives as a permission request whose tool is `question`; the PC keeps
/// the agent waiting until the owner answers or skips.
library;

import 'dart:convert';

import 'package:flutter/material.dart';

import '../rpc/models.dart';
import '../theme/nexus_theme.dart';

class AgentQuestionOption {
  final String value;
  final String label;
  final String? description;
  const AgentQuestionOption(this.value, this.label, this.description);
}

class AgentQuestion {
  final String key;
  final String question;
  final String? header;
  final List<AgentQuestionOption> options;
  final bool multiple;

  /// The owner may type an answer instead of picking one.
  final bool custom;

  const AgentQuestion({
    required this.key,
    required this.question,
    this.header,
    this.options = const [],
    this.multiple = false,
    this.custom = true,
  });

  /// The questions in [event], or an empty list when it is not a question.
  static List<AgentQuestion> of(AgentEvent event) {
    if (event.kind != 'permission-request' || event.toolName != 'question') {
      return const [];
    }
    try {
      final json = jsonDecode(event.toolInput ?? '');
      final raw = json is Map ? json['questions'] : null;
      if (raw is! List) return const [];
      return [
        for (final q in raw.whereType<Map>())
          if (q['key'] is String)
            AgentQuestion(
              key: q['key'] as String,
              question: '${q['question'] ?? 'Question'}',
              header: q['header'] as String?,
              multiple: q['multiple'] == true,
              custom: q['custom'] == true,
              options: [
                if (q['options'] is List)
                  for (final o in (q['options'] as List).whereType<Map>())
                    AgentQuestionOption(
                      '${o['value']}',
                      '${o['label'] ?? o['value']}',
                      o['description'] as String?,
                    ),
              ],
            ),
      ];
    } catch (_) {
      return const [];
    }
  }
}

/// What the owner picked or typed so far. Kept outside the card, so scrolling
/// the chat does not lose it.
class AgentQuestionDraft {
  final picked = <String, Set<String>>{};
  final typed = <String, TextEditingController>{};
  bool sending = false;
  String? error;

  Object? answer(AgentQuestion q) {
    final own = typed[q.key]?.text.trim() ?? '';
    final picks = [
      for (final o in q.options)
        if (picked[q.key]?.contains(o.value) ?? false) o.value,
    ];
    if (q.multiple) {
      final all = [...picks, if (own.isNotEmpty) own];
      return all.isEmpty ? null : all;
    }
    return own.isNotEmpty ? own : picks.firstOrNull;
  }

  void dispose() {
    for (final c in typed.values) {
      c.dispose();
    }
  }
}

class AgentQuestionCard extends StatefulWidget {
  final List<AgentQuestion> questions;
  final AgentQuestionDraft draft;

  /// False once it was answered, skipped or withdrawn.
  final bool open;
  final bool enabled;
  final Color background;

  /// Null means accepted; otherwise why not.
  final Future<String?> Function(Map<String, Object> answers) onAnswer;
  final Future<String?> Function() onSkip;

  const AgentQuestionCard({
    super.key,
    required this.questions,
    required this.draft,
    required this.open,
    required this.onAnswer,
    required this.onSkip,
    this.enabled = true,
    this.background = NX.surface2,
  });

  @override
  State<AgentQuestionCard> createState() => _AgentQuestionCardState();
}

class _AgentQuestionCardState extends State<AgentQuestionCard> {
  AgentQuestionDraft get _draft => widget.draft;
  bool get _enabled => widget.enabled && !_draft.sending;

  Future<void> _run(Future<String?> Function() action) async {
    setState(() {
      _draft.sending = true;
      _draft.error = null;
    });
    final error = await action();
    _draft.sending = false;
    _draft.error = error;
    if (mounted) setState(() {});
  }

  void _pick(AgentQuestion q, String value) => setState(() {
    final set = _draft.picked.putIfAbsent(q.key, () => {});
    final on = set.contains(value);
    if (!q.multiple) {
      set.clear();
      _draft.typed[q.key]?.clear();
    }
    on ? set.remove(value) : set.add(value);
  });

  @override
  Widget build(BuildContext context) {
    final complete = widget.questions.every((q) => _draft.answer(q) != null);
    return Container(
      margin: const EdgeInsets.symmetric(vertical: 6, horizontal: 4),
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: widget.background,
        borderRadius: BorderRadius.circular(NX.radiusSm),
        border: Border.all(
          color: widget.open ? NX.waiting.withValues(alpha: 0.7) : NX.line,
        ),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(
                widget.open ? Icons.help_outline : Icons.check_circle_outline,
                size: 18,
                color: widget.open ? NX.waiting : NX.textFaint,
              ),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  widget.open ? 'Waiting for your answer' : 'Question closed',
                  style: TextStyle(
                    fontSize: 13,
                    fontWeight: FontWeight.w600,
                    color: widget.open ? NX.waiting : NX.textFaint,
                  ),
                ),
              ),
            ],
          ),
          for (final q in widget.questions) ..._question(q),
          if (_draft.error != null && widget.open)
            Padding(
              padding: const EdgeInsets.only(top: 12),
              child: Text(
                _draft.error!,
                style: const TextStyle(color: NX.failed, fontSize: 13),
              ),
            ),
          if (widget.open) ...[
            const SizedBox(height: 14),
            Row(
              children: [
                Expanded(
                  child: OutlinedButton(
                    onPressed: _enabled ? () => _run(widget.onSkip) : null,
                    child: const Text('Skip'),
                  ),
                ),
                const SizedBox(width: 10),
                Expanded(
                  flex: 2,
                  child: FilledButton(
                    onPressed: _enabled && complete
                        ? () => _run(
                            () => widget.onAnswer({
                              for (final q in widget.questions)
                                q.key: _draft.answer(q)!,
                            }),
                          )
                        : null,
                    child: Text(_draft.sending ? 'Sending…' : 'Send answer'),
                  ),
                ),
              ],
            ),
          ],
        ],
      ),
    );
  }

  List<Widget> _question(AgentQuestion q) => [
    const SizedBox(height: 14),
    Text(
      q.question,
      style: const TextStyle(
        color: NX.text,
        fontSize: 15,
        fontWeight: FontWeight.w600,
      ),
    ),
    if (q.multiple && widget.open)
      const Padding(
        padding: EdgeInsets.only(top: 2),
        child: Text(
          'Pick one or more',
          style: TextStyle(color: NX.textDim, fontSize: 12),
        ),
      ),
    if (widget.open) ...[
      for (final o in q.options) _option(q, o),
      if (q.custom)
        Padding(
          padding: const EdgeInsets.only(top: 8),
          child: TextField(
            controller: _draft.typed.putIfAbsent(
              q.key,
              TextEditingController.new,
            ),
            enabled: _enabled,
            minLines: 1,
            maxLines: 4,
            onChanged: (text) => setState(() {
              if (!q.multiple && text.trim().isNotEmpty) {
                _draft.picked[q.key]?.clear();
              }
            }),
            decoration: InputDecoration(
              hintText: q.options.isEmpty
                  ? 'Type your answer'
                  : 'Or type your own answer',
              isDense: true,
            ),
          ),
        ),
    ],
  ];

  Widget _option(AgentQuestion q, AgentQuestionOption o) {
    final on = _draft.picked[q.key]?.contains(o.value) ?? false;
    return Padding(
      padding: const EdgeInsets.only(top: 8),
      child: Semantics(
        button: true,
        selected: on,
        child: Material(
          color: on ? NX.accent.withValues(alpha: 0.16) : NX.surface3,
          borderRadius: BorderRadius.circular(10),
          child: InkWell(
            borderRadius: BorderRadius.circular(10),
            onTap: _enabled ? () => _pick(q, o.value) : null,
            child: Container(
              width: double.infinity,
              constraints: const BoxConstraints(minHeight: 48),
              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
              decoration: BoxDecoration(
                borderRadius: BorderRadius.circular(10),
                border: Border.all(color: on ? NX.accent : NX.line),
              ),
              child: Row(
                children: [
                  Icon(
                    q.multiple
                        ? (on ? Icons.check_box : Icons.check_box_outline_blank)
                        : (on
                              ? Icons.radio_button_checked
                              : Icons.radio_button_unchecked),
                    size: 20,
                    color: on ? NX.accent : NX.textDim,
                  ),
                  const SizedBox(width: 10),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          o.label,
                          style: const TextStyle(color: NX.text, fontSize: 14),
                        ),
                        if ((o.description ?? '').isNotEmpty)
                          Text(
                            o.description!,
                            style: const TextStyle(
                              color: NX.textDim,
                              fontSize: 12.5,
                            ),
                          ),
                      ],
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}
