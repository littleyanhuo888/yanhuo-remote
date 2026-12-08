import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { api } from "./api";
import { BIND, PORT, STATIC_DIR } from "./env";
import { handleHostUpgrade } from "./host-ws";
import { oauth } from "./oauth";
import { staticHandler } from "./static";

const app = new Hono();

app.get("/healthz", (c) =>
	c.json({ ok: true, service: "squilla-relay", proto: 1 }),
);
app.route("/", api);
app.route("/", oauth);
if (STATIC_DIR) {
	app.get("*", (c) => staticHandler(c));
}

const server = serve({ fetch: app.fetch, hostname: BIND, port: PORT });

// WebSocket 升级独立于 Hono:按路径分流到控制通道,其余一律 404。
server.on("upgrade", (req, socket, head) => {
	const { pathname } = new URL(req.url ?? "/", "http://localhost");
	if (pathname === "/ws/host") {
		handleHostUpgrade(req, socket, head);
		return;
	}
	socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
	socket.destroy();
});

console.log(
	`[relay] listening on http://${BIND}:${PORT} (static: ${STATIC_DIR ?? "off"})`,
);
