import { describe, expect, test } from "bun:test";
import { estimateTokens } from "../../packages/context/src/index";
import { estimateTokens as legacyEstimateTokens } from "../../packages/shared/src/index";

interface CorpusEntry {
	name: string;
	category: "ascii" | "code" | "cjk" | "json";
	text: string;
	/** cl100k_base reference count, captured offline for regression comparison. */
	referenceTokens: number;
}

const jsonArrayCorpus = JSON.stringify(Array.from({ length: 12 }, (_, index) => ({
	id: index,
	name: `item-${index}`,
	enabled: index % 2 === 0,
	values: [index, index * 2, null],
})));
const jsonUnicodeStringCorpus = JSON.stringify({
	text: "The quick brown fox jumps over the lazy dog. 请实现上下文压缩机制。",
	path: "packages/context/src/index.ts",
});

const corpus: CorpusEntry[] = [
	{
		name: "plain English prose",
		category: "ascii",
		text: "The quick brown fox jumps over the lazy dog. This sentence explains tokenization in plain English prose.\n",
		referenceTokens: 20,
	},
	{
		name: "budgeting prose",
		category: "ascii",
		text: "Token estimation is used for context budgeting. It should be conservative enough to avoid truncation, but accurate enough not to compact too early.\n",
		referenceTokens: 28,
	},
	{
		name: "TypeScript function",
		category: "code",
		text: "export function estimateTokens(value: unknown): number {\n  if (value === undefined) return 0;\n  const serialized = typeof value === \"string\" ? value : JSON.stringify(value);\n  return Math.ceil(serialized.length / 4);\n}\n",
		referenceTokens: 50,
	},
	{
		name: "async TypeScript code",
		category: "code",
		text: "async function fetchData(url, options = {}) {\n  const response = await fetch(url, { ...options, headers: { authorization: `Bearer ${token}` } });\n  if (!response.ok) throw new Error(`HTTP ${response.status}`);\n  return response.json();\n}\n",
		referenceTokens: 54,
	},
	{
		name: "simplified Chinese instruction",
		category: "cjk",
		text: "请实现一个健壮的上下文压缩机制，保留用户最初的目标、最近的修改、错误信息和下一步计划。\n",
		referenceTokens: 44,
	},
	{
		name: "simplified Chinese sentence",
		category: "cjk",
		text: "我们需要修复远程访问中的断线重连问题，并确保所有测试通过。",
		referenceTokens: 24,
	},
	{
		name: "repeated Chinese phrase",
		category: "cjk",
		text: "中文输出测试，".repeat(20),
		referenceTokens: 100,
	},
	{
		name: "traditional Chinese sentence",
		category: "cjk",
		text: "這是一段繁體中文測試文字，用來評估分詞估算器的準確性。",
		referenceTokens: 40,
	},
	{
		name: "compact JSON object",
		category: "json",
		text: "{\"name\":\"yanhuo-coder\",\"version\":\"0.3.0\",\"private\":true,\"scripts\":{\"typecheck\":\"tsc --noEmit\",\"test\":\"bun test\"},\"dependencies\":{\"typescript\":\"^5.9.2\"}}",
		referenceTokens: 50,
	},
	{
		name: "pretty JSON object",
		category: "json",
		text: "{\n  \"name\": \"yanhuo-coder\",\n  \"version\": \"0.3.0\",\n  \"private\": true,\n  \"scripts\": {\n    \"typecheck\": \"tsc --noEmit\",\n    \"test\": \"bun test\"\n  }\n}",
		referenceTokens: 59,
	},
	{
		name: "compact JSON array",
		category: "json",
		text: jsonArrayCorpus,
		referenceTokens: 266,
	},
	{
		name: "JSON containing Unicode string content",
		category: "json",
		text: jsonUnicodeStringCorpus,
		referenceTokens: 36,
	},
	{
		name: "dense JSON punctuation",
		category: "json",
		text: "{}[]{},:\"\"\n".repeat(30),
		referenceTokens: 150,
	},
	{
		name: "camel-case identifier dense code",
		category: "code",
		text: "const veryLongIdentifierNameForConfigurationValidation = calculateCompletelyDifferentCachedPromptTokenUsage(inputValues);\n".repeat(5),
		referenceTokens: 100,
	},
	{
		name: "markdown with inline code",
		category: "ascii",
		text: "# Architecture\n\n- Implement reconnect/backoff with **half-open** circuit probes.\n- Preserve `resources/list`, `resources/read`, `prompts/list`, and `prompts/get`.\n\n1. First item\n2. Second item\n",
		referenceTokens: 47,
	},
];

