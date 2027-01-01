import { describe, expect, test } from "bun:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createProviderStreamer, isProviderRequestError, ProviderHttpClient } from "../../packages/providers/src/index";
import type { ProviderConfig } from "../../packages/shared/src/index";

const encoder = new TextEncoder();

function target(protocol: ProviderConfig["protocol"]): ProviderConfig {
  return {
    id: "p",
    name: "Mock",
    protocol,
    baseUrl: "http://provider.invalid/v1",
    apiKey: "fake-key",
    maxRetries: 0,
    models: [{ id: "m", supportsTools: true, supportsReasoning: true }],
  };
}

function frame(value: unknown): string {
  return `data: ${JSON.stringify(value)}\n\n`;
}

function streamResponse(chunks: string[]): Response {
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  }), { status: 200, headers: { "content-type": "text/event-stream" } });
}

function mockedFetch(responses: Response[]): typeof fetch {
  let index = 0;
  return (async () => responses[Math.min(index++, responses.length - 1)]!) as unknown as typeof fetch;
}

async function stream(protocol: ProviderConfig["protocol"], response: Response, onActivity?: () => void) {
  const fetchImpl = mockedFetch([response]);
  return createProviderStreamer({ fetch: fetchImpl }).streamModelStep({
    provider: target(protocol),
    model: "m",
    reasoningEffort: "medium",
    messages: [{ role: "user", content: "hello" }],
    signal: new AbortController().signal,
    ...(onActivity ? { onActivity } : {}),
  });
}

describe("provider terminal-frame hardening", () => {
  test("chat EOF cannot return an unconfirmed tool call", async () => {
    const response = streamResponse([frame({
      choices: [{ delta: { tool_calls: [{ index: 0, id: "call-x", function: { name: "read_file", arguments: "{\"path\":\"a\"}" } }] } }],
    })]);
    await expect(stream("openai-chat", response)).rejects.toThrow(/ended before/);
  });

  test("Responses EOF requires response.completed or response.incomplete", async () => {
    const response = streamResponse([frame({ type: "response.output_text.delta", delta: "partial" })]);
    await expect(stream("openai-responses", response)).rejects.toThrow(/response.completed/);
  });

  test("Anthropic EOF requires message_stop or a stop reason", async () => {
    const response = streamResponse([
      frame({ type: "content_block_start", index: 0, content_block: { type: "text", text: "partial" } }),
    ]);
    await expect(stream("anthropic", response)).rejects.toThrow(/message_stop/);
  });

  test("malformed JSON fails instead of dropping a tool fragment", async () => {
    const response = streamResponse([
      frame({ choices: [{ delta: { content: "kept" } }] }),
      "data: {bad-json\n\n",
      "data: [DONE]\n\n",
    ]);
    await expect(stream("openai-chat", response)).rejects.toThrow(/malformed JSON/);
  });

  test("length truncation is max_tokens and never exposes partial tool calls", async () => {
    const response = streamResponse([
      frame({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call-x", function: { name: "read_file", arguments: "{\"path\":" } }] } }] }),
      frame({ choices: [{ delta: {}, finish_reason: "length" }] }),
      "data: [DONE]\n\n",
    ]);
    const result = await stream("openai-chat", response);
    expect(result.finishReason).toBe("max_tokens");
    expect(result.toolCalls).toEqual([]);
  });

  test("non-streaming max_tokens and incomplete responses drop partial tool calls", async () => {
    const chatRes = new Response(JSON.stringify({
      choices: [{
        finish_reason: "length",
        message: {
          content: "partial",
          tool_calls: [{ index: 0, id: "call-1", type: "function", function: { name: "read_file", arguments: "{\"path\":" } }],
        },
      }],
    }), { status: 200, headers: { "content-type": "application/json" } });
    const chatResult = await stream("openai-chat", chatRes);
    expect(chatResult.finishReason).toBe("max_tokens");
    expect(chatResult.toolCalls).toEqual([]);

    const anthropicRes = new Response(JSON.stringify({
      stop_reason: "max_tokens",
      content: [{ type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "a" } }],
    }), { status: 200, headers: { "content-type": "application/json" } });
    const anthropicResult = await stream("anthropic", anthropicRes);
    expect(anthropicResult.finishReason).toBe("max_tokens");
    expect(anthropicResult.toolCalls).toEqual([]);

    const responsesRes = new Response(JSON.stringify({
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
      output: [{ type: "function_call", call_id: "fc_1", name: "read_file", arguments: "{\"path\":" }],
    }), { status: 200, headers: { "content-type": "application/json" } });
    const responsesResult = await stream("openai-responses", responsesRes);
    expect(responsesResult.finishReason).toBe("max_tokens");
    expect(responsesResult.toolCalls).toEqual([]);
  });

  test("SSE bytes including comments refresh activity without requiring text deltas", async () => {
    let activity = 0;
    const response = streamResponse([": keepalive\n\n", "data: [DONE]\n\n"]);
    await stream("openai-chat", response, () => activity++);
    expect(activity).toBeGreaterThan(0);
  });
});

