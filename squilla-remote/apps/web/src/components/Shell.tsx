import { useCallback, useEffect, useState } from "react";
import { fetchHosts, type HostRow } from "../api";
import {
	CoinsIcon,
	LogOutIcon,
	MessageSquareIcon,
	PanelLeftIcon,
	Settings2Icon,
	SquarePenIcon,
} from "./icons";
import { StatusDot } from "./ui";
import { ChatView } from "../views/ChatView";
import { CostView } from "../views/CostView";
import { SettingsView } from "../views/SettingsView";

const ICON = `${import.meta.env.BASE_URL}icons/icon-192.png`;

type View = "chat" | "cost" | "settings";

const NAV: Array<{ id: View; label: string; icon: typeof MessageSquareIcon }> = [
	{ id: "chat", label: "会话", icon: MessageSquareIcon },
	{ id: "cost", label: "成本", icon: CoinsIcon },
	{ id: "settings", label: "设置", icon: Settings2Icon },
];

type HostPillState = "online" | "busy" | "offline";

function hostPillState(host: HostRow | undefined): {
	state: HostPillState;
	label: string;
	color: string;
	ping: boolean;
} {
	if (!host) {
		return { state: "offline", label: "未注册主机", color: "var(--muted-foreground)", ping: false };
	}
	if (!host.online) {
		return { state: "offline", label: "电脑不在线", color: "var(--destructive)", ping: false };
	}
	if (host.status === "busy") {
		return { state: "busy", label: "工作中", color: "var(--status-working)", ping: false };
	}
	return { state: "online", label: "在线", color: "var(--success)", ping: false };
}

export function Shell({
	token,
	onLogout,
}: {
	token: string;
	onLogout: () => void;
}) {
	const [hosts, setHosts] = useState<HostRow[]>([]);
	const [error, setError] = useState<string | null>(null);
	const [view, setView] = useState<View>("chat");
	const [navOpen, setNavOpen] = useState(false);

	const refresh = useCallback(async () => {
		try {
			setHosts((await fetchHosts(token)).hosts);
			setError(null);
		} catch (err) {
			setError((err as Error).message);
		}
	}, [token]);

	useEffect(() => {
		void refresh();
		const timer = setInterval(refresh, 5_000);
		return () => clearInterval(timer);
	}, [refresh]);

	const host = hosts[0];
	const pill = hostPillState(host);

	const goto = (next: View) => {
		setView(next);
		setNavOpen(false);
	};

	return (
		<div className="app">
			<header className="topbar">
				<button
					type="button"
					className="btn btn-ghost btn-icon-sm nav-toggle"
					onClick={() => setNavOpen(!navOpen)}
					aria-label={navOpen ? "关闭菜单" : "打开菜单"}
					aria-expanded={navOpen}
				>
					<PanelLeftIcon size={16} />
				</button>
				<img className="top-logo" src={ICON} alt="" />
				<span className="top-title">SquillaRemote</span>

				<div className={`host-pill is-${pill.state}`}>
					<StatusDot color={pill.color} ping={pill.ping} />
					<span className="host-name">{host?.name ?? "Squilla"}</span>
					<span className="host-status">{pill.label}</span>
				</div>

				<button
					type="button"
					className="btn btn-ghost btn-icon-sm"
					onClick={onLogout}
					aria-label="退出登录"
					title="退出登录"
				>
					<LogOutIcon size={16} />
				</button>
			</header>

			<div className="body">
				<aside className={`sidebar ${navOpen ? "open" : ""}`}>
					<button
						type="button"
						className="new-session-btn"
						disabled
						title="聊天功能将在 M1 上线"
					>
						<SquarePenIcon size={15} />
						新会话
						<kbd className="kbd-hint">M1</kbd>
					</button>

					<div className="sessions">
						<div className="sidebar-section-label">今天</div>
						<div className="sessions-empty">
							<div className="empty-icon">
								<MessageSquareIcon size={16} />
							</div>
							暂无会话
							<span>M1 上线后,发过的消息会按日期分组出现在这里</span>
						</div>
					</div>

					<nav className="side-nav" aria-label="主导航">
						{NAV.map(({ id, label, icon: NavIcon }) => (
							<button
								key={id}
								type="button"
								className={`session-row ${view === id ? "active" : ""}`}
								onClick={() => goto(id)}
								aria-current={view === id ? "page" : undefined}
							>
								<NavIcon size={15} />
								<span className="session-title">{label}</span>
								{view === id && <StatusDot color="var(--success)" />}
							</button>
						))}
					</nav>
				</aside>

				<main className="main">
					{view === "chat" && <ChatView host={host} error={error} />}
					{view === "cost" && <CostView host={host} />}
					{view === "settings" && <SettingsView host={host} onLogout={onLogout} />}
				</main>
			</div>

			{navOpen && (
				<div
					className="backdrop"
					onClick={() => setNavOpen(false)}
					aria-hidden="true"
				/>
			)}
		</div>
	);
}
