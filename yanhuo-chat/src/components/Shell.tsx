import { useCallback, useEffect, useRef, useState } from "react";
import {
	ICON,
	api,
	type Health,
	type ModelRow,
	type SessionRow,
} from "../api";
import {
	CoinsIcon,
	MessageSquareIcon,
	PanelLeftIcon,
	Settings2Icon,
	SquarePenIcon,
} from "./icons";
import { StatusDot } from "./ui";
import { ChatView } from "../views/ChatView";
import { CostView } from "../views/CostView";
import { SettingsView } from "../views/SettingsView";

type View = "chat" | "cost" | "settings";

const NAV: Array<{ id: View; label: string; icon: typeof MessageSquareIcon }> = [
	{ id: "chat", label: "会话", icon: MessageSquareIcon },
	{ id: "cost", label: "成本", icon: CoinsIcon },
	{ id: "settings", label: "设置", icon: Settings2Icon },
];

function groupByDay(rows: SessionRow[]): Array<[string, SessionRow[]]> {
	const today = new Date();
	const startOfToday = new Date(
		today.getFullYear(),
		today.getMonth(),
		today.getDate(),
	).getTime();
	const groups = new Map<string, SessionRow[]>();
	const order: string[] = ["今天", "昨天", "更早"];
	for (const row of rows) {
		const label =
			row.updated_at >= startOfToday
				? "今天"
				: row.updated_at >= startOfToday - 86_400_000
					? "昨天"
					: "更早";
		const list = groups.get(label) ?? [];
		list.push(row);
		groups.set(label, list);
	}
	return order.filter((k) => groups.has(k)).map((k) => [k, groups.get(k)!]);
}

export function Shell() {
	const [view, setView] = useState<View>(() => {
		const hash = location.hash.replace("#", "");
		return hash === "cost" || hash === "settings" ? hash : "chat";
	});
	const [navOpen, setNavOpen] = useState(false);
	const [sessions, setSessions] = useState<SessionRow[]>([]);
	const [models, setModels] = useState<ModelRow[]>([]);
	const [model, setModel] = useState("");
	const [sessionId, setSessionId] = useState<string | null>(
		() => new URLSearchParams(location.search).get("s"),
	);
	const [health, setHealth] = useState<Health | null>(null);
	const [error, setError] = useState<string | null>(null);
	// 深链进入时,等会话列表到达后只应用一次该会话的模型
	const appliedDeepLink = useRef(false);

	const loadSessions = useCallback(async () => {
		try {
			const data = await api.sessions();
			setSessions(data.sessions);
			setError(null);
		} catch (err) {
			setError((err as Error).message);
		}
	}, []);

	useEffect(() => {
		api
			.models()
			.then((data) => {
				setModels(data.models);
				setModel((current) => current || data.models[0]?.id || "");
			})
			.catch((err) => setError((err as Error).message));
		void loadSessions();
		const timer = setInterval(() => {
			api.health().then(setHealth).catch(() => setHealth(null));
		}, 15_000);
		api.health().then(setHealth).catch(() => setHealth(null));
		return () => clearInterval(timer);
	}, [loadSessions]);

	useEffect(() => {
		if (appliedDeepLink.current || !sessionId) return;
		const row = sessions.find((item) => item.id === sessionId);
		if (!row?.model) return;
		appliedDeepLink.current = true;
		setModel(row.model);
	}, [sessions, sessionId]);

	// 深链 /?s=<id> 与地址栏同步
	const goto = (next: View) => {
		setView(next);
		setNavOpen(false);
		window.history.replaceState(null, "", location.pathname + location.search + (next === "chat" ? "" : `#${next}`));
	};

	const openSession = (id: string | null) => {
		appliedDeepLink.current = true;
		const row = id ? sessions.find((item) => item.id === id) : undefined;
		if (row?.model) setModel(row.model);
		setSessionId(id);
		setView("chat");
		setNavOpen(false);
		window.history.replaceState(null, "", id ? `?s=${id}` : location.pathname);
	};

	const removeSession = async (id: string) => {
		await api.deleteSession(id);
		if (id === sessionId) openSession(null);
		void loadSessions();
	};

	const grouped = groupByDay(sessions);
	const online = health?.host.online ?? false;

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
				<span className="top-title">烟火Remote</span>

				<div className={`host-pill is-${online ? "online" : "offline"}`}>
					<StatusDot
						color={online ? "var(--success)" : "var(--destructive)"}
						ping={online}
					/>
					<span className="host-name">{health?.host.name ?? "本机"}</span>
					<span className="host-status">{online ? "在线" : "离线"}</span>
				</div>
			</header>

			<div className="body">
				<aside className={`sidebar ${navOpen ? "open" : ""}`}>
					<button
						type="button"
						className="new-session-btn"
						onClick={() => openSession(null)}
					>
						<SquarePenIcon size={15} />
						新会话
					</button>

					<div className="sessions">
						{grouped.length === 0 && (
							<div className="sessions-empty">
								<div className="empty-icon">
									<MessageSquareIcon size={16} />
								</div>
								暂无会话
								<span>发过消息后会按日期分组出现在这里</span>
							</div>
						)}
						{grouped.map(([label, rows]) => (
							<div key={label}>
								<div className="sidebar-section-label">{label}</div>
								{rows.map((row) => (
									<div
										key={row.id}
										className={`session-row ${row.id === sessionId ? "active" : ""}`}
										onClick={() => openSession(row.id)}
									>
										<MessageSquareIcon size={14} />
										<span className="session-title">{row.title}</span>
										<button
											type="button"
											className="session-del"
											aria-label="删除会话"
											onClick={(event) => {
												event.stopPropagation();
												void removeSession(row.id);
											}}
										>
											×
										</button>
									</div>
								))}
							</div>
						))}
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
					{view === "chat" && (
						<ChatView
							sessionId={sessionId}
							sessions={sessions}
							models={models}
							model={model}
							setModel={setModel}
							onOpenSession={openSession}
							onSessionsChanged={loadSessions}
							error={error}
						/>
					)}
					{view === "cost" && <CostView />}
					{view === "settings" && <SettingsView health={health} models={models} />}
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
