import type { HostRow } from "../api";
import { Badge, Card, CardDesc, CardTitle } from "../components/ui";

// 近 14 天的假形状,仅作占位骨架 —— M2 接 opensquilla cost --json。
const BARS = [3, 6, 4, 9, 12, 7, 5, 10, 14, 8, 11, 6, 13, 9].map(
	(v) => `${v * 6}%`,
);

const AGENT_ROWS = [
	{ name: "codex", hint: "GPT-5 Codex" },
	{ name: "claude", hint: "Sonnet 4.5" },
	{ name: "zcode", hint: "GLM-4.7" },
];

export function CostView({ host }: { host?: HostRow }) {
	const agentCount = host?.agents.length ?? 0;
	return (
		<div className="pane">
			<div className="view">
				<div className="view-header">
					<h2>成本</h2>
					<p>聚合电脑上各 agent 的 token 开销与费用,M2 上线。</p>
				</div>

				<div className="stat-grid">
					<div className="stat-card">
						<span className="stat-label">本月支出</span>
						<span className="stat-value">¥ —</span>
						<span className="stat-hint">等待 M2 数据源</span>
					</div>
					<div className="stat-card">
						<span className="stat-label">今日 token</span>
						<span className="stat-value">—</span>
						<span className="stat-hint">in / out 合计</span>
					</div>
					<div className="stat-card">
						<span className="stat-label">活跃 agent</span>
						<span className="stat-value">
							{agentCount > 0 ? agentCount : "—"}
						</span>
						<span className="stat-hint">
							{agentCount > 0 && host
								? host.agents.map((a) => a.name).join(" / ")
								: "M1 由 host-agent 上报"}
						</span>
					</div>
				</div>

				<Card>
					<CardTitle>近 14 天趋势</CardTitle>
					<CardDesc>每日费用占位骨架,接入后渲染真实序列。</CardDesc>
					<div className="cost-bars" aria-hidden="true">
						{BARS.map((height, i) => (
							<span key={i} className="bar" style={{ height }} />
						))}
					</div>
				</Card>

				<Card>
					<CardTitle>按 agent 分组</CardTitle>
					<CardDesc>各档案的费用与调用量拆分。</CardDesc>
					<div className="cost-rows">
						{AGENT_ROWS.map((row) => (
							<div key={row.name} className="cost-row">
								<span className="badge badge-secondary">
									{row.name}
								</span>
								<span className="cost-agent">{row.hint}</span>
								<span className="cost-val">¥ —.——</span>
							</div>
						))}
					</div>
					<Badge variant="warning" style={{ alignSelf: "flex-start" }}>
						数据将在 M2 上线
					</Badge>
				</Card>
			</div>
		</div>
	);
}
