import crypto from "node:crypto";
import type { ToolCall } from "../../shared/src/types";

interface MutableToolCall {
	id: string;
	name: string;
	argumentsJson: string;
	order: number;
}

function appendIncremental(existing: string, incoming: string): string {
	return existing + incoming;
}

/**
 * Accumulates provider-specific streaming fragments. Chat Completions defines
 * id, name and arguments fragments as deltas, so concatenation is deliberate;
 * duplicate-looking characters are significant in valid JSON arguments.
 */
export class ToolCallAccumulator {
	private readonly calls = new Map<string, MutableToolCall>();
	private readonly fallbackNonce = crypto.randomBytes(4).toString("hex");
	private sequence = 0;

	private entry(key: string): MutableToolCall {
		const existing = this.calls.get(key);
		if (existing) return existing;
		const created: MutableToolCall = {
			id: "",
			name: "",
			argumentsJson: "",
			order: this.sequence,
		};
		this.sequence += 1;
		this.calls.set(key, created);
		return created;
	}

	append(
		key: string,
		part: { id?: string | undefined; name?: string | undefined; argumentsJson?: string | undefined },
	): void {
		const entry = this.entry(key);
		if (part.id) entry.id = appendIncremental(entry.id, part.id);
		if (part.name) entry.name = appendIncremental(entry.name, part.name);
		if (part.argumentsJson) {
			entry.argumentsJson = appendIncremental(entry.argumentsJson, part.argumentsJson);
		}
	}

	complete(
		key: string,
		part: { id?: string | undefined; name?: string | undefined; argumentsJson?: string | undefined },
	): void {
		const entry = this.entry(key);
		if (part.id) entry.id = part.id;
		if (part.name) entry.name = part.name;
		if (part.argumentsJson !== undefined) entry.argumentsJson = part.argumentsJson || "{}";
	}

	list(fallbackPrefix = "call"): ToolCall[] {
		return [...this.calls.values()]
			.sort((left, right) => left.order - right.order)
			.filter((call) => call.name.length > 0)
			.map((call, index) => ({
				id: call.id || `${fallbackPrefix}_${this.fallbackNonce}_${index}`,
				name: call.name,
				argumentsJson: call.argumentsJson || "{}",
			}));
	}
}
