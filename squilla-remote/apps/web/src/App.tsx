import { useEffect, useState } from "react";
import { clearToken, exchangeOAuthTicket, getToken } from "./api";
import { Login } from "./components/Login";
import { Shell } from "./components/Shell";

const ICON = `${import.meta.env.BASE_URL}icons/icon-192.png`;

// 中继回调失败时带的 oauth_error 错误码 → 人话
const OAUTH_ERRORS: Record<string, string> = {
	access_denied: "你取消了烟火社区授权",
	invalid_state: "登录状态已失效,请重试",
	token_failed: "换取登录凭证失败,请重试",
	userinfo_failed: "读取烟火社区账号信息失败,请重试",
	oauth_unreachable: "无法连接烟火社区,请检查网络后重试",
	oauth_not_configured: "烟火社区登录尚未配置",
};

export default function App() {
	const [token, setToken] = useState(getToken());
	const [oauthError, setOauthError] = useState<string | null>(null);
	const [exchanging, setExchanging] = useState(false);

	// OAuth 回调落地:/?oauth_ticket=… 换 JWT;/?oauth_error=… 展示原因
	useEffect(() => {
		const params = new URLSearchParams(location.search);
		const ticket = params.get("oauth_ticket");
		const error = params.get("oauth_error");
		if (!ticket && !error) return;
		history.replaceState(null, "", location.pathname + location.hash);
		if (error) {
			setOauthError(OAUTH_ERRORS[error] ?? `登录失败:${error}`);
			return;
		}
		setExchanging(true);
		exchangeOAuthTicket(ticket as string)
			.then(setToken)
			.catch((err) => setOauthError((err as Error).message))
			.finally(() => setExchanging(false));
	}, []);

	if (exchanging) {
		return (
			<div className="login-bg">
				<div className="login-aura login-aura-ember" aria-hidden="true" />
				<div className="login-aura login-aura-cyan" aria-hidden="true" />
				<div className="login-card login-boot">
					<img className="login-logo" src={ICON} alt="" />
					<div className="login-boot-label">
						<span className="braille" aria-hidden="true" />
						正在完成登录…
					</div>
				</div>
			</div>
		);
	}

	if (!token) return <Login onDone={setToken} oauthError={oauthError} />;

	return (
		<Shell
			token={token}
			onLogout={() => {
				clearToken();
				setToken(null);
			}}
		/>
	);
}