function relativeError(estimate: number, reference: number): number {
	return Math.abs(estimate - reference) / reference;
}

function mean(values: number[]): number {
	return values.reduce((sum, value) => sum + value, 0) / values.length;
}

describe("layered context token estimation", () => {
	test("keeps the legacy estimateTokens(input): number API shape", () => {
		expect(estimateTokens(undefined)).toBe(0);
		expect(estimateTokens("")).toBe(0);
		expect(Number.isInteger(estimateTokens("hello world"))).toBe(true);
		const value = { role: "user", content: "hello", nested: { ok: true, count: 3 } };
		expect(estimateTokens(value)).toBe(estimateTokens(JSON.stringify(value)));
		expect(estimateTokens("😀")).toBeGreaterThan(0);
	});

	test("does not charge provider-context budget for local message metadata", () => {
		const wire = [{ role: "user", content: "hello" }];
		const withMetadata = [{ role: "user", content: "hello", metadata: { compaction: true, checkpoint: "x".repeat(500) } }];
		expect(estimateTokens(withMetadata)).toBe(estimateTokens(wire));
		// Non-message objects remain generic JSON input: a metadata key there may
		// genuinely be part of the payload being estimated.
		expect(estimateTokens([{ metadata: { checkpoint: "x".repeat(500) } }])).toBeGreaterThan(estimateTokens([{}]));
	});

	test("benchmark corpus converges materially versus the legacy estimator", () => {
		const comparisons = corpus.map((entry) => {
			const layered = estimateTokens(entry.text);
			const legacy = legacyEstimateTokens(entry.text);
			return {
				...entry,
				layered,
				legacy,
				layeredError: relativeError(layered, entry.referenceTokens),
				legacyError: relativeError(legacy, entry.referenceTokens),
			};
		});

		const overallLayered = mean(comparisons.map((entry) => entry.layeredError));
		const overallLegacy = mean(comparisons.map((entry) => entry.legacyError));
		expect(overallLayered).toBeLessThan(overallLegacy * 0.35);
		expect(overallLayered).toBeLessThan(0.16);

		for (const category of ["cjk", "json"] as const) {
			const subset = comparisons.filter((entry) => entry.category === category);
			const layeredMean = mean(subset.map((entry) => entry.layeredError));
			const legacyMean = mean(subset.map((entry) => entry.legacyError));
			expect(layeredMean).toBeLessThan(legacyMean * 0.45);
		}

		const jsonEntries = comparisons.filter((entry) => entry.category === "json");
		expect(Math.max(...jsonEntries.map((entry) => entry.layeredError))).toBeLessThan(0.2);
		expect(mean(jsonEntries.map((entry) => entry.layeredError))).toBeLessThan(0.1);
	});

	test("serialized conversation objects also track the benchmark closely", () => {
		const messages = [
			{ role: "user", content: "请实现一个健壮的上下文压缩机制，保留用户最初的目标、最近的修改、错误信息和下一步计划。" },
			{ role: "assistant", content: "好的，我会先检查现有实现，然后修改代码并运行测试。" },
			{ role: "user", content: JSON.stringify({ alpha: true, items: [1, 2, 3] }) },
		];
		// cl100k_base reference for the exact compact JSON serialization: 104.
		expect(relativeError(estimateTokens(messages), 104)).toBeLessThan(0.05);
		expect(relativeError(legacyEstimateTokens(messages), 104)).toBeGreaterThan(0.25);
	});

	test("short JSON keys and punctuation are token-denser than raw ASCII prose bytes", () => {
		const compactJson = corpus.find((entry) => entry.name === "compact JSON object")!;
		const plainAscii = "a".repeat(compactJson.text.length);
		expect(estimateTokens(compactJson.text)).toBeGreaterThan(estimateTokens(plainAscii));
		expect(relativeError(estimateTokens(compactJson.text), compactJson.referenceTokens)).toBeLessThan(0.1);
	});

	test("ordinary simplified Chinese is no longer blindly charged at 1.5 tokens per character", () => {
		const entry = corpus.find((item) => item.name === "simplified Chinese instruction")!;
		const layered = estimateTokens(entry.text);
		const legacy = legacyEstimateTokens(entry.text);
		expect(layered).toBeLessThan(legacy);
		expect(relativeError(layered, entry.referenceTokens)).toBeLessThan(0.1);
		expect(relativeError(legacy, entry.referenceTokens)).toBeGreaterThan(0.4);
	});
});
