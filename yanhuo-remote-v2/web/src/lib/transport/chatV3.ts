import type {
  ApprovalItem,
  ChatViewModel,
  ConfigOption,
  PlanStep,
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

    for (const id of sortedIds) {
      const item = this.items.get(id);
      if (!item) {
        continue;
      }
      const ts = item.startedAtMs || 0;
      switch (item.kind) {
        case 'user_message': {
          const message = item as CloudUserMessage;
          const text = (message.content ?? [])
            .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
            .map((part) => part.text)
            .concat((message.content??[]).filter(part=>part.type==='attachment').map(part=>'📎 '+part.name)).join('\n');
          items.push({ type: 'user_message', key: `u:${item.id}`, messageId: item.id, text, ts });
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
    };
  }
}

export function modesFromState(state: CloudSessionState | null): { id: string; label: string }[] {
  return (state?.availableModes ?? []).map((mode) => ({ id: mode.id, label: mode.label }));
}
