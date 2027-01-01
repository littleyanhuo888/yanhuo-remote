import { hostTrpc } from '../transport/cloud';

/**
 * host-service terminal router 的移动端窄封装。
 *
 * procedure 名称与 yanhuo-desktop/packages/host-service/src/trpc/router/terminal/terminal.ts
 * 精确对齐;query/mutation 动词分类也来自该 router(host 用错动词会返回 405):
 * - query(GET): terminal.list / terminal.snapshot / terminal.transcript
 * - mutation(POST): terminal.createSession / terminal.writeInput / terminal.send / terminal.killSession
 */

export const TERMINAL_TRANSCRIPT_MAX_CHARS = 36_000;

export interface TerminalSessionSummary {
  terminalId: string;
  workspaceId: string;
  createdAt: number;
  exited: boolean;
  exitCode: number;
  attached: boolean;
  title: string | null;
  customTitle: string | null;
}

export interface TerminalCreateInput {
  workspaceId: string;
  terminalId?: string;
  initialCommand?: string;
  cwd?: string;
  cols?: number;
  rows?: number;
}

export interface TerminalCreateResult {
  terminalId: string;
  status: 'active' | string;
}

export interface TerminalSnapshotResult {
  terminalId: string;
  cols: number;
  rows: number;
  text: string;
}

export interface TerminalTranscriptResult {
  terminalId: string;
  text: string;
  source: 'harness' | 'stream' | 'screen' | string;
  streamBytes: number;
}

export interface TerminalClient {
  list(workspaceId?: string): Promise<TerminalSessionSummary[]>;
  create(input: TerminalCreateInput): Promise<TerminalCreateResult>;
  writeInput(input: { terminalId: string; workspaceId: string; data: string }): Promise<{ success: boolean }>;
  send(input: { terminalId: string; workspaceId: string; text: string; submit?: boolean }): Promise<{ terminalId: string; submitted: boolean }>;
  snapshot(input: { terminalId: string; workspaceId: string; maxLines?: number }): Promise<TerminalSnapshotResult>;
  transcript(input: { terminalId: string; workspaceId: string; maxChars?: number }): Promise<TerminalTranscriptResult>;
  kill(input: { terminalId: string; workspaceId: string; closePanes?: boolean }): Promise<{ terminalId: string; status: string }>;
}

interface TerminalListWireResult {
  sessions?: TerminalSessionSummary[];
}

function boundedTranscriptChars(maxChars: number | undefined): number | undefined {
  if (maxChars === undefined) {
    return undefined;
  }
  return Math.max(1, Math.min(TERMINAL_TRANSCRIPT_MAX_CHARS, Math.floor(maxChars)));
}

export function createHostTerminalClient(hostId: string): TerminalClient {
  return {
    async list(workspaceId) {
      const input = workspaceId ? { workspaceId } : {};
      const result = await hostTrpc<TerminalListWireResult>(hostId, '', 'terminal.list', input, { query: true });
      return Array.isArray(result?.sessions) ? result.sessions : [];
    },

    create(input) {
      return hostTrpc<TerminalCreateResult>(hostId, '', 'terminal.createSession', input, { query: false });
    },

    writeInput(input) {
      return hostTrpc<{ success: boolean }>(hostId, '', 'terminal.writeInput', input, { query: false });
    },

    send(input) {
      return hostTrpc<{ terminalId: string; submitted: boolean }>(hostId, '', 'terminal.send', {
        ...input,
        submit: input.submit ?? true,
      }, { query: false });
    },

    snapshot(input) {
      return hostTrpc<TerminalSnapshotResult>(hostId, '', 'terminal.snapshot', input, { query: true });
    },

    transcript(input) {
      return hostTrpc<TerminalTranscriptResult>(hostId, '', 'terminal.transcript', {
        ...input,
        maxChars: boundedTranscriptChars(input.maxChars),
      }, { query: true });
    },

    kill(input) {
      return hostTrpc<{ terminalId: string; status: string }>(hostId, '', 'terminal.killSession', {
        ...input,
        closePanes: input.closePanes ?? false,
      }, { query: false });
    },
  };
}
