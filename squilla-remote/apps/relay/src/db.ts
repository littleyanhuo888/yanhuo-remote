import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DATA_DIR } from "./env";

export const db = new DatabaseSync(path.join(DATA_DIR, "squilla.db"));

db.exec(`
CREATE TABLE IF NOT EXISTS users (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL UNIQUE,
	pass_hash TEXT NOT NULL,
	created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS hosts (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	token_hash TEXT NOT NULL UNIQUE,
	agents_json TEXT NOT NULL DEFAULT '[]',
	status TEXT NOT NULL DEFAULT 'idle',
	owner_user_id TEXT,
	last_seen_at INTEGER,
	created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
	id TEXT PRIMARY KEY,
	host_id TEXT NOT NULL,
	agent_id TEXT NOT NULL DEFAULT 'main',
	title TEXT NOT NULL,
	last_seq INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	session_id TEXT NOT NULL,
	seq INTEGER NOT NULL,
	role TEXT NOT NULL,
	content TEXT NOT NULL,
	status TEXT NOT NULL DEFAULT 'done',
	created_at INTEGER NOT NULL,
	UNIQUE(session_id, seq)
);
CREATE TABLE IF NOT EXISTS cost_snapshots (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	host_id TEXT NOT NULL,
	data TEXT NOT NULL,
	taken_at INTEGER NOT NULL
);
`);

try {
	db.exec("ALTER TABLE hosts ADD COLUMN owner_user_id TEXT");
} catch {
	// Existing databases already migrated.
}

export interface UserRow {
	id: string;
	name: string;
	pass_hash: string;
}

export interface HostRow {
	id: string;
	name: string;
	token_hash: string;
	agentsJson: string;
	status: string;
	lastSeenAt: number | null;
}

export const q = {
	getUserByName: db.prepare("SELECT * FROM users WHERE name = ?"),
	getUserById: db.prepare("SELECT * FROM users WHERE id = ?"),
	insertUser: db.prepare(
		"INSERT INTO users (id, name, pass_hash, created_at) VALUES (?, ?, ?, ?)",
	),
	listHosts: db.prepare(
		"SELECT id, name, token_hash, agents_json AS agentsJson, status, owner_user_id AS ownerUserId, last_seen_at AS lastSeenAt FROM hosts ORDER BY created_at",
	),
	listHostsForUser: db.prepare(
		"SELECT id, name, token_hash, agents_json AS agentsJson, status, owner_user_id AS ownerUserId, last_seen_at AS lastSeenAt FROM hosts WHERE owner_user_id = ? ORDER BY created_at",
	),
	getHostByTokenHash: db.prepare("SELECT * FROM hosts WHERE token_hash = ?"),
	insertHost: db.prepare(
		"INSERT INTO hosts (id, name, token_hash, owner_user_id, created_at) VALUES (?, ?, ?, ?, ?)",
	),
	claimHost: db.prepare("UPDATE hosts SET owner_user_id = ? WHERE id = ?"),
	getUserByNamePublic: db.prepare("SELECT id, name FROM users WHERE name = ?"),
	touchHost: db.prepare(
		"UPDATE hosts SET last_seen_at = ?, status = ? WHERE id = ?",
	),
	updateHostMeta: db.prepare(
		"UPDATE hosts SET name = ?, agents_json = ? WHERE id = ?",
	),
};
