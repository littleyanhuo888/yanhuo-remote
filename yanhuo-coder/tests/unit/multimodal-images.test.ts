import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { estimateDecodedBase64Bytes, parseAcpPromptContent, PromptImageError } from "../../apps/acp/src/promptImages";
import { estimateMessageTokens } from "../../packages/context/src/index";
import { createProviderStreamer } from "../../packages/providers/src/index";
import { SessionStore } from "../../packages/sessions/src/index";
import { estimateImageTokens, MAX_IMAGE_BYTES } from "../../packages/shared/src/index";
import type { ProviderConfig } from "../../packages/shared/src/index";
import { openAiChatTextSse, startMockModelServer } from "../helpers/mockModelServer";
import { makeTempDir, registerTempDirCleanup } from "../helpers/tempDirs";

registerTempDirCleanup();

const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function tempDir(prefix: string): string {
  return makeTempDir(prefix);
}

function provider(baseUrl: string, protocol: ProviderConfig["protocol"]): ProviderConfig {
  return {
    id: "p",
    name: "Mock Provider",
    protocol,
    baseUrl,
    apiKey: "sk-test",
    timeoutMs: 3000,
    maxRetries: 0,
    models: [{ id: "m", contextWindow: 128000, maxOutputTokens: 4096, supportsTools: true }],
  };
}

