import type { HostRow } from "../api";
import { LogOutIcon } from "../components/icons";
import { Badge, Button, Card, CardTitle } from "../components/ui";

export function SettingsView({
	host,
	onLogout,
}: {
	host?: HostRow;
	onLogout: () => void;
}) {
	return (
		<div className="pane">
			<div className="view">
				<div className="view-header">
					<h2>设置</h2>
					<p>连接状态与账号信息,更多选项随 M1 / M2 逐步开放。</p>
				</div>

				<Card>
					<CardTitle>连接</CardTitle>
					<div className="settings-rows">
						<div className="settings-row">
							<div>
								<div className="row-label">中继地址</div>
								<div className="row-desc">API 请求直连此地址</div>
							</div>
							<code>{location.origin}</code>
						</div>
						<div className="settings-row">
							<div>
								<div className="row-label">当前主机</div>
								<div className="row-desc">host-agent 注册状态</div>
							</div>
							<code>
								{host
									? `${host.name} · ${host.online ? "在线" : "离线"}`
									: "未注册"}
							</code>
						</div>
						<div className="settings-row">
							<div>
								<div className="row-label">agent 档案</div>
								<div className="row-desc">M1 起由 host-agent 上报</div>
							</div>
							<code>
								{host && host.agents.length > 0
									? host.agents.map((a) => a.name).join("、")
									: "暂无"}
							</code>
						</div>
					</div>
				</Card>

				<Card>
					<CardTitle>关于</CardTitle>
					<div className="settings-rows">
						<div className="settings-row">
							<div>
								<div className="row-label">版本</div>
							</div>
							<code>M0 · relay / agent 0.1.0</code>
						</div>
						<div className="settings-row">
							<div>
								<div className="row-label">界面主题</div>
								<div className="row-desc">Paradev ember 深色</div>
							</div>
							<Badge variant="outline">dark</Badge>
						</div>
						<div className="settings-row">
							<div>
								<div className="row-label">离线支持</div>
								<div className="row-desc">外壳由 Service Worker 缓存</div>
							</div>
							<Badge variant="success">已启用</Badge>
						</div>
					</div>
				</Card>

				<Card className="settings-danger">
					<CardTitle>账号</CardTitle>
					<Button
						variant="destructive"
						size="md"
						onClick={onLogout}
						style={{ alignSelf: "flex-start" }}
					>
						<LogOutIcon size={15} />
						退出登录
					</Button>
				</Card>
			</div>
		</div>
	);
}
