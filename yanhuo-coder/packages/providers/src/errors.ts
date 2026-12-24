import type { ProviderConfig } from "../../shared/src/types";
import { errorMessage, parseRetryAfterMs, redactSecrets } from "../../shared/src/utils";

export type ProviderErrorKind =
	| "auth"
	| "model_not_found"
	| "rate_limit"
	| "upstream"
	| "timeout"
	| "network"
	| "cancelled"
	| "bad_request"
	| "invalid_response"
	| "http"
	| "unknown";

export interface ProviderRequestErrorDetails {
	kind: ProviderErrorKind;
	providerId: string;
	status?: number;
	retryAfterMs?: number | null;
	retryable: boolean;
	cause?: unknown;
}

export class ProviderRequestError extends Error {
	readonly kind: ProviderErrorKind;
	readonly providerId: string;
	readonly status?: number;
	readonly retryAfterMs?: number | null;
	readonly retryable: boolean;
	override readonly cause?: unknown;

	constructor(message: string, details: ProviderRequestErrorDetails) {
		super(message);
		this.name = "ProviderRequestError";
		this.kind = details.kind;
		this.providerId = details.providerId;
		if (details.status !== undefined) this.status = details.status;
		if (details.retryAfterMs !== undefined) this.retryAfterMs = details.retryAfterMs;
		this.retryable = details.retryable;
		if (details.cause !== undefined) this.cause = details.cause;
	}
}

export function sanitizeErrorText(value: unknown, maxLength = 600): string {
	let text = typeof value === "string" ? value : errorMessage(value);
	const redacted = redactSecrets(text);
	text = typeof redacted === "string" ? redacted : text;
	text = text
		.replace(/bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
		.replace(
			/((?:api[-_]?key|access[-_]?token|refresh[-_]?token|authorization|token|secret|password)\s*[=:]\s*)[^\s&,"']+/gi,
			"$1[redacted]",
		)
		.replace(/\s+/g, " ")
		.trim();
	if (text.length > maxLength) return `${text.slice(0, maxLength)}…`;
	return text;
}

function findErrorDetail(value: unknown, depth = 0): string | null {
	if (depth > 4 || value === null || value === undefined) return null;
	if (typeof value === "string") return value;
	if (Array.isArray(value)) {
		for (const item of value) {
			const found = findErrorDetail(item, depth + 1);
			if (found) return found;
		}
		return null;
	}
	if (typeof value !== "object") return null;
	const record = value as Record<string, unknown>;
	for (const key of ["message", "detail", "error", "type", "code"]) {
		const found = findErrorDetail(record[key], depth + 1);
		if (found) return found;
	}
	return null;
}

export function extractUpstreamErrorDetail(bodyText: string): string {
	const trimmed = bodyText.trim();
	if (!trimmed) return "";
	try {
		const parsed = JSON.parse(trimmed) as unknown;
		const detail = findErrorDetail(parsed);
		if (detail) return sanitizeErrorText(detail);
	} catch {
		// Plain-text error body.
	}
	return sanitizeErrorText(trimmed);
}

export function kindForHttpStatus(status: number): ProviderErrorKind {
	if (status === 401 || status === 403) return "auth";
	if (status === 404) return "model_not_found";
	if (status === 429) return "rate_limit";
	if (status >= 500 && status <= 599) return "upstream";
	if (status === 400) return "bad_request";
	return "http";
}

export function isRetryableKind(kind: ProviderErrorKind): boolean {
	return kind === "rate_limit" || kind === "upstream" || kind === "timeout" || kind === "network";
}

export function httpStatusError(
	provider: ProviderConfig,
	status: number,
	bodyText: string,
	headers?: Headers,
): ProviderRequestError {
	const kind = kindForHttpStatus(status);
	const detail = extractUpstreamErrorDetail(bodyText);
	const retryAfterMs = headers ? parseRetryAfterMs(headers.get("retry-after")) : null;
	const message = detail
		? `Provider ${provider.id} failed with HTTP ${status}: ${detail}`
		: `Provider ${provider.id} failed with HTTP ${status}`;
	return new ProviderRequestError(message, {
		kind,
		providerId: provider.id,
		status,
		retryAfterMs,
		retryable: isRetryableKind(kind),
	});
}

export function isProviderRequestError(error: unknown): error is ProviderRequestError {
	return error instanceof ProviderRequestError;
}

export function isAbortLikeError(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		(error as { name?: unknown }).name === "AbortError"
	);
}

export function asProviderError(
	error: unknown,
	provider: ProviderConfig,
	kind: ProviderErrorKind = "unknown",
): ProviderRequestError {
	if (error instanceof ProviderRequestError) return error;
	const finalKind = kind === "unknown" && isAbortLikeError(error) ? "cancelled" : kind;
	return new ProviderRequestError(
		`Provider ${provider.id} ${finalKind} error: ${sanitizeErrorText(error)}`,
		{
			kind: finalKind,
			providerId: provider.id,
			retryable: isRetryableKind(finalKind),
			cause: error,
		},
	);
}

export function isNetworkLikeError(error: unknown): boolean {
	if (error instanceof TypeError) return true;
	if (typeof error !== "object" || error === null) return false;
	const code = (error as { code?: unknown }).code;
	return (
		typeof code === "string" &&
		/^(ECONNRESET|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ETIMEDOUT|EPIPE|UND_ERR|ERR_STREAM)/i.test(
			code,
		)
	);
}

export function isUnsupportedParameterError(error: unknown, parameterPattern: RegExp): boolean {
	if (!(error instanceof ProviderRequestError) || error.status !== 400) return false;
	const text = error.message;
	return (
		parameterPattern.test(text) &&
		/unknown|unsupported|unrecognized|not supported|invalid|unexpected|extra|additional|must not|cannot|not permitted/i.test(
			text,
		)
	);
}

export function isReasoningUnsupportedError(error: unknown): boolean {
	return isUnsupportedParameterError(error, /reasoning|thinking|budget_tokens|effort/i);
}