describe("multimodal image prompt handling", () => {
  test("parses RFC image blocks, aliases, and data-URL prefixes without journaling base64", () => {
    const cwd = tempDir("yc-img-cwd-");
    const home = tempDir("yc-img-home-");
    const store = new SessionStore(path.join(home, "sessions"));
    const session = store.create({ cwd, title: "image", mode: "default", model: "mock::m", effort: "medium" });
    const parsed = parseAcpPromptContent([
      { type: "text", text: "look" },
      { type: "image", data: `data:image/png;base64,${PNG_1X1}`, mime_type: "image/png" },
    ], { cwd, sessionDir: store.sessionDir(session.id) });
    expect(parsed.hasImages).toBe(true);
    expect(parsed.text).toBe("look");
    const image = parsed.parts.find((part) => part.type === "image");
    expect(image?.type).toBe("image");
    if (image?.type !== "image") throw new Error("expected image part");
    expect(image.mimeType).toBe("image/png");
    expect(image.byteLength).toBe(Buffer.from(PNG_1X1, "base64").length);
    expect(image.blobRef.startsWith("blobs/")).toBe(true);
    expect(fs.existsSync(path.join(store.sessionDir(session.id), image.blobRef))).toBe(true);
    store.appendMessage(session, { role: "user", content: parsed.parts });
    const journal = fs.readFileSync(store.eventsFile(session.id), "utf8");
    expect(journal).toContain(image.sha256);
    expect(journal).not.toContain(PNG_1X1);
    store.closeAll();
  });

  test("rejects oversized, illegal MIME, excess count, and remote URIs with readable errors", () => {
    const cwd = tempDir("yc-img-limit-cwd-");
    const sessionDir = tempDir("yc-img-limit-session-");
    expect(() => parseAcpPromptContent([{ type: "image", data: PNG_1X1, mimeType: "image/bmp" }], { cwd, sessionDir }))
      .toThrow(PromptImageError);
    expect(() => parseAcpPromptContent([{ type: "image", data: PNG_1X1, mimeType: "image/png", uri: "https://example.invalid/a.png" }], { cwd, sessionDir }))
      .toThrow(/http/);
    const huge = Buffer.alloc(MAX_IMAGE_BYTES + 1, 1);
    huge[0] = 0x89; huge[1] = 0x50; huge[2] = 0x4e; huge[3] = 0x47;
    expect(() => parseAcpPromptContent([{ type: "image", data: huge.toString("base64"), mimeType: "image/png" }], { cwd, sessionDir }))
      .toThrow(/4/);
    const nine = Array.from({ length: 9 }, () => ({ type: "image", data: PNG_1X1, mimeType: "image/png" }));
    expect(() => parseAcpPromptContent(nine, { cwd, sessionDir })).toThrow(/8/);
  });

  test("rejects an oversized file: URI inside cwd without reading the whole file", () => {
    const cwd = tempDir("yc-img-file-limit-cwd-");
    const sessionDir = tempDir("yc-img-file-limit-session-");
    const oversizedPath = path.join(cwd, "huge.png");
    const oversizedBytes = 20 * 1024 * 1024;
    const fd = fs.openSync(oversizedPath, "w");
    try {
      fs.writeSync(fd, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      fs.ftruncateSync(fd, oversizedBytes);
    } finally {
      fs.closeSync(fd);
    }
    expect(fs.statSync(oversizedPath).size).toBe(oversizedBytes);

    const originalRead = fs.readFileSync;
    const originalStat = fs.statSync;
    const readPaths: string[] = [];
    const statPaths: string[] = [];
    fs.readFileSync = ((target: fs.PathOrFileDescriptor, options?: Parameters<typeof fs.readFileSync>[1]) => {
      readPaths.push(String(target));
      return originalRead(target, options as never);
    }) as typeof fs.readFileSync;
    fs.statSync = ((target: fs.PathLike, options?: fs.StatSyncOptions) => {
      statPaths.push(String(target));
      return originalStat(target, options as never);
    }) as typeof fs.statSync;
    try {
      expect(() => parseAcpPromptContent([
        { type: "image", uri: pathToFileURL(oversizedPath).href, mimeType: "image/png" },
      ], { cwd, sessionDir })).toThrow(PromptImageError);
      expect(() => parseAcpPromptContent([
        { type: "image", uri: pathToFileURL(oversizedPath).href, mimeType: "image/png" },
      ], { cwd, sessionDir })).toThrow(/4194304|decoded size limit/);
    } finally {
      fs.readFileSync = originalRead;
      fs.statSync = originalStat;
    }
    const resolvedOversized = fs.realpathSync(oversizedPath);
    expect(statPaths.some((item) => path.resolve(item) === path.resolve(oversizedPath) || path.resolve(item) === resolvedOversized)).toBe(true);
    expect(readPaths.some((item) => path.resolve(item) === path.resolve(oversizedPath) || path.resolve(item) === resolvedOversized)).toBe(false);
  });

  test("rejects oversized base64 before it can be treated as a decoded image payload", () => {
    const cwd = tempDir("yc-img-b64-limit-cwd-");
    const sessionDir = tempDir("yc-img-b64-limit-session-");
    const oversized = Buffer.alloc(20 * 1024 * 1024, 7);
    oversized[0] = 0x89; oversized[1] = 0x50; oversized[2] = 0x4e; oversized[3] = 0x47;
    const encoded = oversized.toString("base64");
    expect(estimateDecodedBase64Bytes(encoded)).toBe(oversized.length);
    expect(estimateDecodedBase64Bytes(encoded)).toBeGreaterThan(MAX_IMAGE_BYTES);
    expect(() => parseAcpPromptContent([
      { type: "image", data: encoded, mimeType: "image/png" },
    ], { cwd, sessionDir })).toThrow(PromptImageError);
    expect(() => parseAcpPromptContent([
      { type: "image", data: encoded, mimeType: "image/png" },
    ], { cwd, sessionDir })).toThrow(/4194304|decoded size limit/);
  });

  test("accepts a cwd file: URI and rejects parent-directory escape", () => {
    const cwd = tempDir("yc-img-uri-cwd-");
    const outside = tempDir("yc-img-uri-outside-");
    const sessionDir = tempDir("yc-img-uri-session-");
    const png = Buffer.from(PNG_1X1, "base64");
    const insidePath = path.join(cwd, "inside.png");
    const outsidePath = path.join(outside, "outside.png");
    fs.writeFileSync(insidePath, png);
    fs.writeFileSync(outsidePath, png);

    const allowed = parseAcpPromptContent([
      { type: "image", uri: pathToFileURL(insidePath).href, mimeType: "image/png" },
    ], { cwd, sessionDir });
    expect(allowed.hasImages).toBe(true);
    expect(allowed.parts.some((part) => part.type === "image" && part.byteLength === png.length)).toBe(true);

    const escapeUri = pathToFileURL(path.resolve(cwd, "..", path.basename(outside), "outside.png")).href;
    expect(() => parseAcpPromptContent([
      { type: "image", uri: escapeUri, mimeType: "image/png" },
    ], { cwd, sessionDir })).toThrow(PromptImageError);
    expect(() => parseAcpPromptContent([
      { type: "image", uri: pathToFileURL(outsidePath).href, mimeType: "image/png" },
    ], { cwd, sessionDir })).toThrow(/cwd|attachment root|file:/);
  });

  test("estimates image tokens from dimensions instead of base64 length", () => {
    const withSize = estimateImageTokens({ width: 1024, height: 512 });
    expect(withSize).toBe(85 + 170 * 2 * 1);
    expect(estimateImageTokens({})).toBe(1024);
    const tokens = estimateMessageTokens([{
      role: "user",
      content: [
        { type: "text", text: "describe" },
        { type: "image", mimeType: "image/png", sha256: "abc", byteLength: 2_000_000, blobRef: "blobs/abc.png", width: 1, height: 1 },
      ],
    }]);
    expect(tokens).toBeLessThan(2000);
    expect(tokens).toBeGreaterThan(80);
  });

  test("encodes image payloads for OpenAI chat, OpenAI responses, and Anthropic while keeping string content otherwise", async () => {
    const blob = Buffer.from(PNG_1X1, "base64");
    const imageMessage = {
      role: "user" as const,
      content: [
        { type: "text" as const, text: "what is this" },
        { type: "image" as const, mimeType: "image/png", sha256: "x", byteLength: blob.length, blobRef: "blobs/x.png" },
      ],
    };
    const readImageBlob = () => blob;

    const chat = await startMockModelServer((request) => {
      const body = request.body as { messages?: Array<{ role?: string; content?: unknown }> };
      const user = body.messages?.find((message) => message.role === "user");
      expect(Array.isArray(user?.content)).toBe(true);
      const parts = user?.content as Array<Record<string, unknown>>;
      expect(parts[0]).toEqual({ type: "text", text: "what is this" });
      expect(parts[1]).toEqual({ type: "image_url", image_url: { url: `data:image/png;base64,${PNG_1X1}` } });
      return { sse: openAiChatTextSse("ok") };
    });
    await createProviderStreamer().streamModelStep({
      provider: provider(chat.baseUrl, "openai-chat"),
      model: "m",
      reasoningEffort: "off",
      messages: [{ role: "system", content: "sys" }, imageMessage],
      readImageBlob,
    });
    await chat.close();

    const responses = await startMockModelServer((request) => {
      const body = request.body as { input?: Array<{ role?: string; content?: unknown }> };
      const user = body.input?.find((message) => message.role === "user");
      expect(user?.content).toEqual([
        { type: "input_text", text: "what is this" },
        { type: "input_image", image_url: `data:image/png;base64,${PNG_1X1}` },
      ]);
      return { sse: [
        `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "ok" })}\n\n`,
        `data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", output: [] } })}\n\n`,
      ] };
    });
    await createProviderStreamer().streamModelStep({
      provider: provider(responses.baseUrl, "openai-responses"),
      model: "m",
      reasoningEffort: "off",
      messages: [imageMessage],
      readImageBlob,
    });
    await responses.close();

    const anthropic = await startMockModelServer((request) => {
      const body = request.body as { messages?: Array<{ role?: string; content?: unknown }> };
      const user = body.messages?.find((message) => message.role === "user");
      expect(user?.content).toEqual([
        { type: "text", text: "what is this" },
        { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_1X1 } },
      ]);
      return {
        sse: [
          `data: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 8, output_tokens: 1 } } })}\n\n`,
          `data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
          `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } })}\n\n`,
          `data: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
          `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } })}\n\n`,
          `data: ${JSON.stringify({ type: "message_stop" })}\n\n`,
        ],
      };
    });
    await createProviderStreamer().streamModelStep({
      provider: provider(anthropic.baseUrl, "anthropic"),
      model: "m",
      reasoningEffort: "off",
      messages: [imageMessage],
      readImageBlob,
      promptCache: false,
    });
    await anthropic.close();

    const plain = await startMockModelServer((request) => {
      const body = request.body as { messages?: Array<{ role?: string; content?: unknown }> };
      const user = body.messages?.find((message) => message.role === "user");
      expect(user?.content).toBe("hello");
      return { sse: openAiChatTextSse("ok") };
    });
    await createProviderStreamer().streamModelStep({
      provider: provider(plain.baseUrl, "openai-chat"),
      model: "m",
      reasoningEffort: "off",
      messages: [{ role: "user", content: "hello" }],
    });
    await plain.close();
  });
});
