import {
	normalizeImageMimeType,
	userContentHasImages,
	userContentText,
	type ConversationMessage,
	type UserContentPart,
	type UserMessageContent,
} from "../../shared/src/index";

export type ImageBlobReader = (blobRef: string) => Buffer;

export function readImageBase64(part: Extract<UserContentPart, { type: "image" }>, readBlob?: ImageBlobReader): string {
	if (!readBlob) throw new Error(`image blob reader is required to encode ${part.blobRef}`);
	const bytes = readBlob(part.blobRef);
	if (bytes.length !== part.byteLength) {
		throw new Error(`image blob ${part.blobRef} length mismatch: expected ${part.byteLength}, got ${bytes.length}`);
	}
	return bytes.toString("base64");
}

export function encodeOpenAiChatUserContent(
	content: UserMessageContent,
	readBlob?: ImageBlobReader,
): string | Array<Record<string, unknown>> {
	if (typeof content === "string" || !userContentHasImages(content)) return userContentText(content);
	return content.map((part) => {
		if (part.type === "text") return { type: "text", text: part.text };
		const mimeType = normalizeImageMimeType(part.mimeType);
		return {
			type: "image_url",
			image_url: { url: `data:${mimeType};base64,${readImageBase64(part, readBlob)}` },
		};
	});
}

export function encodeOpenAiResponsesUserContent(
	content: UserMessageContent,
	readBlob?: ImageBlobReader,
): string | Array<Record<string, unknown>> {
	if (typeof content === "string" || !userContentHasImages(content)) return userContentText(content);
	return content.map((part) => {
		if (part.type === "text") return { type: "input_text", text: part.text };
		const mimeType = normalizeImageMimeType(part.mimeType);
		return {
			type: "input_image",
			image_url: `data:${mimeType};base64,${readImageBase64(part, readBlob)}`,
		};
	});
}

export function encodeAnthropicUserBlocks(
	content: UserMessageContent,
	readBlob?: ImageBlobReader,
): Array<Record<string, unknown>> {
	if (typeof content === "string") {
		return content ? [{ type: "text", text: content }] : [];
	}
	const blocks: Array<Record<string, unknown>> = [];
	for (const part of content) {
		if (part.type === "text") {
			if (part.text) blocks.push({ type: "text", text: part.text });
			continue;
		}
		const mimeType = normalizeImageMimeType(part.mimeType);
		blocks.push({
			type: "image",
			source: { type: "base64", media_type: mimeType, data: readImageBase64(part, readBlob) },
		});
	}
	return blocks;
}

export function messageHasImages(message: ConversationMessage): boolean {
	return message.role === "user" && userContentHasImages(message.content);
}
