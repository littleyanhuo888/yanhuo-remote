// 确定性 mock LLM server(覆盖 OpenAI Chat / OpenAI Responses / Anthropic 三协议)。
// 移植自 yanhuo-coder/tests/helpers/mockModelServer.ts 的线格式,零依赖纯 .mjs。
// 红线:全部模型流量必须走这里,严禁真实付费 API。
import http from 'node:http';
import { registerCleanup } from './env.mjs';

function sseFrame(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

export function openAiChatTextSse(text, options = {}) {
  const chunks = Math.max(1, options.chunks ?? Math.min(text.length || 1, 4));
  const size = Math.ceil(text.length / chunks);
  const frames = [];
  if (options.reasoning) frames.push(sseFrame({ choices: [{ delta: { reasoning_content: options.reasoning } }] }));
  for (let index = 0; index < chunks; index++) {
    frames.push(sseFrame({ choices: [{ delta: { content: text.slice(index * size, (index + 1) * size) } }] }));
  }
  if (options.usage) frames.push(sseFrame({ choices: [{ delta: {} }], usage: options.usage }));
  frames.push('data: [DONE]\n\n');
  return frames;
}

export function openAiChatToolCallSse(calls, options = {}) {
  const frames = [];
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
  frames.push('data: [DONE]\n\n');
  return frames;
}

export function anthropicTextSse(text, options = {}) {
  return [
    sseFrame({ type: 'message_start', message: { usage: { input_tokens: options.inputTokens ?? 10, output_tokens: 1 } } }),
    sseFrame({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    sseFrame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }),
    sseFrame({ type: 'content_block_stop', index: 0 }),
    sseFrame({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: options.outputTokens ?? 4 } }),
    sseFrame({ type: 'message_stop' }),
  ];
}

/** OpenAI Responses 协议(non-SSE json 或 SSE——此处给 SSE 主路径). */
export function openAiResponsesTextSse(text, options = {}) {
  const id = options.id ?? 'resp_mock';
  return [
    sseFrame({ type: 'response.created', response: { id, status: 'in_progress' } }),
    sseFrame({ type: 'response.output_item.added', output_index: 0, item: { id: 'msg_mock', type: 'message', status: 'in_progress', role: 'assistant', content: [] } }),
    sseFrame({ type: 'response.content_part.added', output_index: 0, item_id: 'msg_mock', content_index: 0, part: { type: 'output_text', text: '' } }),
    sseFrame({ type: 'response.output_text.delta', output_index: 0, item_id: 'msg_mock', content_index: 0, delta: text }),
    sseFrame({ type: 'response.output_text.done', output_index: 0, item_id: 'msg_mock', content_index: 0, text }),
    sseFrame({ type: 'response.output_item.done', output_index: 0, item: { id: 'msg_mock', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text }] } }),
    sseFrame({ type: 'response.completed', response: { id, status: 'completed', usage: options.usage ?? { input_tokens: 10, output_tokens: 4 } } }),
  ];
}

/**
 * 启动 mock server。handler(request) 返回 { sse?, json?, status?, headers?, delayMs? };
 * 未实现路径默认 404——防止被测端静默打到意外路由。
 */
export async function startMockModelServer(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', async () => {
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch { body = raw; }
      const request = {
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        headers: req.headers,
        body,
        rawBody: raw,
        count: requests.length + 1,
      };
      requests.push(request);
      try {
        const reply = (await handler(request)) ?? { status: 404, json: { error: 'no mock route' } };
        if (reply.delayMs) await new Promise((resolve) => setTimeout(resolve, reply.delayMs));
        const headers = { ...(reply.headers ?? {}) };
        let payload = '';
        if (reply.sse) {
          headers['content-type'] = 'text/event-stream';
          payload = reply.sse.join('');
        } else if (reply.json !== undefined) {
          headers['content-type'] = 'application/json';
          payload = JSON.stringify(reply.json);
        } else if (typeof reply.text === 'string') {
          payload = reply.text;
        }
        res.writeHead(reply.status ?? 200, headers);
        res.end(payload);
      } catch (error) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: String(error?.message ?? error) }));
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  const close = () => new Promise((resolve) => server.close(() => resolve()));
  registerCleanup(() => { try { server.close(); } catch { /* ignore */ } });
  return { baseUrl: `http://127.0.0.1:${port}`, port, requests, close };
}
