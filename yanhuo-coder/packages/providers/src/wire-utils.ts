import type { TokenUsage } from "../../shared/src/types";

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function finiteNumber(value: unknown): number | undefined {
	const num = Number(value);
	return Number.isFinite(num) ? num : undefined;
}

export function emptyUsage(): TokenUsage {
	return { inputTokens: 0, outputTokens: 0 };
}

export function extractTextLike(value: unknown, depth = 0): string {
	if (depth > 5 || value === null || value === undefined) return "";
	if (typeof value === "string") return value;
	if (Array.isArray(value)) return value.map((item) => extractTextLike(item, depth + 1)).join("");
	if (!isRecord(value)) return "";
	if (typeof value.text === "string") return value.text;
	if (typeof value.content === "string") return value.content;
	if (Array.isArray(value.content)) return extractTextLike(value.content, depth + 1);
	if (Array.isArray(value.parts)) return extractTextLike(value.parts, depth + 1);
	if (typeof value.summary === "string") return value.summary;
	if (Array.isArray(value.summary)) return extractTextLike(value.summary, depth + 1);
	return "";
}

function firstNumber(...values: unknown[]): number | undefined {
	for (const value of values) {
		const num = finiteNumber(value);
		if (num !== undefined) return num;
	}
	return undefined;
}

export function openAiUsage(value: unknown): TokenUsage {
	if (!isRecord(value)) return emptyUsage();
	const promptDetails = isRecord(value.prompt_tokens_details) ? value.prompt_tokens_details : {};
	const inputDetails = isRecord(value.input_tokens_details) ? value.input_tokens_details : {};
	const input = firstNumber(value.prompt_tokens, value.input_tokens) ?? 0;
	const output = firstNumber(value.completion_tokens, value.output_tokens) ?? 0;
	const cachedRead = firstNumber(
		promptDetails.cached_tokens,
		inputDetails.cached_tokens,
		value.cached_read_tokens,
	);
	const cachedWrite = firstNumber(value.cached_write_tokens);
	const total = firstNumber(value.total_tokens) ?? input + output;
	return {
		inputTokens: input,
		outputTokens: output,
		...(cachedRead !== undefined ? { cachedReadTokens: cachedRead } : {}),
		...(cachedWrite !== undefined ? { cachedWriteTokens: cachedWrite } : {}),
		totalTokens: total,
	};
}

export function anthropicUsage(value: unknown, previous?: TokenUsage): TokenUsage {
	if (!isRecord(value)) return previous ?? emptyUsage();
	const input = firstNumber(value.input_tokens) ?? previous?.inputTokens ?? 0;
	const output = firstNumber(value.output_tokens) ?? previous?.outputTokens ?? 0;
	const cachedRead = firstNumber(value.cache_read_input_tokens) ?? previous?.cachedReadTokens;
	const cachedWrite = firstNumber(value.cache_creation_input_tokens) ?? previous?.cachedWriteTokens;
	return {
		inputTokens: input,
		outputTokens: output,
		...(cachedRead !== undefined ? { cachedReadTokens: cachedRead } : {}),
		...(cachedWrite !== undefined ? { cachedWriteTokens: cachedWrite } : {}),
		totalTokens: input + output,
	};
}

export function jsonObjectOrEmpty(text: string): Record<string, unknown> {
	try {
		const parsed = JSON.parse(text || "{}") as unknown;
		return isRecord(parsed) ? parsed : {};
	} catch {
		return {};
	}
}

export function emitDelta(
	callback: ((delta: { textDelta?: string; reasoningDelta?: string }) => void) | undefined,
	textDelta: string,
	reasoningDelta: string,
): void {
	if (!callback || (!textDelta && !reasoningDelta)) return;
	const delta: { textDelta?: string; reasoningDelta?: string } = {};
	if (textDelta) delta.textDelta = textDelta;
	if (reasoningDelta) delta.reasoningDelta = reasoningDelta;
	callback(delta);
}
