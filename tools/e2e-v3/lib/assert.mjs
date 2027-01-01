// 断言与场景报告。格式:机器可读 JSON + 人类可读行。

export class ScenarioFailure extends Error {}

export function assert(condition, message) {
  if (!condition) throw new ScenarioFailure(`assertion failed: ${message}`);
}

export function assertEqual(actual, expected, message) {
  if (actual !== expected) {
    throw new ScenarioFailure(`${message ?? 'values differ'} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

export function assertIncludes(haystack, needle, message) {
  const text = typeof haystack === 'string' ? haystack : JSON.stringify(haystack);
  assert(text.includes(needle), `${message ?? 'missing fragment'} — expected to contain ${JSON.stringify(needle)}`);
}

export function assertNotIncludes(haystack, needle, message) {
  const text = typeof haystack === 'string' ? haystack : JSON.stringify(haystack);
  assert(!text.includes(needle), `${message ?? 'unexpected fragment'} — must not contain ${JSON.stringify(needle)}`);
}

/** 场景执行器:统一计时/成败捕获/证据收集。 */
export async function runScenario(id, title, fn) {
  const startedAt = Date.now();
  try {
    const evidence = (await fn()) ?? {};
    return {
      id,
      title,
      status: 'PASS',
      durationMs: Date.now() - startedAt,
      evidence,
    };
  } catch (error) {
    return {
      id,
      title,
      status: error?.message?.startsWith('BLOCKED-BY-IMPLEMENTATION') ? 'BLOCKED' : 'FAIL',
      durationMs: Date.now() - startedAt,
      error: String(error?.stack ?? error).slice(0, 4000),
    };
  }
}

export function blocked(reason) {
  throw new ScenarioFailure(`BLOCKED-BY-IMPLEMENTATION: ${reason}`);
}
