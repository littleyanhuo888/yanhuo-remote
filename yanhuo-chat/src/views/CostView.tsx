import { useEffect, useState } from "react";
import { api, type UsageSummary } from "../api";
import { CircleAlertIcon } from "../components/icons";
import { Card, CardDesc, CardTitle } from "../components/ui";

function fmt(value: number): string {
	return value.toLocaleString("zh-CN");
}

export function CostView() {
	const [data, setData] = useState<UsageSummary | null>(null);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		api
			.usage()
			.then(setData)
			.catch((err) => setError((err as Error).message));
	}, []);

	if (error) {
		return (
			<div className="pane">
				<div className="view">
					<Card>
						<CardTitle>
							<CircleAlertIcon size={14} /> 读取用量失败
						</CardTitle>
						<CardDesc>{error}</CardDesc>
					</Card>
				</div>
			</div>
		);
	}

	if (!data) {
		return (
			<div className="pane">
				<div className="view">
					<Card>
						<CardTitle>正在读取用量…</CardTitle>
						<CardDesc>统计来自这台电脑上真实发生的模型调用。</CardDesc>
					</Card>
				</div>
			</div>
		);
	}

	const max = Math.max(...data.days.map((day) => day.total), 1);

	return (
		<div className="pane">
			<div className="view">
				<div className="view-header">
					<h2>成本</h2>
					<p>只统计经这台电脑发出的调用,数据留在本地 SQLite。</p>
				</div>

				<div className="stat-grid">
					<div className="stat-card">
						<span className="stat-label">今日 token</span>
						<span className="stat-value">{fmt(data.today.total)}</span>
						<span className="stat-hint">
							输入 {fmt(data.today.prompt)} / 输出 {fmt(data.today.completion)}
						</span>
					</div>
					<div className="stat-card">
						<span className="stat-label">本月 token</span>
						<span className="stat-value">{fmt(data.month.total)}</span>
						<span className="stat-hint">{fmt(data.month.requests)} 次请求</span>
					</div>
					<div className="stat-card">
						<span className="stat-label">会话</span>
						<span className="stat-value">{fmt(data.sessions)}</span>
						<span className="stat-hint">本地保存的对话数</span>
					</div>
				</div>

				<Card>
					<CardTitle>近 14 天</CardTitle>
					<CardDesc>按天的 token 总量(输入 + 输出)。</CardDesc>
					<div className="cost-bars">
						{data.days.map((day) => (
							<span
								key={day.date}
								className="bar"
								style={{
									height: `${Math.max((day.total / max) * 100, 2)}%`,
								}}
								title={`${day.date}: ${fmt(day.total)} token`}
							/>
						))}
					</div>
				</Card>

				<Card>
					<CardTitle>按模型</CardTitle>
					<CardDesc>前缀是 provider,后面是模型名。</CardDesc>
					<div className="settings-rows">
						{data.models.length === 0 && (
							<div className="settings-row">
								<div>
									<div className="row-label">还没有调用记录</div>
									<div className="row-desc">发一条消息后这里会出现统计</div>
								</div>
							</div>
						)}
						{data.models.map((row) => (
							<div key={row.model} className="settings-row">
								<div>
									<div className="row-label">{row.model.replace(/^[^:]*::/, "")}</div>
									<div className="row-desc">
										{row.model.split("::")[0]} · {fmt(row.requests)} 次请求
									</div>
								</div>
								<code>{fmt(row.total)}</code>
							</div>
						))}
					</div>
				</Card>
			</div>
		</div>
	);
}
