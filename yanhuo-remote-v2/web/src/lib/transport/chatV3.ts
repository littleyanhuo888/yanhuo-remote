import type {
  ApprovalItem,
  ChatViewModel,
  ConfigOption,
  PlanStep,
  QueuedPromptView,
  StreamItem,
  ToolItem,
} from '../viewModels';
import { emptyChatViewModel } from '../viewModels';
import type {
  CloudApproval,
  CloudEnvelope,
  CloudItem,
  CloudNotice,
  CloudPlan,
  CloudReasoning,
  CloudSessionState,
  CloudToolCall,
  CloudTurn,
  CloudUserMessage,
} from './types';

function textOfApproval(item: CloudApproval): string {
  if (item.reason) {
    return item.reason;
  }
  for (const part of item.detail ?? []) {
    if (part.type === 'text' && part.text) {
      return part.text;
    }
    if (part.type === 'terminal' && part.command) {
      return part.command;
    }
  }
  return '';
}

function toolStatus(status: string): string {
  switch (status) {
    case 'running':
      return 'in_progress';
    case 'canceled':
      return 'cancelled';
    default:
      return status;
  }
}

function toolContentLines(item: CloudToolCall): string[] {
  const lines: string[] = [];
  for (const part of item.content ?? []) {
    if (part.type === 'text' && part.text) {
      lines.push(...part.text.split('\n'));
    } else if (part.type === 'terminal') {
      if (part.command) {
        lines.push(`$ ${part.command}`);
      }
      if (part.output) {
        lines.push(...part.output.split('\n'));
      }
    } else if (part.type === 'diff') {
      if (part.path) {
        lines.push(`diff ${part.path}`);
      }
      if (part.oldText) {
        lines.push(...part.oldText.split('\n').map((line) => `-${line}`));
      }
      if (part.newText) {
        lines.push(...part.newText.split('\n').map((line) => `+${line}`));
      }
    }
  }
  return lines;
}

