import { Hono, type MiddlewareHandler } from "hono";
import { signUserJwt, verifyPassword, verifyUserJwt } from "./auth";
import { q, type UserRow } from "./db";
import { hostOnline, hostStatus } from "./host-ws";

type Env = { Variables: { userId: string } };

export const api = new Hono<Env>().basePath("/api");

api.post("/login", async (c) => {
	const body = (await c.req.json().catch(() => null)) as {
		name?: string;
		password?: string;
	} | null;
	if (!body?.name || !body?.password) {
		return c.json({ error: "请输入用户名和密码" }, 400);
	}
	const user = q.getUserByName.get(body.name) as UserRow | undefined;
	if (!user || !verifyPassword(body.password, user.pass_hash)) {
		return c.json({ error: "用户名或密码错误" }, 401);
	}
	const token = await signUserJwt({ id: user.id, name: user.name });
	return c.json({ token, name: user.name });
});

// 只挂在需要鉴权的路由上;auth-config / oauth/* 保持公开。
const requireAuth: MiddlewareHandler<Env> = async (c, next) => {
	const header = c.req.header("Authorization");
	const token = header?.startsWith("Bearer ")
		? header.slice(7)
		: c.req.query("token");
	const auth = token ? await verifyUserJwt(token) : null;
	if (!auth) return c.json({ error: "未登录或登录已过期" }, 401);
	c.set("userId", auth.sub);
	await next();
};

api.get("/me", requireAuth, (c) => c.json({ id: c.get("userId") }));

api.get("/hosts", requireAuth, (c) => {
	const rows = q.listHostsForUser.all(c.get("userId")) as Array<{
		id: string;
		name: string;
		agentsJson: string;
		lastSeenAt: number | null;
	}>;
	const hosts = rows.map((row) => ({
		id: row.id,
		name: row.name,
		online: hostOnline(row.id),
		status: hostOnline(row.id) ? hostStatus(row.id) : "offline",
		lastSeenAt: row.lastSeenAt,
		agents: JSON.parse(row.agentsJson ?? "[]"),
	}));
	return c.json({ hosts });
});
