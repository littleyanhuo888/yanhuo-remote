import http from "node:http";
import { Readable } from "node:stream";
import { ProxyAgent, fetch as undiciFetch } from "undici";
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
const ERROR_BODY_READ_MAX_BYTES = 256 * 1024;

const DEFAULT_PORT_FOR_PROTOCOL: Record<string, number> = {
	"http:": 80,
	"https:": 443,
};

export function shouldBypassProxy(urlValue: string, noProxyRaw?: string): boolean {
	const raw = noProxyRaw?.trim() ?? "";
	if (!raw) return false;
	if (raw === "*") return true;
	let parsed: URL;
	try {
		parsed = new URL(urlValue);
	} catch {
		return false;
	}
	const hostname = parsed.hostname.toLowerCase();
	const port = parsed.port ? Number.parseInt(parsed.port, 10) : (DEFAULT_PORT_FOR_PROTOCOL[parsed.protocol] ?? 0);
	for (const entry of raw.split(/[,\s]+/)) {
		const trimmed = entry.trim().toLowerCase();
		if (!trimmed) continue;
		const portMatch = /^(.+):(\d+)$/.exec(trimmed);
		const entryHost = (portMatch ? portMatch[1]! : trimmed).replace(/^\[|\]$/g, "");
		const entryPort = portMatch ? Number.parseInt(portMatch[2]!, 10) : 0;
		if (entryPort && entryPort !== port) continue;
		const bareHost = hostname.replace(/^\[|\]$/g, "");
		if (entryHost === "*") return true;
		if (entryHost.startsWith(".")) {
			if (bareHost === entryHost.slice(1) || bareHost.endsWith(entryHost)) return true;
		} else if (entryHost.startsWith("*.")) {
			const suffix = entryHost.slice(1);
			if (bareHost.endsWith(suffix)) return true;
		} else if (bareHost === entryHost) {
			return true;
		}
	}
	return false;
}

export function resolveProxyForUrl(
	urlValue: string,
	env: Record<string, string | undefined> = process.env,
): string | null {
	const httpProxy = env.http_proxy?.trim() || env.HTTP_PROXY?.trim() || "";
	const httpsProxy = env.https_proxy?.trim() || env.HTTPS_PROXY?.trim() || "";
	const noProxy = env.no_proxy?.trim() || env.NO_PROXY?.trim() || "";
	if (!httpProxy && !httpsProxy) return null;
	if (shouldBypassProxy(urlValue, noProxy)) return null;
	try {
		const protocol = new URL(urlValue).protocol;
		if (protocol === "https:") return httpsProxy || httpProxy || null;
		if (protocol === "http:") return httpProxy || null;
	} catch {}
	return null;
}

let cachedProxyUrl = "";
let cachedProxyAgent: ProxyAgent | null = null;

function nodeProxyAgent(proxyUrl: string): ProxyAgent {
	if (cachedProxyAgent && cachedProxyUrl === proxyUrl) return cachedProxyAgent;
	const previous = cachedProxyAgent;
	cachedProxyUrl = proxyUrl;
	const next = new ProxyAgent(proxyUrl);
	cachedProxyAgent = next;
	if (previous) void previous.close().catch(() => undefined);
	return next;
}

