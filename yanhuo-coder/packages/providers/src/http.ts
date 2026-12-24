import type { ProviderConfig } from "../../shared/src/types";
import {
	asProviderError,
	httpStatusError,
	isRetryableKind,
	ProviderRequestError,
	sanitizeErrorText,
} from "./errors";
import type { FetchLike, ProviderTransportOptions, SleepLike } from "./types";

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_BACKOFF_MS = 250;
const DEFAULT_MAX_RETRY_AFTER_MS = 60_000;
const MAX_RETRY_COUNT = 5;
const MAX_BACKOFF_MS = 10_000;
const MAX_REDIRECTS = 5;

export function trimUrlSlashes(value: string): string {
	return value.trim().replace(/\/+$/, "");
}

export function resolveOpenAiEndpoint(baseUrl: string, suffix: string): string {
	const clean = trimUrlSlashes(baseUrl);
	if (clean.endsWith(suffix)) return clean;
	if (/\/v\d+(?:beta)?$/.test(clean)) return `${clean}${suffix}`;
	return `${clean}/v1${suffix}`;
}

export function resolveAnthropicEndpoint(baseUrl: string, resource: "messages" | "models"): string {
	const clean = trimUrlSlashes(baseUrl);
	if (clean.endsWith(`/v1/${resource}`)) return clean;
	if (clean.endsWith("/v1")) return `${clean}/${resource}`;
	return `${clean}/v1/${resource}`;
}

export function mergeProviderHeaders(
	provider: ProviderConfig,
	defaults: Record<string, string>,
	enforce: Record<string, string> = {},
): Record<string, string> {
	const merged = new Map<string, { name: string; value: string }>();
	const setAll = (headers: Record<string, string>) => {
		for (const [name, value] of Object.entries(headers)) {
			if (typeof value !== "string") continue;
			merged.set(name.toLowerCase(), { name, value });
		}
	};
	setAll(defaults);
	if (provider.headers) setAll(provider.headers);
	// Custom headers can add integration metadata, but cannot accidentally
	// remove the credentials required by the selected provider.
	setAll(enforce);
	const out: Record<string, string> = {};
	for (const { name, value } of merged.values()) out[name] = value;
	return out;
}

function createAbortError(): Error {
	const error = new Error("The operation was aborted");
	error.name = "AbortError";
	return error;
}

export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(createAbortError());
			return;
		}
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			reject(createAbortError());
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

interface LinkedSignal {
	signal: AbortSignal;
	timedOut: () => boolean;
	userAborted: () => boolean;
	clearTimeout: () => void;
	dispose: () => void;
}

function createLinkedSignal(userSignal: AbortSignal | undefined, timeoutMs: number): LinkedSignal {
	const controller = new AbortController();
	let timeoutFired = false;
	let userAbortFired = false;
	const onUserAbort = () => {
		userAbortFired = true;
		controller.abort(userSignal?.reason);
	};
	if (userSignal?.aborted) {
		userAbortFired = true;
		controller.abort(userSignal.reason);
	} else {
		userSignal?.addEventListener("abort", onUserAbort, { once: true });
	}
	const timer = setTimeout(() => {
		timeoutFired = true;
		controller.abort(new Error("Provider request timed out"));
	}, timeoutMs);
	return {
		signal: controller.signal,
		timedOut: () => timeoutFired,
		userAborted: () => userAbortFired || Boolean(userSignal?.aborted),
		clearTimeout: () => clearTimeout(timer),
		dispose: () => {
			clearTimeout(timer);
			userSignal?.removeEventListener("abort", onUserAbort);
		},
	};
}

function responseWithLifecycle(response: Response, dispose: () => void): Response {
	let disposed = false;
	const finish = () => {
		if (disposed) return;
		disposed = true;
		dispose();
	};
	if (!response.body) {
		finish();
		return response;
	}
	const reader = response.body.getReader();
	const body = new ReadableStream<Uint8Array>({
		async pull(controller) {
			try {
				const result = await reader.read();
				if (result.done) {
					controller.close();
					finish();
				} else {
					controller.enqueue(result.value);
				}
			} catch (error) {
				finish();
				controller.error(error);
			}
		},
		async cancel(reason) {
			try {
				await reader.cancel(reason);
			} finally {
				finish();
			}
		},
	});
	return new Response(body, {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers,
	});
}

async function discardResponseBody(response: Response): Promise<void> {
	try {
		await response.body?.cancel();
	} catch {
		// The redirect target is rejected anyway; a failed cleanup must not leak its URL/body.
	}
}

export interface ProviderHttpRequestOptions {
	provider: ProviderConfig;
	url: string;
	method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
	headers: Record<string, string>;
	body?: string;
	signal?: AbortSignal;
	timeoutMs?: number;
}

function finiteInteger(value: unknown, fallback: number): number {
	const num = Number(value);
	return Number.isFinite(num) ? Math.max(0, Math.floor(num)) : fallback;
}

export class ProviderHttpClient {
	private readonly fetchImpl: FetchLike;
	private readonly sleepImpl: SleepLike;
	private readonly random: () => number;
	private readonly baseBackoffMs: number;
	private readonly configuredMaxRetries?: number;
	private readonly maxRetryAfterMs: number;
	private readonly defaultTimeoutMs: number;

