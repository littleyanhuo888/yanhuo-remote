import type { AgentProfile, HostRow } from "../api";
import { ArrowUpIcon, PlugIcon } from "../components/icons";
import {
	Badge,
	BrailleSpinner,
	Card,
	CardDesc,
	CardTitle,
	ShimmerLabel,
	StatusDot,
} from "../components/ui";

const ICON = `${import.meta.env.BASE_URL}icons/icon-192.png`;

type AgentState = "working" | "ready";

function agentState(host: HostRow | undefined): AgentState {
	return host?.online && host.status === "busy" ? "working" : "ready";
}

function AgentBadge({
	agent,
	state,
}: {
	agent: AgentProfile;
	state: AgentState;
}) {
	const busy = state === "working";
	return (
		<span className={`agent-badge ${busy ? "is-working" : "is-ready"}`}>
			<StatusDot color={busy ? "var(--status-working)" : "var(--status-ready)"} />
			<span className="agent-name">{agent.name}</span>
			<span className="agent-state">{busy ? "working" : "waiting"}</span>
		</span>
	);
}

export function ChatView({
	host,
	error,
}: {
	host?: HostRow;
	error: string | null;
}) {
	const state = agentState(host);

	return (
		<div className="chat-view">
			<div className="pane">
				<div className="view">
					{error ? (
						<Card>
							<CardTitle>连接中继失败</CardTitle>
							<CardDesc>{error}</CardDesc>
						</Card>
					) : (
						<div className="welcome">
							<img className="welcome-icon" src={ICON} alt="" />
							<h2>手机端就绪</h2>
							<p>
								聊天功能将在 M1 上线:从手机直接发消息给电脑上的
								OpenSquilla,回复实时流式回显,会话自动同步到侧栏。
							</p>
							<Badge variant="outline" className="m1-tag">
								M1 · 聊天即将上线
							</Badge>
						</div>
					)}

					{host && (
						<Card className="host-card">
							<div className="host-card-head">
								<StatusDot
									color={
										!host.online
											? "var(--muted-foreground)"
											: host.status === "busy"
												? "var(--status-working)"
												: "var(--success)"
									}
								/>
								<b>{host.name}</b>
								<span className="host-status-text">
									<PlugIcon size={13} />
									{host.online ? `在线 · ${host.status}` : "离线"}
								</span>
							</div>
							<div className="agent-badges">
								{host.agents.length > 0 ? (
									host.agents.map((agent) => (
										<AgentBadge key={agent.id} agent={agent} state={state} />
									))
								) : (
									<span className="badge badge-outline">
										agent 档案将由 host-agent 在 M1 上报
									</span>
								)}
							</div>
							<div className="host-card-meta">
								最后心跳:
								<code>
									{host.lastSeenAt
										? new Date(host.lastSeenAt).toLocaleTimeString()
										: "—"}
								</code>
							</div>
						</Card>
					)}

					{/* 流式消息样式预览 —— 气泡 / assistant 全宽 / working 指示均为 M1 复用样式 */}
					<Card>
						<CardTitle>消息样式预览</CardTitle>
						<CardDesc>
							用户气泡右对齐、模型回复全宽流式输出,与桌面端观感一致。
						</CardDesc>
						<div className="chat-stream">
							<div className="msg user">
								<div className="msg-bubble">帮我看下 relay 最近的登录日志</div>
								<div className="msg-meta">
									<span className="msg-time">21:04</span>
								</div>
							</div>
							<div className="msg assistant">
								<div className="stream-header">
									<BrailleSpinner />
									<ShimmerLabel text="正在生成回复…" />
								</div>
							</div>
						</div>
					</Card>
				</div>
			</div>

			<div className="composer-wrap">
				<div className="composer">
					<textarea
						rows={1}
						placeholder="聊天将在 M1 上线 —— 消息将直发电脑上的 OpenSquilla"
						disabled
					/>
					<button
						type="button"
						className="composer-send"
						disabled
						aria-label="发送(M1 上线)"
						title="发送(M1 上线)"
					>
						<ArrowUpIcon size={16} />
					</button>
				</div>
				<div className="composer-hint">
					<kbd>Enter</kbd>
					<span>发送</span>
					<span>·</span>
					<span>Shift + Enter 换行</span>
				</div>
			</div>
		</div>
	);
}