function nodeHttpForwardProxyFetch(
	targetUrl: URL,
	proxyUrl: URL,
	init?: RequestInit,
): Promise<Response> {
	return new Promise<Response>((resolve, reject) => {
		const method = (init?.method ?? "GET").toUpperCase();
		const headers: Record<string, string | string[]> = {};
		if (init?.headers) {
			const h = new Headers(init.headers);
			h.forEach((value, name) => {
				headers[name] = value;
			});
		}
		if (!Object.keys(headers).some((k) => k.toLowerCase() === "host")) {
			headers.host = targetUrl.host;
		}
		if ((proxyUrl.username || proxyUrl.password) && !Object.keys(headers).some((k) => k.toLowerCase() === "proxy-authorization")) {
			const user = decodeURIComponent(proxyUrl.username);
			const pass = decodeURIComponent(proxyUrl.password);
			headers["proxy-authorization"] = `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
		}

		const req = http.request({
			hostname: proxyUrl.hostname.replace(/^\[|\]$/g, ""),
			port: proxyUrl.port ? Number.parseInt(proxyUrl.port, 10) : 80,
			method,
			path: targetUrl.toString(),
			headers,
			...(init?.signal ? { signal: init.signal } : {}),
		});

		req.on("response", (res) => {
			const responseHeaders = new Headers();
			for (let i = 0; i < res.rawHeaders.length; i += 2) {
				const key = res.rawHeaders[i];
				const value = res.rawHeaders[i + 1];
				if (key !== undefined && value !== undefined) responseHeaders.append(key, value);
			}
			const status = res.statusCode ?? 200;
			const nullBody = method === "HEAD" || status === 204 || status === 205 || status === 304;
			const body = nullBody ? null : (Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>);
			resolve(new Response(body, {
				status,
				statusText: res.statusMessage ?? "",
				headers: responseHeaders,
			}));
		});

		req.on("error", reject);

		const body = init?.body;
		if (body === undefined || body === null) {
			req.end();
		} else if (typeof body === "string") {
			req.end(body);
		} else if (body instanceof Uint8Array || Buffer.isBuffer(body)) {
			req.end(Buffer.from(body));
		} else if (body instanceof ArrayBuffer) {
			req.end(Buffer.from(body));
		} else {
			req.end(String(body));
		}
	});
}

function defaultProxyAwareFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
	const urlString = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
	const proxy = resolveProxyForUrl(urlString, process.env);
	const isBunRuntime = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";
	if (isBunRuntime) {
		if (proxy) {
			return fetch(input, { ...(init ?? {}), proxy } as RequestInit);
		}
		return fetch(input, init);
	}
	if (proxy) {
		try {
			const targetUrl = new URL(urlString);
			const proxyUrl = new URL(proxy);
			if (targetUrl.protocol === "http:" && proxyUrl.protocol === "http:") {
				return nodeHttpForwardProxyFetch(targetUrl, proxyUrl, init);
			}
		} catch {}
		const dispatcher = nodeProxyAgent(proxy);
		return undiciFetch(input as Parameters<typeof undiciFetch>[0], {
			...(init ?? {}),
			dispatcher,
		} as Parameters<typeof undiciFetch>[1]) as unknown as Promise<Response>;
	}
	return fetch(input, init);
}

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

/**
 * Read at most maxBytes from an error response, then cancel the remainder.
 *
 * Error bodies are diagnostic input, not model input: a hostile or broken proxy
 * must not be able to turn a non-2xx response into an unbounded memory read.
 * Cancelling the reader is intentional — once the diagnostic cap is hit there
 * is no value in draining the upstream body.
 */
async function readCappedErrorBody(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<string> {
	if (!body || maxBytes <= 0) return "";
	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			const remaining = maxBytes - total;
			if (value.byteLength >= remaining) {
				if (remaining > 0) chunks.push(value.subarray(0, remaining));
				total = maxBytes;
				try {
					await reader.cancel();
				} catch {
					// A failed cancel still leaves the bytes bounded; the socket/fetch
					// lifecycle is owned by the runtime response object.
				}
				break;
			}
			chunks.push(value);
			total += value.byteLength;
		}
	} finally {
		try {
			reader.releaseLock();
		} catch {}
	}
	const merged = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		merged.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder("utf-8").decode(merged);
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
		this.fetchImpl = options.fetch ?? (defaultProxyAwareFetch as FetchLike);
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
			const contentType = response.headers.get("content-type") ?? "";
			const isEventStream = contentType.includes("text/event-stream");
			if (isEventStream) linked.clearTimeout();

			if (response.ok) return responseWithLifecycle(response, () => linked.dispose());

			let bodyText = "";
			try {
				bodyText = await readCappedErrorBody(response.body ?? null, ERROR_BODY_READ_MAX_BYTES);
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