	constructor(options: ProviderTransportOptions = {}) {
		this.fetchImpl = options.fetch ?? fetch;
		this.sleepImpl = options.sleep ?? defaultSleep;
		this.random = options.random ?? Math.random;
		this.baseBackoffMs = Math.max(1, options.baseBackoffMs ?? DEFAULT_BACKOFF_MS);
		if (options.maxRetries !== undefined) {
			this.configuredMaxRetries = finiteInteger(options.maxRetries, DEFAULT_MAX_RETRIES);
		}
		this.maxRetryAfterMs = Math.max(0, options.maxRetryAfterMs ?? DEFAULT_MAX_RETRY_AFTER_MS);
		this.defaultTimeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
	}

	private maxRetriesFor(provider: ProviderConfig): number {
		const configured = provider.maxRetries ?? this.configuredMaxRetries ?? DEFAULT_MAX_RETRIES;
		return Math.min(MAX_RETRY_COUNT, finiteInteger(configured, DEFAULT_MAX_RETRIES));
	}

	private retryDelayMs(error: ProviderRequestError, retryIndex: number): number {
		if (error.retryAfterMs != null) {
			return Math.min(error.retryAfterMs, this.maxRetryAfterMs);
		}
		const exponential = Math.min(MAX_BACKOFF_MS, this.baseBackoffMs * 2 ** retryIndex);
		const jitter = this.baseBackoffMs * Math.max(0, Math.min(1, this.random()));
		return Math.floor(exponential + jitter);
	}

	private async waitForRetry(
		delayMs: number,
		provider: ProviderConfig,
		signal: AbortSignal | undefined,
	): Promise<void> {
		try {
			await this.sleepImpl(delayMs, signal);
		} catch (error) {
			throw asProviderError(error, provider, "cancelled");
		}
	}

	private async fetchWithRedirects(options: ProviderHttpRequestOptions, signal: AbortSignal): Promise<Response> {
		let currentUrl = options.url;
		let method = options.method;
		let body = options.body;
		let headers = options.headers;
		for (let redirectCount = 0; ; redirectCount++) {
			const response = await this.fetchImpl(currentUrl, {
				method,
				headers,
				...(body !== undefined ? { body } : {}),
				signal,
				redirect: "manual",
			});
			if (![301, 302, 303, 307, 308].includes(response.status)) return response;
			const location = response.headers.get("location");
			if (!location) return response;
			await discardResponseBody(response);
			if (redirectCount >= MAX_REDIRECTS) {
				throw invalidResponseError(options.provider, "too many HTTP redirects");
			}
			const next = new URL(location, currentUrl);
			const current = new URL(currentUrl);
			if (next.origin !== current.origin || next.username || next.password ||
				(current.protocol === "https:" && next.protocol !== "https:")) {
				throw invalidResponseError(options.provider, "refused cross-origin or downgraded HTTP redirect");
			}
			if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === "POST")) {
				method = "GET";
				body = undefined;
				headers = Object.fromEntries(Object.entries(headers).filter(([name]) =>
					!["content-type", "content-length"].includes(name.toLowerCase()),
				));
			}
			currentUrl = next.toString();
		}
	}

	async request(options: ProviderHttpRequestOptions): Promise<Response> {
		const maxRetries = this.maxRetriesFor(options.provider);
		const timeoutMs = Math.max(
			1,
			options.timeoutMs ?? options.provider.timeoutMs ?? this.defaultTimeoutMs,
		);

		for (let attempt = 0; ; attempt += 1) {
			if (options.signal?.aborted) {
				throw asProviderError(createAbortError(), options.provider, "cancelled");
			}
			const linked = createLinkedSignal(options.signal, timeoutMs);
			let response: Response;
			try {
				response = await this.fetchWithRedirects(options, linked.signal);
			} catch (error) {
				linked.dispose();
				const kind = linked.userAborted()
					? "cancelled"
					: linked.timedOut()
						? "timeout"
						: "network";
				const providerError = asProviderError(error, options.provider, kind);
				if (attempt < maxRetries && providerError.retryable && isRetryableKind(providerError.kind)) {
					await this.waitForRetry(
						this.retryDelayMs(providerError, attempt),
						options.provider,
						options.signal,
					);
					continue;
				}
				throw providerError;
			}
			linked.clearTimeout();

			if (response.ok) return responseWithLifecycle(response, () => linked.dispose());

			let bodyText = "";
			try {
				bodyText = await response.text();
			} catch {
				bodyText = "";
			}
			linked.dispose();
			const providerError = httpStatusError(
				options.provider,
				response.status,
				bodyText,
				response.headers,
			);
			if (attempt < maxRetries && providerError.retryable) {
				await this.waitForRetry(
					this.retryDelayMs(providerError, attempt),
					options.provider,
					options.signal,
				);
				continue;
			}
			throw providerError;
		}
	}
}

export function invalidResponseError(provider: ProviderConfig, detail: string): ProviderRequestError {
	return new ProviderRequestError(
		`Provider ${provider.id} returned an invalid response: ${sanitizeErrorText(detail)}`,
		{ kind: "invalid_response", providerId: provider.id, retryable: false },
	);
}
