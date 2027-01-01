import { callHostRpc, listHosts as listRelayHosts, renameHost as renameRelayHost, deleteHost as deleteRelayHost, type ConnectionSettings } from '../api';
import { RealtimeEventSource } from '../realtime';
import type { JournalEvent, SessionRecord } from '../types';
import { CloudProcedureMissingError } from './cloud';
import type {
  CloudCursor,
  CloudEnvelope,
  CloudHost,
  CloudItem,
  CloudPageResult,
  CloudSessionRecord,
  CloudWorkspace,
  RemoteTransport,
} from './types';

function toCloudHost(host: { id: string; name: string; online: boolean }): CloudHost {
  return {
    hostId: host.id,
    id: host.id,
    name: host.name,
    online: host.online,
    organizationId: '',
  };
}

function toCloudSession(session: SessionRecord): CloudSessionRecord {
  return {
    sessionId: session.id,
    scopeId: session.workspaceId,
    harness: session.activeModel ?? '',
    status: session.status,
    title: session.title ?? null,
    updatedAt: session.updatedAt,
    live: session.status === 'active' || session.status === 'running',
    closedAt: session.closedAt ?? null,
  };
}

function payloadObject(event: JournalEvent): Record<string, unknown> {
  try {
    const parsed = JSON.parse(event.payloadJson) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function textField(payload: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = payload[key];
    if (typeof value === 'string' && value) {
      return value;
    }
  }
  return '';
}

/**
 * Maps a legacy hostd journal entry onto the chat-v3 envelope vocabulary so
 * both transports can feed the same view model. This adapter is additive: the
 * existing App keeps using its original journal pipeline.
 */
function journalToEnvelope(event: JournalEvent): CloudEnvelope | null {
  const payload = payloadObject(event);
  const id = textField(payload, 'messageId', 'toolCallId', 'approvalId', 'planId') || `legacy-${event.seq}`;
  const ts = event.createdAt || Date.now();
  let item: CloudItem | null = null;
  switch (event.eventType) {
    case 'user_message':
    case 'user_message_chunk':
      item = {
        id,
        kind: 'user_message',
        startedAtMs: ts,
        completedAtMs: ts,
        content: [{ type: 'text', text: textField(payload, 'text') }],
      };
      break;
    case 'agent_message':
    case 'agent_message_chunk':
      item = { id, kind: 'agent_message', startedAtMs: ts, completedAtMs: ts, text: textField(payload, 'text') };
      break;
    case 'agent_thought':
    case 'agent_thought_chunk':
      item = { id, kind: 'reasoning', startedAtMs: ts, completedAtMs: ts, text: textField(payload, 'text') };
      break;
    case 'tool_call':
    case 'tool_call_update':
      item = {
        id,
        kind: 'tool_call',
        startedAtMs: ts,
        title: textField(payload, 'title', 'name') || 'tool',
        toolKind: textField(payload, 'toolKind', 'kind') || 'other',
        toolName: textField(payload, 'name', 'toolName') || 'tool',
        status: textField(payload, 'status') || 'running',
        content: [],
        rawInput: payload.rawInput,
        rawOutput: payload.rawOutput,
      };
      break;
    case 'plan':
    case 'plan_update':
      item = {
        id,
        kind: 'plan',
        startedAtMs: ts,
        entries: Array.isArray(payload.steps)
          ? (payload.steps as Array<Record<string, unknown>>).map((step) => ({
              text: typeof step.text === 'string' ? step.text : '',
              status: typeof step.status === 'string' ? step.status : 'pending',
            }))
          : [],
      };
      break;
    case 'permission_request':
      item = {
        id,
        kind: 'approval_request',
        startedAtMs: ts,
        title: textField(payload, 'title') || '需要审批',
        reason: textField(payload, 'description'),
        status: 'pending',
        options: Array.isArray(payload.options)
          ? (payload.options as Array<Record<string, unknown>>).map((option) => ({
              optionId: typeof option.optionId === 'string' ? option.optionId : '',
              label: typeof option.name === 'string' ? option.name : '',
              kind: typeof option.kind === 'string' ? option.kind : 'allow_once',
            }))
          : [],
      };
      break;
    default:
      return null;
  }
  if (!item) {
    return null;
  }
  return {
    v: 1,
    sessionId: event.sessionId,
    ts,
    cursor: { epoch: 'legacy', seq: event.seq },
    event: { type: 'item', item, turnId: event.turnId ?? '' },
  };
}

/** The relayd/hostd transport. It keeps the original owner-token RPC surface. */
export class V2HostdTransport implements RemoteTransport {
  readonly kind = 'v2-hostd' as const;

  constructor(private readonly settings: ConnectionSettings) {}

  async listHosts(): Promise<CloudHost[]> {
    return (await listRelayHosts(this.settings)).map(toCloudHost);
  }

  async listSessions(hostId: string): Promise<CloudSessionRecord[]> {
    const rows = (await callHostRpc(this.settings, hostId, 'sessions.list')) as SessionRecord[];
    return Array.isArray(rows) ? rows.map(toCloudSession) : [];
  }

  async getSession(hostId: string, sessionId: string): Promise<{ session: CloudSessionRecord | null; live: boolean; lastError?: string }> {
    const row = (await callHostRpc(this.settings, hostId, 'sessions.get', { sessionId })) as SessionRecord | null;
    return { session: row ? toCloudSession(row) : null, live: row?.status === 'active' || row?.status === 'running' };
  }

  async getItems(hostId: string, sessionId: string): Promise<CloudPageResult> {
    const rows = (await callHostRpc(this.settings, hostId, 'journal.since', { sessionId, sinceSeq: 0, limit: 500 })) as JournalEvent[];
    const envelopes = Array.isArray(rows) ? rows.map(journalToEnvelope).filter((item): item is CloudEnvelope => item !== null) : [];
    return { ok: true, envelopes, nextBefore: null };
  }

  async listWorkspaces(hostId: string): Promise<CloudWorkspace[]> {
    const result = (await callHostRpc(this.settings, hostId, 'workspaces.list', { limit: 50 })) as { workspaces?: CloudWorkspace[] } | null;
    return Array.isArray(result?.workspaces) ? result.workspaces : [];
  }

  async createSession(hostId: string, workspaceId: string, harness = 'claude'): Promise<{ sessionId: string }> {
    const result = (await callHostRpc(this.settings, hostId, 'sessions.spawn', {
      agentId: harness,
      cwd: workspaceId,
    })) as { session?: SessionRecord } | null;
    if (!result?.session?.id) {
      throw new Error('sessions.spawn 未返回会话。');
    }
    return { sessionId: result.session.id };
  }

  async prompt(hostId: string, sessionId: string, text: string): Promise<void> {
    await callHostRpc(this.settings, hostId, 'sessions.prompt', { sessionId, text });
  }

  async cancelTurn(hostId: string, sessionId: string): Promise<void> {
    await callHostRpc(this.settings, hostId, 'turns.cancel', { sessionId });
  }

  async respondToApproval(hostId: string, sessionId: string, approvalId: string, optionId: string): Promise<void> {
    await callHostRpc(this.settings, hostId, 'approvals.respond', { sessionId, approvalId, optionId });
  }

  async setMode(hostId: string, sessionId: string, modeId: string): Promise<void> {
    await callHostRpc(this.settings, hostId, 'sessions.mode', { sessionId, modeId });
  }

  async setConfigOption(hostId: string, sessionId: string, optionId: string, valueId: string): Promise<void> {
    await callHostRpc(this.settings, hostId, 'sessions.config', { sessionId, optionId, valueId });
  }

  async closeSession(hostId: string, sessionId: string): Promise<void> {
    await callHostRpc(this.settings, hostId, 'sessions.kill', { sessionId });
  }

  async renameHost(hostId: string, name: string): Promise<void> {
    await renameRelayHost(this.settings, hostId, name);
  }

  async deleteHost(hostId: string): Promise<void> {
    await deleteRelayHost(this.settings, hostId);
  }

  openStream(
    hostId: string,
    sessionId: string,
    since: CloudCursor | null,
    onEnvelope: (envelope: CloudEnvelope) => void,
    onError?: (error: string) => void,
  ): () => void {
    const source = new RealtimeEventSource({
      settings: this.settings,
      hostId,
      sessionId,
      initialSinceSeq: since?.seq ?? 0,
      callbacks: {
        onEvents: (events) => {
          for (const event of events) {
            const envelope = journalToEnvelope(event);
            if (envelope) {
              onEnvelope(envelope);
            }
          }
        },
        onStatus: (status, error) => {
          if (status === 'backoff' && error) {
            onError?.(error);
          }
        },
      },
    });
    source.start();
    return () => source.stop();
  }

  subscribeUserEvents(): () => void {
    // The legacy relay has no per-user event channel; the App's own host poll
    // and journal stream remain the source of truth.
    return () => {};
  }

  // ── chat-v3 Wave 3 procedures ──────────────────────────────────────────
  // The legacy hostd journal protocol has no chat-v3 surface at all: these
  // procedures do not exist on this transport, so they fail honestly as
  // CloudProcedureMissingError rather than emulating behavior the host cannot
  // perform (feature surfaces degrade instead of retry-looping).

  private missingChatV3(procedure: string): never {
    throw new CloudProcedureMissingError(`旧版 hostd 不支持 chat-v3 功能（${procedure}）。`, procedure);
  }

  async getQueue(): Promise<never> {
    return this.missingChatV3('getQueue');
  }

  async removeQueuedPrompt(): Promise<never> {
    return this.missingChatV3('removeQueuedPrompt');
  }

  async steerQueuedPrompt(): Promise<never> {
    return this.missingChatV3('steerQueuedPrompt');
  }

  async updateQueuedPrompt(): Promise<never> {
    return this.missingChatV3('updateQueuedPrompt');
  }

  async resumeQueue(): Promise<never> {
    return this.missingChatV3('resumeQueue');
  }

  async respondToUsageLimit(): Promise<never> {
    return this.missingChatV3('respondToUsageLimit');
  }

  async stopBackgroundTask(): Promise<never> {
    return this.missingChatV3('stopBackgroundTask');
  }

  async steerSubagent(): Promise<never> {
    return this.missingChatV3('steerSubagent');
  }

  async backgroundSubagent(): Promise<never> {
    return this.missingChatV3('backgroundSubagent');
  }

  async respondToApprovalForm(): Promise<never> {
    return this.missingChatV3('respondToApproval');
  }

  async respondToApprovalDecision(): Promise<never> {
    return this.missingChatV3('respondToApproval');
  }

  async forkSession(): Promise<never> {
    return this.missingChatV3('forkSession');
  }

  async rewindSession(): Promise<never> {
    return this.missingChatV3('rewindSession');
  }

  async undoTurnFiles(): Promise<never> {
    return this.missingChatV3('undoTurnFiles');
  }

  async getTurnChanges(): Promise<never> {
    return this.missingChatV3('getTurnChanges');
  }

  async getOutline(): Promise<never> {
    return this.missingChatV3('getOutline');
  }
}
