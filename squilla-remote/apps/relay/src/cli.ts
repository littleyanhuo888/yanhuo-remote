#!/usr/bin/env node
// relayctl —— relay 的运维 CLI。在服务器上运行:
//   node dist/cli.js user add <name> <password>
//   node dist/cli.js host pair <name>     → 打印 host-agent 用的 token(仅一次)
//   node dist/cli.js host list

import crypto from "node:crypto";
import { hashPassword, sha256Hex } from "./auth";
import { q } from "./db";

function usage(): never {
	console.log(`用法:
  node cli.js user add <name> <password>
  node cli.js host pair <name> [ownerUser]
  node cli.js host claim <hostId> <ownerUser>
  node cli.js host list`);
	process.exit(1);
}

const [cmd, sub, a, b] = process.argv.slice(2);

if (cmd === "user" && sub === "add") {
	const [name, password] = [a, b];
	if (!name || !password) usage();
	try {
		q.insertUser.run(crypto.randomUUID(), name, hashPassword(password), Date.now());
		console.log(`用户已创建: ${name}`);
	} catch (error) {
		console.error(`创建失败(用户名可能已存在): ${(error as Error).message}`);
		process.exit(1);
	}
} else if (cmd === "host" && sub === "pair") {
	const name = a ?? "unnamed-host";
	const ownerName = b;
	let ownerUserId: string | null = null;
	if (ownerName) {
		const owner = q.getUserByNamePublic.get(ownerName) as { id: string } | undefined;
		if (!owner) {
			console.error(`owner 用户不存在: ${ownerName}`);
			process.exit(1);
		}
		ownerUserId = owner.id;
	}
	const id = crypto.randomUUID();
	const token = crypto.randomBytes(24).toString("hex");
	q.insertHost.run(id, name, sha256Hex(token), ownerUserId, Date.now());
	console.log(JSON.stringify({ hostId: id, token }, null, 2));
	console.log("把上面这个 token 填入 host-agent 配置(仅显示这一次)。");
} else if (cmd === "host" && sub === "list") {
	for (const row of q.listHosts.all() as Array<{
		id: string;
		name: string;
		ownerUserId: string | null;
		lastSeenAt: number | null;
	}>) {
		const seen = row.lastSeenAt
			? new Date(row.lastSeenAt).toISOString()
			: "never";
		console.log(`${row.id}  ${row.name}  owner: ${row.ownerUserId ?? "(unclaimed)"}  last_seen: ${seen}`);
	}
} else if (cmd === "host" && sub === "claim") {
	const [hostId, ownerName] = [a, b];
	if (!hostId || !ownerName) usage();
	const owner = q.getUserByNamePublic.get(ownerName) as { id: string } | undefined;
	if (!owner) {
		console.error(`owner 用户不存在: ${ownerName}`);
		process.exit(1);
	}
	q.claimHost.run(owner.id, hostId);
	console.log(`主机 ${hostId} 已绑定给 ${ownerName}`);
} else {
	usage();
}