function condenseRaw(value: unknown): string {
  if (value === undefined || value === null) {
    return '';
  }
  if (typeof value === 'string') {
    return value;
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function planSteps(item: CloudPlan): PlanStep[] {
  return (item.entries ?? []).map((entry, index) => ({
    id: `${item.id}:${index}`,
    text: entry.text,
    status: entry.status,
  }));
}

/**
 * Folds chat-v3 durable envelopes and deltas into the phone's existing
 * ChatViewModel. The desktop and the phone therefore render the same journal,
 * not a second copy of the conversation.
 */
export class ChatV3Projection {
  private items = new Map<string, CloudItem>();
  private order: string[] = [];
  private state: CloudSessionState | null = null;
  private turn: CloudTurn | null = null;

  reset(): void {
    this.items.clear();
    this.order = [];
    this.state = null;
    this.turn = null;
  }

  apply(envelope: CloudEnvelope): void {
    if (envelope.reset) {
      this.reset();
      return;
    }
    if (envelope.event) {
      if (envelope.event.type === 'item') {
        this.upsert(envelope.event.item);
      } else if (envelope.event.type === 'session') {
        this.state = envelope.event.session;
      } else if (envelope.event.type === 'turn') {
        this.turn = envelope.event.turn;
      }
      return;
    }
    if (envelope.delta) {
      const item = this.items.get(envelope.delta.itemId);
      if (!item) {
        return;
      }
      if (envelope.delta.type === 'text' && 'text' in item && typeof item.text === 'string') {
        this.items.set(item.id, { ...item, text: item.text + envelope.delta.append });
      } else if (envelope.delta.type === 'tool_input' && item.kind === 'tool_call') {
        const tool = item as CloudToolCall;
        const raw = condenseRaw(tool.rawInput);
        this.items.set(item.id, { ...tool, rawInput: raw + envelope.delta.append });
      }
    }
  }

  private upsert(item: CloudItem): void {
    if (!item || typeof item.id !== 'string' || !item.id) {
      return;
    }
    if (!this.items.has(item.id)) {
      this.order.push(item.id);
    }
    this.items.set(item.id, item);
  }

  prepend(envelopes: CloudEnvelope[]): void {
    const earlier = new ChatV3Projection();
    for (const envelope of envelopes) earlier.apply(envelope);
    const ids = earlier.order.filter(id => !this.items.has(id));
    for (const id of ids) this.items.set(id, earlier.items.get(id)!);
    this.order = [...ids, ...this.order];
  }

  hydrate(item: CloudItem) {
    const existing = this.items.get(item.id);
    if (existing?.kind === 'tool_call' && item.kind === 'tool_call' && 'bodyOmitted' in existing && existing.bodyOmitted) this.upsert(item);
  }

  currentTurnId(): string {
    return this.turn?.id ?? '';
  }

  currentState(): CloudSessionState | null {
    return this.state;
  }

  viewModel(): ChatViewModel {
    const vm = emptyChatViewModel();
    const items: StreamItem[] = [];
    const sortedIds = [...this.order].sort((a, b) => {
      const left = this.items.get(a)?.startedAtMs ?? 0;
      const right = this.items.get(b)?.startedAtMs ?? 0;
      return left - right;
    });
    const pending: ApprovalItem[] = [];

    const queuedPrompts: QueuedPromptView[] = [];

    for (const id of sortedIds) {
      const item = this.items.get(id);
      if (!item) {
        continue;
      }
      const ts = item.startedAtMs || 0;
      switch (item.kind) {
        case 'user_message': {
          const message = item as CloudUserMessage;
          // discarded prompts never reached the agent — the user removed them
          // from the queue before send. Rendering them as normal bubbles would
          // misrepresent the conversation, so they leave the timeline entirely
          // (mirrors the desktop's deriveTimeline exclusion).
          if (message.discarded) {
            break;
          }
          const textParts = (message.content ?? [])
            .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
            .map((part) => part.text);
          // 契约分离(viewModels.ts 明确约束 QueuedPromptView.text「附件不计入」):
          // 时间线展示用含 📎 伪行的 text(纯展示);队列条用 pureText——
          // 编辑草稿以它为源,📎 伪行不会被当成用户输入写回 host。
          const pureText = textParts.join('\n');
          const text = textParts
            .concat((message.content??[]).filter(part=>part.type==='attachment').map(part=>'📎 '+part.name)).join('\n');
          items.push({
            type: 'user_message',
            key: `u:${item.id}`,
            messageId: item.id,
            text,
            ts,
            ...(message.queued ? { queued: true } : {}),
          });
          // Queued prompts additionally project into the queue-bar list. They
          // stay in the flat timeline as well so the user keeps seeing what
          // they typed before W3's PromptQueueBar ships; the lead decides the
          // final rendering split at integration time.
          if (message.queued) {
            queuedPrompts.push({
              itemId: item.id,
              ...(message.clientId ? { clientId: message.clientId } : {}),
              text: pureText,
              content: (message.content ?? [])
                .filter((part) => part.type === 'text' || part.type === 'attachment')
                .map((part) =>
                  part.type === 'text'
                    ? { type: 'text' as const, text: part.text ?? '' }
                    : {
                        type: 'attachment' as const,
                        name: part.name,
                        mimeType: part.mimeType,
                        ...(part.attachmentId ? { attachmentId: part.attachmentId } : {}),
                        ...(part.fileId ? { fileId: part.fileId } : {}),
                      },
                ),
              queuedAtMs: ts,
            });
          }
          break;
        }
        case 'agent_message': {
          const message = item as { id: string; text: string; completedAtMs?: number };
          items.push({
            type: 'agent_message',
            key: `a:${item.id}`,
            messageId: item.id,
            text: message.text ?? '',
            streaming: !message.completedAtMs,
            ts,
            ...(item.parentItemId ? { parentItemId: item.parentItemId } : {}),
          });
          break;
        }
        case 'reasoning': {
          const reasoning = item as CloudReasoning;
          items.push({
            type: 'thought',
            key: `t:${item.id}`,
            messageId: item.id,
            text: reasoning.text ?? '',
            streaming: !item.completedAtMs,
            ts,
            ...(item.parentItemId ? { parentItemId: item.parentItemId } : {}),
          });
          break;
        }
        case 'tool_call': {
          const tool = item as CloudToolCall;
          items.push({
            type: 'tool',
            key: `tool:${item.id}`,
            toolCallId: item.id,
            name: tool.toolName || tool.title || 'tool',
            title: tool.title || tool.toolName || 'tool',
            toolKind: tool.toolKind || 'other',
            status: toolStatus(tool.status),
            rawInput: condenseRaw(tool.rawInput),
            rawOutput: condenseRaw(tool.rawOutput),
            ...(tool.bodyOmitted ? {hasBlob:true} : {}),
            contentLines: toolContentLines(tool),
            ts,
            ...(tool.subagent ? { subagent: true } : {}),
            ...(tool.subagentStatus ? { subagentStatus: tool.subagentStatus } : {}),
            ...(tool.canSteer ? { canSteer: true } : {}),
            ...(tool.canStop ? { canStop: true } : {}),
            ...(tool.canBackground ? { canBackground: true } : {}),
            ...(item.parentItemId ? { parentItemId: item.parentItemId } : {}),
          } satisfies ToolItem);
          break;
        }
        case 'plan': {
          items.push({
            type: 'plan',
            key: `plan:${item.id}`,
            planId: item.id,
            steps: planSteps(item as CloudPlan),
            ts,
          });
          break;
        }
        case 'approval_request': {
          const approval = item as CloudApproval;
          const options = (approval.options ?? []).map((option) => ({
            optionId: option.optionId,
            name: option.label,
            kind: option.kind ?? 'allow_once',
          }));
          const chosen = approval.decision?.optionId
            ? { optionId: approval.decision.optionId, name: approval.decision.optionId }
            : undefined;
          const view: ApprovalItem = {
            type: 'approval',
            key: `approval:${item.id}`,
            approvalId: item.id,
            hasExplicitApprovalId: true,
            title: approval.title || '需要审批',
            description: textOfApproval(approval),
            options,
            state: approval.status === 'answered' ? 'answered' : approval.status === 'stale' ? 'stale' : 'pending',
            chosen,
            ts,
            // elicitation approvals carry a form instead of options; the form
            // data rides the same approval item so deep-links/pending counts
            // stay correct, and W3's ElicitationCard can render it in place.
            ...(approval.form ? { form: approval.form } : {}),
            ...(approval.decision ? { decision: approval.decision } : {}),
            ...(approval.targetItemId ? { targetItemId: approval.targetItemId } : {}),
            ...(item.parentItemId ? { parentItemId: item.parentItemId } : {}),
          };
          items.push(view);
          if (view.state === 'pending') {
            pending.push(view);
          }
          break;
        }
        case 'notice': {
          const notice = item as CloudNotice;
          items.push({
            type: 'notice',
            key: `notice:${item.id}`,
            level: notice.noticeKind === 'error' ? 'error' : 'info',
            text: notice.text ?? '',
            ts,
          });
          break;
        }
        default:
          break;
      }
    }

    const state = this.state;
    const usage = this.turn?.sessionUsage
      ? {
          used: this.turn.sessionUsage.contextUsed,
          size: this.turn.sessionUsage.contextSize,
          cost: this.turn.sessionUsage.costUsd,
        }
      : this.turn?.usage?.contextSize
        ? {
            used: this.turn.usage.contextUsed ?? 0,
            size: this.turn.usage.contextSize,
            cost: this.turn.usage.costUsd,
          }
        : null;

    const configOptions: ConfigOption[] = (state?.configOptions ?? []).map((option) => ({
      id: option.id,
      label: option.label,
      values: (option.options ?? []).map((value) => ({ id: value.id, label: value.label })),
      currentId: option.currentValue ?? null,
    }));

    return {
      ...vm,
      items,
      usage,
      modeId: state?.modeId ?? null,
      sessionTitle: state?.title ?? null,
      availableCommands: (state?.availableCommands ?? []).map((command) => command.name),
      configOptions,
      pendingApprovals: pending,
      pendingApproval: pending[0] ?? null,
      turnActive: state?.status === 'running' || state?.status === 'starting' || this.turn?.status === 'running',
      // ── chat-v3 additive projection: everything below is straight host
      // state (no derivation); absent keys mean the host did not report them.
      ...(queuedPrompts.length > 0 ? { queuedPrompts } : {}),
      ...(state?.queuePaused !== undefined ? { queuePaused: state.queuePaused } : {}),
      ...(state?.queueControls !== undefined ? { queueControls: state.queueControls } : {}),
      ...(state?.usageLimit ? { usageLimit: { ...state.usageLimit } } : {}),
      ...(state?.queuePausedByLimit !== undefined ? { queuePausedByLimit: state.queuePausedByLimit } : {}),
      ...(state?.queuePausedByShutdown !== undefined ? { queuePausedByShutdown: state.queuePausedByShutdown } : {}),
      ...(state?.backgroundTasks?.length ? { backgroundTasks: state.backgroundTasks.map((task) => ({ ...task })) } : {}),
      ...(state?.awaitingBackground !== undefined ? { awaitingBackground: state.awaitingBackground } : {}),
      ...(state?.status ? { sessionStatus: state.status } : {}),
      ...(this.turn ? { turnStatus: this.turn.status } : {}),
      ...(this.turn?.error ? { turnError: { ...this.turn.error } } : {}),
    };
  }
}

export function modesFromState(state: CloudSessionState | null): { id: string; label: string }[] {
  return (state?.availableModes ?? []).map((mode) => ({ id: mode.id, label: mode.label }));
}
