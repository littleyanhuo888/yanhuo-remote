/** Shared wire types for the two remote transports (relayd/hostd and cloud controld). */

export interface CloudUser {
  id: string;
  name: string;
  email?: string;
  image?: string | null;
}

export interface CloudSession {
  token: string;
  jwt: string;
  expiresAt: string;
  user: CloudUser;
}

export interface CloudHost {
  hostId: string;
  id: string;
  name: string;
  online: boolean;
  organizationId: string;
  version?: string | null;
  platform?: string | null;
}

export interface CloudSessionRecord {
  sessionId: string;
  scopeId: string;
  harness: string;
  status: string;
  title?: string | null;
  updatedAt: number;
  live: boolean;
  closedAt?: number | null;
}

export interface CloudWorkspace {
  id: string;
  name: string;
  projectId?: string | null;
  branch?: string | null;
  worktreePath?: string | null;
}

export interface CloudCursor {
  epoch: string;
  seq: number;
}

export interface CloudItemBase {
  id: string;
  kind: string;
  startedAtMs: number;
  completedAtMs?: number;
  parentItemId?: string;
}

export interface CloudTextPart {
  type: 'text';
  text: string;
}

export interface CloudAttachmentPart {
  type: 'attachment';
  name: string;
  mimeType: string;
  attachmentId?: string;
  fileId?: string;
}

export interface CloudUserMessage extends CloudItemBase {
  kind: 'user_message';
  clientId?: string;
  content: Array<CloudTextPart | CloudAttachmentPart>;
}

export interface CloudAgentMessage extends CloudItemBase {
  kind: 'agent_message';
  text: string;
}

export interface CloudReasoning extends CloudItemBase {
  kind: 'reasoning';
  text: string;
  summary?: string;
}

export interface CloudToolContent {
  type: 'text' | 'diff' | 'terminal';
  text?: string;
  path?: string;
  oldText?: string | null;
  newText?: string;
  deleted?: boolean;
  command?: string;
  output?: string;
  exitCode?: number;
}

export interface CloudToolCall extends CloudItemBase {
  kind: 'tool_call';
  bodyOmitted?: boolean;
  title: string;
  toolKind: string;
  toolName: string;
  status: string;
  content: CloudToolContent[];
  rawInput?: unknown;
  rawOutput?: unknown;
}

export interface CloudPlan extends CloudItemBase {
  kind: 'plan';
  entries: Array<{ text: string; status: string }>;
}

export interface CloudApproval extends CloudItemBase {
  kind: 'approval_request';
  title: string;
  reason?: string;
  detail?: CloudToolContent[];
  status: 'pending' | 'answered' | 'stale';
  options?: Array<{ optionId: string; label: string; kind?: string }>;
  decision?: { type: string; optionId?: string };
}

export interface CloudNotice extends CloudItemBase {
  kind: 'notice';
  noticeKind: string;
  text?: string;
}

export type CloudItem =
  | CloudUserMessage
  | CloudAgentMessage
  | CloudReasoning
  | CloudToolCall
  | CloudPlan
  | CloudApproval
  | CloudNotice
  | CloudItemBase;

export interface CloudTurn {
  id: string;
  status: 'running' | 'completed' | 'failed' | 'interrupted';
  startedAtMs: number;
  completedAtMs?: number;
  usage?: {
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    costUsd?: number;
    contextUsed?: number;
    contextSize?: number;
  };
  sessionUsage?: { contextUsed: number; contextSize: number; costUsd?: number };
}

export interface CloudSessionState {
  status: string;
  harness: string;
  title?: string;
  modeId?: string;
  modelId?: string;
  availableModes?: Array<{ id: string; label: string }>;
  availableCommands?: Array<{ name: string; description?: string }>;
  configOptions?: Array<{
    id: string;
    label: string;
    category?: string;
    currentValue?: string;
    options: Array<{ id: string; label: string; description?: string }>;
  }>;
}

export interface CloudDurableEvent {
  type: 'item';
  item: CloudItem;
  turnId: string;
}

export interface CloudTurnEvent {
  type: 'turn';
  turn: CloudTurn;
}

export interface CloudSessionEvent {
  type: 'session';
  session: CloudSessionState;
}

export type CloudEvent = CloudDurableEvent | CloudTurnEvent | CloudSessionEvent;

export interface CloudEnvelope {
  v: 1;
  sessionId: string;
  ts: number;
  cursor?: CloudCursor;
  event?: CloudEvent;
  delta?: { type: string; itemId: string; append: string };
  reset?: { reason: string };
}

export interface CloudPageResult {
  ok: boolean;
  envelopes?: CloudEnvelope[];
  nextBefore?: CloudCursor | null;
  reset?: string;
}

export interface CloudUserEvent {
  type: string;
  [key: string]: unknown;
}

export interface RemoteTransport {
  readonly kind: 'control-cloud' | 'v2-hostd';
  listHosts(): Promise<CloudHost[]>;
  listSessions(hostId: string, limit?: number): Promise<CloudSessionRecord[]>;
  getSession(hostId: string, sessionId: string): Promise<{ session: CloudSessionRecord | null; live: boolean; lastError?: string }>;
  getItems(hostId: string, sessionId: string): Promise<CloudPageResult>;
  listWorkspaces(hostId: string): Promise<CloudWorkspace[]>;
  createSession(hostId: string, workspaceId: string, harness?: string): Promise<{ sessionId: string }>;
  prompt(hostId: string, sessionId: string, text: string): Promise<void>;
  cancelTurn(hostId: string, sessionId: string, turnId: string): Promise<void>;
  respondToApproval(hostId: string, sessionId: string, approvalId: string, optionId: string, optionKind?: string): Promise<void>;
  setMode(hostId: string, sessionId: string, modeId: string): Promise<void>;
  setConfigOption(hostId: string, sessionId: string, configId: string, value: string): Promise<void>;
  closeSession(hostId: string, sessionId: string): Promise<void>;
  renameHost(hostId: string, name: string): Promise<void>;
  deleteHost(hostId: string): Promise<void>;
  openStream(hostId: string, sessionId: string, since: CloudCursor | null, onEnvelope: (envelope: CloudEnvelope) => void, onError?: (error: string) => void): () => void;
  subscribeUserEvents(onEvent: (event: CloudUserEvent) => void): () => void;
}