describe("provider HTTP lifecycle and redirects", () => {
  test("cross-origin redirects are refused before credentials can be forwarded", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response(null, { status: 307, headers: { location: "http://other.invalid/collect" } });
    }) as unknown as typeof fetch;
    const client = new ProviderHttpClient({ fetch: fetchImpl, maxRetries: 0 });
    await expect(client.request({
      provider: target("anthropic"),
      url: "http://provider.invalid/v1/messages",
      method: "POST",
      headers: { "x-api-key": "fake-key", "x-custom-secret": "do-not-forward" },
      body: "{}",
    })).rejects.toThrow(/cross-origin/);
    expect(urls).toEqual(["http://provider.invalid/v1/messages"]);
  });

  test("same-origin 307 preserves method, body and required auth", async () => {
    const seen: Array<{ url: string; method: string | undefined; body: unknown; secret: string | undefined }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      seen.push({ url, method: init?.method, body: init?.body, secret: (init?.headers as Record<string, string>)["x-api-key"] });
      if (seen.length === 1) return new Response(null, { status: 307, headers: { location: "/v1/next" } });
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;
    const client = new ProviderHttpClient({ fetch: fetchImpl, maxRetries: 0 });
    const response = await client.request({
      provider: target("anthropic"),
      url: "http://provider.invalid/v1/messages",
      method: "POST",
      headers: { "x-api-key": "fake-key" },
      body: "payload",
    });
    expect(await response.text()).toBe("ok");
    expect(seen).toHaveLength(2);
    expect(seen[1]).toMatchObject({ url: "http://provider.invalid/v1/next", method: "POST", body: "payload", secret: "fake-key" });
  });

  test("caps an endless non-2xx error body instead of buffering it forever", async () => {
    const sockets = new Set<import("node:net").Socket>();
    const chunk = Buffer.alloc(64 * 1024, "x");
    const server = http.createServer((_req, res) => {
      res.writeHead(500, { "content-type": "text/event-stream" });
      const writeMore = () => {
        if (res.writableEnded || res.destroyed) return;
        if (res.write(chunk)) setImmediate(writeMore);
        else res.once("drain", writeMore);
      };
      writeMore();
    });
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const port = (server.address() as AddressInfo).port;
    try {
      const client = new ProviderHttpClient({ maxRetries: 0, timeoutMs: 5000 });
      const started = Date.now();
      const error = await client.request({
        provider: target("openai-chat"),
        url: `http://127.0.0.1:${port}/v1/chat/completions`,
        method: "POST",
        headers: {},
        body: "{}",
      }).catch((caught) => caught);
      expect(isProviderRequestError(error)).toBe(true);
      if (!isProviderRequestError(error)) throw error;
      expect(error.status).toBe(500);
      // text/event-stream error responses clear the normal response-header
      // timeout, so before the bounded read this test could only finish after
      // the outer test timeout. A sub-second failure proves the stream was
      // cancelled at the diagnostic cap rather than drained into memory.
      expect(Date.now() - started).toBeLessThan(2500);
      expect(error.message.length).toBeLessThan(1000);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        setTimeout(() => resolve(), 500).unref();
      });
    }
  });

  test("completed response bodies release their abort listeners", async () => {
    const controller = new AbortController();
    const signal = controller.signal;
    let listeners = 0;
    const add = signal.addEventListener.bind(signal);
    const remove = signal.removeEventListener.bind(signal);
    Object.defineProperty(signal, "addEventListener", {
      value: (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
        if (type === "abort") listeners++;
        add(type, listener, options);
      },
    });
    Object.defineProperty(signal, "removeEventListener", {
      value: (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => {
        if (type === "abort") listeners--;
        remove(type, listener, options);
      },
    });
    const client = new ProviderHttpClient({
      maxRetries: 0,
      fetch: (async () => new Response("ok", { status: 200 })) as unknown as typeof fetch,
    });
    for (let index = 0; index < 12; index++) {
      const response = await client.request({
        provider: target("openai-chat"),
        url: "http://provider.invalid/v1/chat/completions",
        method: "POST",
        headers: {},
        signal,
      });
      expect(await response.text()).toBe("ok");
    }
    expect(listeners).toBe(0);
  });
});
