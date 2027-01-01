package control

import (
	"context"
	"database/sql"
)

// migrateChatHistory does not duplicate the authoritative bot journal. The
// chatHistory procedures project agent_sessions, agent_turns, and
// agent_session_events on demand; these indexes make that projection and its
// cursor scans deterministic at self-hosted scale.
func migrateChatHistory(ctx context.Context, db *sql.DB) error {
	statements := []string{
		`CREATE INDEX IF NOT EXISTS idx_agent_sessions_org_activity ON agent_sessions(organization_id,last_activity_at DESC)`,
		`CREATE INDEX IF NOT EXISTS idx_agent_sessions_agent ON agent_sessions(agent_id,last_activity_at DESC)`,
		`CREATE INDEX IF NOT EXISTS idx_agent_turns_org_session_created ON agent_turns(organization_id,session_id,created_at)`,
		`CREATE INDEX IF NOT EXISTS idx_agent_session_events_epoch_ts ON agent_session_events(session_id,epoch,ts)`,
		// Cloud chat-history projection. These rows are not the bot's
		// agent_sessions journal: they are the upstream cloud copy pushed by a
		// cloud box in fold-and-upsert form.
		`CREATE TABLE IF NOT EXISTS cloud_workspaces(
			id TEXT PRIMARY KEY,
			organization_id TEXT NOT NULL,
			created_at INTEGER NOT NULL
		)`,
		`CREATE INDEX IF NOT EXISTS idx_cloud_workspaces_org ON cloud_workspaces(organization_id)`,
		`CREATE TABLE IF NOT EXISTS chat_sessions(
			id TEXT PRIMARY KEY,
			organization_id TEXT NOT NULL,
			created_by TEXT NOT NULL,
			workspace_id TEXT,
			v2_workspace_id TEXT,
			title TEXT,
			harness TEXT,
			harness_session_id TEXT,
			epoch TEXT,
			last_seq INTEGER,
			status TEXT,
			last_active_at INTEGER NOT NULL,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		)`,
		`CREATE INDEX IF NOT EXISTS idx_chat_sessions_org ON chat_sessions(organization_id,v2_workspace_id,last_active_at DESC)`,
		`CREATE INDEX IF NOT EXISTS idx_chat_sessions_created_by ON chat_sessions(created_by,last_active_at DESC)`,
		`CREATE TABLE IF NOT EXISTS chat_items(
			session_id TEXT NOT NULL,
			item_id TEXT NOT NULL,
			organization_id TEXT NOT NULL,
			created_by TEXT NOT NULL,
			turn_id TEXT NOT NULL,
			kind TEXT NOT NULL,
			seq INTEGER NOT NULL,
			first_seq INTEGER NOT NULL,
			epoch TEXT NOT NULL,
			started_at INTEGER,
			body TEXT NOT NULL,
			search_text TEXT NOT NULL DEFAULT '',
			updated_at INTEGER NOT NULL,
			PRIMARY KEY(session_id,item_id)
		)`,
		`CREATE INDEX IF NOT EXISTS idx_chat_items_session_first_seq ON chat_items(session_id,first_seq)`,
		`CREATE INDEX IF NOT EXISTS idx_chat_items_created_by ON chat_items(created_by,organization_id)`,
		`CREATE TABLE IF NOT EXISTS chat_turns(
			session_id TEXT NOT NULL,
			turn_id TEXT NOT NULL,
			seq INTEGER NOT NULL,
			first_seq INTEGER NOT NULL,
			epoch TEXT NOT NULL,
			status TEXT NOT NULL,
			body TEXT NOT NULL,
			started_at INTEGER,
			completed_at INTEGER,
			usage TEXT,
			updated_at INTEGER NOT NULL,
			PRIMARY KEY(session_id,turn_id)
		)`,
		`CREATE INDEX IF NOT EXISTS idx_chat_turns_session_first_seq ON chat_turns(session_id,first_seq)`,
	}
	for _, statement := range statements {
		if _, err := db.ExecContext(ctx, statement); err != nil {
			return err
		}
	}
	return nil
}
