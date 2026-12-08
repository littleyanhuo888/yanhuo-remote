import { useEffect, useState, type FormEvent } from "react";
import {
	fetchAuthConfig,
	login,
	startYanhuoOAuth,
	storeToken,
} from "../api";
import { CircleAlertIcon } from "./icons";
import { Button } from "./ui";

const ICON = `${import.meta.env.BASE_URL}icons/icon-192.png`;

function FlameIcon({ size = 18 }: { size?: number }) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="2"
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
		>
			<path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3 1.072-2.143 2.5-3.5 4.5-4.5 0 2 1.5 3.5 2.5 4.5 1.5 1.5 2 3 2 5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z" />
		</svg>
	);
}

export function Login({
	onDone,
	oauthError,
}: {
	onDone: (token: string) => void;
	oauthError?: string | null;
}) {
	const [oauthAvailable, setOauthAvailable] = useState<boolean | null>(null);
	const [oauthBusy, setOauthBusy] = useState(false);
	const [showPassword, setShowPassword] = useState(false);
	const [name, setName] = useState("");
	const [password, setPassword] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);

	useEffect(() => {
		fetchAuthConfig()
			.then((config) => {
				setOauthAvailable(config.yanhuoOAuth);
				// 没配 OAuth 时直接把密码表单展开,别让人多点一次
				if (!config.yanhuoOAuth) setShowPassword(true);
			})
			.catch(() => {
				setOauthAvailable(false);
				setShowPassword(true);
			});
	}, []);

	const submit = async (e: FormEvent) => {
		e.preventDefault();
		if (busy || !name || !password) return;
		setBusy(true);
		setError(null);
		try {
			onDone(await login(name, password));
		} catch (err) {
			setError((err as Error).message);
		} finally {
			setBusy(false);
		}
	};

	const shownError = error ?? oauthError ?? null;

	return (
		<div className="login-bg">
			<div className="login-aura login-aura-ember" aria-hidden="true" />
			<div className="login-aura login-aura-cyan" aria-hidden="true" />
			<div className="login-noise" aria-hidden="true" />

			<div className="login-card">
				<div className="login-brand">
					<img className="login-logo" src={ICON} alt="" />
					<h1>欢迎回来</h1>
					<p className="login-sub">登录以连接你的 OpenSquilla 工作台</p>
				</div>

				{shownError && (
					<div className="login-error" role="alert">
						<CircleAlertIcon size={15} />
						<span>{shownError}</span>
					</div>
				)}

				{oauthAvailable !== false && (
					<button
						type="button"
						className="login-oauth"
						disabled={oauthBusy || oauthAvailable === null}
						onClick={async () => {
							setOauthBusy(true);
							// 桌面端:走主进程的「系统浏览器 + loopback 回调」流程
							const desktop = window.squillaDesktop;
							if (desktop?.startOAuth) {
								try {
									const token = await desktop.startOAuth();
									if (token) {
										storeToken(token);
										onDone(token);
										return;
									}
									setError("登录未完成,请重试");
								} catch (err) {
									setError((err as Error).message);
								} finally {
									setOauthBusy(false);
								}
								return;
							}
							// 网页/手机:整页跳转,由中继回调后落回本站
							startYanhuoOAuth("/");
						}}
					>
						<FlameIcon size={19} />
						<span>{oauthBusy ? "正在跳转…" : "使用烟火社区账号登录"}</span>
					</button>
				)}

				{oauthAvailable !== false && (
					<div className="login-divider">
						<span>或</span>
					</div>
				)}

				{showPassword ? (
					<form className="login-fields" onSubmit={submit}>
						<div>
							<label className="login-label" htmlFor="login-name">
								用户名
							</label>
							<input
								id="login-name"
								className="input"
								placeholder="name"
								value={name}
								onChange={(e) => setName(e.target.value)}
								autoComplete="username"
								autoFocus
							/>
						</div>
						<div>
							<label className="login-label" htmlFor="login-password">
								密码
							</label>
							<input
								id="login-password"
								className="input"
								type="password"
								placeholder="••••••••"
								value={password}
								onChange={(e) => setPassword(e.target.value)}
								autoComplete="current-password"
							/>
						</div>
						<Button type="submit" size="md" disabled={busy || !name || !password}>
							{busy ? "登录中…" : "登录"}
						</Button>
					</form>
				) : (
					<button
						type="button"
						className="login-link-btn"
						onClick={() => setShowPassword(true)}
					>
						使用管理员密码登录
					</button>
				)}

				<p className="login-foot">私人中继 · 凭证不落第三方</p>
			</div>
		</div>
	);
}
