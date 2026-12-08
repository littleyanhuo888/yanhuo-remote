// 桌面端(Electron)通过 preload 注入的最小 API;网页端不存在。
export {};

interface SquillaDesktopApi {
	getConfig?: () => Promise<{
		relayUrl: string;
		saved: boolean;
		envOverridden: boolean;
	}>;
	saveConfig?: (relayUrl: string) => Promise<{ ok: boolean; error?: string }>;
	revealConfig?: () => Promise<void>;
	relaunch?: () => Promise<void>;
	/** 系统浏览器 OAuth,返回中继 JWT;取消/超时返回 null。 */
	startOAuth?: () => Promise<string | null>;
}

declare global {
	interface Window {
		squillaDesktop?: SquillaDesktopApi;
	}
}
