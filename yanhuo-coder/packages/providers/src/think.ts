export interface ThinkExtraction {
	text: string;
	reasoning: string;
}

function suffixPrefixLength(value: string, tag: string): number {
	const lower = value.toLowerCase();
	const max = Math.min(tag.length - 1, lower.length);
	for (let length = max; length > 0; length -= 1) {
		if (tag.startsWith(lower.slice(-length))) return length;
	}
	return 0;
}

/**
 * Incrementally separates inline <think>...</think> content. Tags can arrive
 * split over arbitrary network chunk boundaries; bytes in a possible partial
 * tag are held until the next chunk instead of being emitted prematurely.
 */
export class ThinkTagParser {
	private mode: "text" | "reasoning" = "text";
	private pending = "";

	feed(input: string): ThinkExtraction {
		if (!input) return { text: "", reasoning: "" };
		let buffer = this.pending + input;
		this.pending = "";
		let text = "";
		let reasoning = "";

		while (buffer.length > 0) {
			const lower = buffer.toLowerCase();
			if (this.mode === "text") {
				const open = lower.indexOf("<think>");
				if (open >= 0) {
					text += buffer.slice(0, open);
					buffer = buffer.slice(open + "<think>".length);
					this.mode = "reasoning";
					continue;
				}
				const hold = suffixPrefixLength(buffer, "<think>");
				if (hold > 0) {
					text += buffer.slice(0, -hold);
					this.pending = buffer.slice(-hold);
				} else {
					text += buffer;
				}
				break;
			}

			const close = lower.indexOf("</think>");
			if (close >= 0) {
				reasoning += buffer.slice(0, close);
				buffer = buffer.slice(close + "</think>".length);
				this.mode = "text";
				continue;
			}
			const hold = suffixPrefixLength(buffer, "</think>");
			if (hold > 0) {
				reasoning += buffer.slice(0, -hold);
				this.pending = buffer.slice(-hold);
			} else {
				reasoning += buffer;
			}
			break;
		}

		return { text, reasoning };
	}

	flush(): ThinkExtraction {
		if (!this.pending) return { text: "", reasoning: "" };
		const pending = this.pending;
		this.pending = "";
		return this.mode === "reasoning"
			? { text: "", reasoning: pending }
			: { text: pending, reasoning: "" };
	}
}
