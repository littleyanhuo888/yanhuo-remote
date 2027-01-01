import http from "node:http";
import type { AddressInfo } from "node:net";

export interface MockModelRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: unknown;
  rawBody: string;
  count: number;
}

export interface MockModelReply {
  status?: number;
  headers?: Record<string, string>;
  json?: unknown;
  sse?: string[];
  text?: string;
  delayMs?: number;
}

export type MockModelHandler = (request: MockModelRequest) => MockModelReply | Promise<MockModelReply>;

function sseFrame(data: unknown): string {
  return `data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;
}

export function openAiChatTextSse(text: string, options: { reasoning?: string; usage?: { prompt_tokens: number; completion_tokens: number }; chunks?: number } = {}): string[] {
  const chunks = Math.max(1, options.chunks ?? Math.min(text.length || 1, 4));
  const size = Math.ceil(text.length / chunks);
  const frames: string[] = [];
  if (options.reasoning) frames.push(sseFrame({ choices: [{ delta: { reasoning_content: options.reasoning } }] }));
  for (let index = 0; index < chunks; index++) {
    frames.push(sseFrame({ choices: [{ delta: { content: text.slice(index * size, (index + 1) * size) } }] }));
  }
  if (options.usage) frames.push(sseFrame({ choices: [{ delta: {} }], usage: options.usage }));
  frames.push("data: [DONE]\n\n");
  return frames;
}

export function openAiChatToolCallSse(calls: Array<{ id: string; name: string; arguments: Record<string, unknown>; argumentChunks?: number }>, options: { usage?: { prompt_tokens: number; completion_tokens: number } } = {}): string[] {
  const frames: string[] = [];
  calls.forEach((call, index) => {
    frames.push(sseFrame({ choices: [{ delta: { tool_calls: [{ index, id: call.id, function: { name: call.name } }] } }] }));
    const json = JSON.stringify(call.arguments);
    const chunks = Math.max(1, call.argumentChunks ?? 3);
    const size = Math.ceil(json.length / chunks);
    for (let part = 0; part < chunks; part++) {
      frames.push(sseFrame({ choices: [{ delta: { tool_calls: [{ index, function: { arguments: json.slice(part * size, (part + 1) * size) } }] } }] }));
    }
  });
  if (options.usage) frames.push(sseFrame({ choices: [{ delta: {} }], usage: options.usage }));
  frames.push("data: [DONE]\n\n");
  return frames;
}

export function anthropicTextSse(text: string, options: { inputTokens?: number; outputTokens?: number } = {}): string[] {
  return [
    sseFrame({ type: "message_start", message: { usage: { input_tokens: options.inputTokens ?? 10, output_tokens: 1 } } }),
    sseFrame({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
    sseFrame({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }),
    sseFrame({ type: "content_block_stop", index: 0 }),
    sseFrame({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: options.outputTokens ?? 4 } }),
    sseFrame({ type: "message_stop" }),
  ];
}

export async function startMockModelServer(handler: MockModelHandler): Promise<{
  baseUrl: string;
  port: number;
  requests: MockModelRequest[];
  close: () => Promise<void>;
}> {
  const requests: MockModelRequest[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", async () => {
      let body: unknown = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch { body = raw; }
      const request: MockModelRequest = {
        method: req.method ?? "GET",
        url: req.url ?? "/",
        headers: req.headers,
        body,
        rawBody: raw,
        count: requests.length + 1,
      };
      requests.push(request);
      try {
        const reply = await handler(request);
        if (reply.delayMs) await new Promise((resolve) => setTimeout(resolve, reply.delayMs));
        const headers: Record<string, string> = { ...(reply.headers ?? {}) };
        let payload = "";
        if (reply.sse) {
          headers["content-type"] = "text/event-stream";
          payload = reply.sse.join("");
        } else if (reply.json !== undefined) {
          headers["content-type"] = "application/json";
          payload = JSON.stringify(reply.json);
        } else {
          payload = reply.text ?? "";
        }
        res.writeHead(reply.status ?? 200, headers);
        res.end(payload);
      } catch (error) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    port,
    requests,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/**
 * Faithful-mock message normalization for the merged ephemeral task-state wire
 * format. The harness merges the ephemeral [Yanhuo task state block into a
 * trailing user message (real content first, state trailing after a blank-line
 * separator) instead of always appending a separate user message. A mock that
 * wants to decide from the real user instruction strips the trailing state
 * section; purely-ephemeral messages (the separate-message form used when the
 * conversation tail is a tool result) are dropped wholesale.
 */
export function withoutTaskState<T extends { role?: string; content?: unknown }>(messages: T[]): T[] {
  return messages
    .map((message) => {
      if (message.role === "user" && typeof message.content === "string") {
        const markerIndex = message.content.indexOf("\n\n[Yanhuo task state");
        if (markerIndex >= 0) return { ...message, content: message.content.slice(0, markerIndex) };
      }
      return message;
    })
    .filter((message) => !(message.role === "user" && typeof message.content === "string" && message.content.includes("[Yanhuo task state")));
}
