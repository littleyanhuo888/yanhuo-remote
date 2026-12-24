export interface SseEvent {
	data: string;
	event?: string;
	id?: string;
	retry?: number;
}

interface PendingSseEvent {
	dataLines: string[];
	event?: string;
	id?: string;
	retry?: number;
}

function createPending(): PendingSseEvent {
	return { dataLines: [] };
}

function pendingToEvent(pending: PendingSseEvent): SseEvent | null {
	if (pending.dataLines.length === 0) return null;
	const out: SseEvent = { data: pending.dataLines.join("\n") };
	if (pending.event !== undefined) out.event = pending.event;
	if (pending.id !== undefined) out.id = pending.id;
	if (pending.retry !== undefined) out.retry = pending.retry;
	return out;
}

function consumeSseLine(pending: PendingSseEvent, line: string): boolean {
	if (line === "") return true;
	if (line.startsWith(":")) return false;
	const colon = line.indexOf(":");
	const field = colon === -1 ? line : line.slice(0, colon);
	let value = colon === -1 ? "" : line.slice(colon + 1);
	if (value.startsWith(" ")) value = value.slice(1);
	switch (field) {
		case "data":
			pending.dataLines.push(value);
			break;
		case "event":
			pending.event = value;
			break;
		case "id":
			if (!value.includes("\0")) pending.id = value;
			break;
		case "retry": {
			const retry = Number(value);
			if (Number.isInteger(retry) && retry >= 0) pending.retry = retry;
			break;
		}
		default:
			break;
	}
	return false;
}

function splitSseLines(buffer: string): { lines: string[]; rest: string } {
	const lines: string[] = [];
	let start = 0;
	let cursor = 0;
	while (cursor < buffer.length) {
		const char = buffer[cursor];
		if (char !== "\r" && char !== "\n") {
			cursor += 1;
			continue;
		}
		if (char === "\r" && cursor === buffer.length - 1) break;
		const end = char === "\r" && buffer[cursor + 1] === "\n" ? cursor + 2 : cursor + 1;
		lines.push(buffer.slice(start, cursor));
		cursor = end;
		start = end;
	}
	return { lines, rest: buffer.slice(start) };
}

/**
 * Specification-compatible enough SSE parser for provider streams: supports
 * LF/CR/CRLF, comments, repeated data lines and event dispatch on blank lines.
 */
export async function* parseSseEvents(
	body: ReadableStream<Uint8Array>,
	signal?: AbortSignal,
	onActivity?: () => void,
): AsyncGenerator<SseEvent> {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	let pending = createPending();
	let streamDone = false;
	try {
		while (!streamDone) {
			if (signal?.aborted) {
				await reader.cancel().catch(() => undefined);
				const error = new Error("The operation was aborted");
				error.name = "AbortError";
				throw error;
			}
			const read = await reader.read();
			if (!read.done) onActivity?.();
			streamDone = read.done;
			buffer += decoder.decode(read.value, { stream: !streamDone });
			const split = splitSseLines(buffer);
			buffer = split.rest;
			for (const line of split.lines) {
				const dispatch = consumeSseLine(pending, line);
				if (!dispatch) continue;
				const event = pendingToEvent(pending);
				pending = createPending();
				if (event) yield event;
			}
		}
		buffer += decoder.decode();
		if (buffer.length > 0) {
			const dispatch = consumeSseLine(pending, buffer);
			if (dispatch) {
				const event = pendingToEvent(pending);
				pending = createPending();
				if (event) yield event;
			}
		}
		const tail = pendingToEvent(pending);
		if (tail) yield tail;
	} finally {
		if (!streamDone) await reader.cancel().catch(() => undefined);
		reader.releaseLock();
	}
}
