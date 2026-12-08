import { useEffect, useState } from "react";
import {
	PREFIX,
	api,
	type Health,
	type ModelRow,
	type ProviderRow,
} from "../api";
import { Badge, Card, CardDesc, CardTitle } from "../components/ui";

export function SettingsView({
	health,
	models,
}: {
	health: Health | null;
	models: ModelRow[];
}) {
	const [providers, setProviders] = useState<ProviderRow[]>([]);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		api
			.config()
			.then((data) => setProviders(data.providers))
			.catch((err) => setError((err as Error).message));
	}, []);

	const countOf = (providerId: string) =>
		models.filter((item) => item.provider === providerId).length;

	return (
		<div className="pane">
			<div className="view">
				<div className="view-header">
					<h2>设置</h2>
					<p>连接状态、模型服务与本地数据,全部在这台电脑上。</p>
				</div>

				<Card>
					<CardTitle>连接</CardTitle>
					<div className="settings-rows">
						<div className="settings-row">
							<div>
								<div className="row-label">当前地址</div>
								<div className="row-desc">
									{PREFIX ? "经反向隧道访问" : "本机直连"}
								</div>
							</div>
							<code>{location.origin + (PREFIX || "/")}</code>
						</div>
						<div className="settings-row">
							<div>
								<div className="row-label">主机</div>
								<div className="row-desc">运行烟火Remote 的电脑</div>
							</div>
							<code>
								{health
									? `${health.host.name} · ${health.host.online ? "在线" : "离线"}`
									: "读取中"}
							</code>
						</div>
						<div className="settings-row">
							<div>
								<div className="row-label">版本</div>
								<div className="row-desc">后端 / 手机端同源</div>
							</div>
							<code>{health?.version ?? "0.2.0"}</code>
						</div>
					</div>
				</Card>

				<Card>
					<CardTitle>模型服务</CardTitle>
					<CardDesc>
						来自 ~/.yanhuo/providers.json;没有就用旧的 llm.json。
					</CardDesc>
					<div className="settings-rows">
						{error && (
							<div className="settings-row">
								<div>
									<div className="row-label">读取失败</div>
									<div className="row-desc">{error}</div>
								</div>
							</div>
						)}
						{providers.map((provider) => (
							<div key={provider.id} className="settings-row">
								<div>
									<div className="row-label">{provider.label}</div>
									<div className="row-desc">
										{countOf(provider.id)} 个模型 · {provider.id}
									</div>
								</div>
								<Badge variant={provider.hasKey ? "success" : "destructive"}>
									{provider.hasKey ? "已配置" : "缺 Key"}
								</Badge>
							</div>
						))}
						{providers.length === 0 && !error && (
							<div className="settings-row">
								<div>
									<div className="row-label">没有可用的 provider</div>
									<div className="row-desc">检查 ~/.yanhuo/llm.json</div>
								</div>
							</div>
						)}
					</div>
				</Card>

				<Card>
					<CardTitle>隐私</CardTitle>
					<div className="settings-rows">
						<div className="settings-row">
							<div>
								<div className="row-label">会话与用量</div>
								<div className="row-desc">存在电脑本机 data/chat.db</div>
							</div>
							<Badge variant="outline">仅本地</Badge>
						</div>
						<div className="settings-row">
							<div>
								<div className="row-label">模型调用</div>
								<div className="row-desc">直连你配置的 provider</div>
							</div>
							<Badge variant="outline">不经第三方</Badge>
						</div>
					</div>
				</Card>
			</div>
		</div>
	);
}
