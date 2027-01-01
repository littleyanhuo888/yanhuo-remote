package control

import (
	"context"
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/x509"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/google/uuid"
	_ "modernc.org/sqlite"
)

const (
	defaultUserEmail         = "admin@local.test"
	defaultUserName          = "Local Admin"
	adminPasswordEnv         = "YH_CONTROLD_ADMIN_PASSWORD"
	passwordPBKDF2Iterations = 210_000
)

type AuthStore struct {
	db     *sql.DB
	dbPath string
}

type User struct {
	ID                  string     `json:"id"`
	Name                string     `json:"name"`
	Email               string     `json:"email"`
	EmailVerified       bool       `json:"emailVerified"`
	Image               *string    `json:"image"`
	Locale              *string    `json:"locale,omitempty"`
	OnboardedAt         *time.Time `json:"onboardedAt"`
	DeletionRequestedAt *time.Time `json:"deletionRequestedAt"`
	CreatedAt           time.Time  `json:"createdAt"`
	UpdatedAt           time.Time  `json:"updatedAt"`
}

type Organization struct {
	ID          string    `json:"id"`
	Name        string    `json:"name"`
	Slug        string    `json:"slug"`
	Logo        *string   `json:"logo"`
	CreatedAt   time.Time `json:"createdAt"`
	Metadata    any       `json:"metadata"`
	TaskTracker string    `json:"taskTracker,omitempty"`
}

type Session struct {
	ID                   string    `json:"id"`
	Token                string    `json:"token"`
	UserID               string    `json:"userId"`
	ActiveOrganizationID string    `json:"activeOrganizationId"`
	ActiveTeamID         *string   `json:"activeTeamId"`
	ExpiresAt            time.Time `json:"expiresAt"`
	CreatedAt            time.Time `json:"createdAt"`
	UpdatedAt            time.Time `json:"updatedAt"`
	IPAddress            string    `json:"ipAddress"`
	UserAgent            string    `json:"userAgent"`
	OrganizationIDs      []string  `json:"organizationIds"`
	Role                 string    `json:"role"`
	Plan                 string    `json:"plan"`
}

func OpenAuthStore(ctx context.Context, path string) (*AuthStore, error) {
	return openAuthStore(ctx, path, false)
}

// OpenCloudAuthStore never seeds the local admin password account: a public
// deployment must only admit community OAuth identities.
func OpenCloudAuthStore(ctx context.Context, path string) (*AuthStore, error) {
	return openAuthStore(ctx, path, true)
}

func openAuthStore(ctx context.Context, path string, cloud bool) (*AuthStore, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	dsn := fmt.Sprintf("file:%s?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=synchronous(NORMAL)", filepath.ToSlash(path))
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	s := &AuthStore{db: db, dbPath: path}
	if err := s.migrate(ctx); err != nil {
		db.Close()
		return nil, err
	}
	if !cloud {
		if err := s.ensureLocalIdentity(ctx); err != nil {
			db.Close()
			return nil, err
		}
	}
	return s, nil
}

func (s *AuthStore) Close() error {
	if s == nil || s.db == nil {
		return nil
	}
	return s.db.Close()
}

func (s *AuthStore) migrate(ctx context.Context) error {
	stmts := []string{
		`CREATE TABLE IF NOT EXISTS users(
			id TEXT PRIMARY KEY,email TEXT NOT NULL UNIQUE,name TEXT NOT NULL,
			image TEXT,email_verified INTEGER NOT NULL DEFAULT 0,password_hash TEXT NOT NULL,
			onboarded_at INTEGER,deletion_requested_at INTEGER,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS community_identities(
			issuer TEXT NOT NULL,subject TEXT NOT NULL,user_id TEXT NOT NULL UNIQUE REFERENCES users(id),
			PRIMARY KEY(issuer,subject)
		)`,
		`CREATE TABLE IF NOT EXISTS organizations(
			id TEXT PRIMARY KEY,name TEXT NOT NULL,slug TEXT NOT NULL UNIQUE,logo TEXT,
			task_tracker TEXT NOT NULL DEFAULT 'superset',created_at INTEGER NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS organization_members(
			organization_id TEXT NOT NULL,user_id TEXT NOT NULL,role TEXT NOT NULL,
			created_at INTEGER NOT NULL,PRIMARY KEY(organization_id,user_id)
		)`,
		`CREATE TABLE IF NOT EXISTS auth_sessions(
			id TEXT PRIMARY KEY,token TEXT NOT NULL UNIQUE,user_id TEXT NOT NULL,
			active_organization_id TEXT NOT NULL,active_team_id TEXT,expires_at INTEGER NOT NULL,
			created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,ip_address TEXT,user_agent TEXT
		)`,
		`CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(user_id)`,
		`CREATE TABLE IF NOT EXISTS hosts(
			organization_id TEXT NOT NULL,machine_id TEXT NOT NULL,name TEXT NOT NULL,
			wake_command TEXT,version TEXT,platform TEXT,install_source TEXT,
			allow_cloud_workspaces INTEGER NOT NULL DEFAULT 0,created_by_user_id TEXT,
			created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,
			PRIMARY KEY(organization_id,machine_id)
		)`,
		`CREATE INDEX IF NOT EXISTS idx_hosts_organization ON hosts(organization_id)`,
		`CREATE TABLE IF NOT EXISTS user_hosts(
			organization_id TEXT NOT NULL,user_id TEXT NOT NULL,host_id TEXT NOT NULL,role TEXT NOT NULL,
			created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,
			PRIMARY KEY(organization_id,user_id,host_id)
		)`,
		`CREATE INDEX IF NOT EXISTS idx_user_hosts_user ON user_hosts(user_id,organization_id)`,
		`CREATE TABLE IF NOT EXISTS user_settings(
			user_id TEXT PRIMARY KEY,experimental_chat INTEGER NOT NULL DEFAULT 0,updated_at INTEGER NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS channels(
			id TEXT PRIMARY KEY,organization_id TEXT NOT NULL,name TEXT NOT NULL,description TEXT,
			kind TEXT NOT NULL DEFAULT 'channel',visibility TEXT NOT NULL DEFAULT 'public',created_by_user_id TEXT,
			last_seq INTEGER NOT NULL DEFAULT 0,last_message_at INTEGER,archived_at INTEGER,
			task_project_id TEXT,linear_project_id TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL
		)`,
		`CREATE INDEX IF NOT EXISTS idx_channels_org ON channels(organization_id)`,
		`UPDATE channels SET archived_at=(strftime('%s','now')*1000) WHERE kind='channel' AND archived_at IS NULL AND EXISTS (SELECT 1 FROM channels newer WHERE newer.organization_id=channels.organization_id AND lower(newer.name)=lower(channels.name) AND newer.kind='channel' AND newer.archived_at IS NULL AND newer.rowid>channels.rowid)`,
		`CREATE UNIQUE INDEX IF NOT EXISTS idx_channels_org_name_unique ON channels(organization_id, lower(name)) WHERE archived_at IS NULL AND kind = 'channel'`,
		`CREATE TABLE IF NOT EXISTS channel_members(
			channel_id TEXT NOT NULL,actor_id TEXT NOT NULL,role TEXT NOT NULL DEFAULT 'member',notify TEXT,
			muted INTEGER NOT NULL DEFAULT 0,suppress_broadcasts INTEGER NOT NULL DEFAULT 0,
			last_read_seq INTEGER NOT NULL DEFAULT 0,joined_at INTEGER NOT NULL,
			PRIMARY KEY(channel_id,actor_id)
		)`,
		`CREATE TABLE IF NOT EXISTS channel_messages(
			id TEXT PRIMARY KEY,channel_id TEXT NOT NULL,seq INTEGER NOT NULL,thread_root_id TEXT,
			author_id TEXT,body TEXT NOT NULL,subtype TEXT,inviter_id TEXT,mentioned_ids TEXT NOT NULL DEFAULT '[]',
			broadcast TEXT,client_id TEXT,reply_count INTEGER NOT NULL DEFAULT 0,last_reply_at INTEGER,
			edited_at INTEGER,deleted_at INTEGER,created_at INTEGER NOT NULL,
			UNIQUE(channel_id,seq)
		)`,
		`CREATE INDEX IF NOT EXISTS idx_channel_messages_channel ON channel_messages(channel_id,seq)`,
		`CREATE INDEX IF NOT EXISTS idx_channel_messages_thread ON channel_messages(thread_root_id,seq)`,
		`CREATE UNIQUE INDEX IF NOT EXISTS idx_channel_messages_author_client ON channel_messages(author_id,client_id) WHERE client_id IS NOT NULL`,
		`CREATE TABLE IF NOT EXISTS channel_message_reactions(
			message_id TEXT NOT NULL,actor_id TEXT NOT NULL,emoji TEXT NOT NULL,created_at INTEGER NOT NULL,
			PRIMARY KEY(message_id,actor_id,emoji)
		)`,
		`CREATE TABLE IF NOT EXISTS channel_thread_follows(
			root_id TEXT NOT NULL,channel_id TEXT NOT NULL,actor_id TEXT NOT NULL,following INTEGER NOT NULL DEFAULT 1,
			last_read_seq INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(root_id,actor_id)
		)`,
		`CREATE TABLE IF NOT EXISTS agents(
			id TEXT PRIMARY KEY,organization_id TEXT NOT NULL,name TEXT NOT NULL,description TEXT,
			avatar TEXT NOT NULL,instructions TEXT,main_session_id TEXT,default_environment_id TEXT,
			paused_at INTEGER,created_by_user_id TEXT,archived_at INTEGER,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL
		)`,
		`CREATE INDEX IF NOT EXISTS idx_agents_org ON agents(organization_id)`,
		`CREATE TABLE IF NOT EXISTS agent_sessions(
			id TEXT PRIMARY KEY,organization_id TEXT NOT NULL,agent_id TEXT NOT NULL,kind TEXT NOT NULL,
			channel_id TEXT,thread_root_id TEXT,user_id TEXT,cloud_workspace_id TEXT,parent_session_id TEXT,
			task_id TEXT,role TEXT,task_status TEXT,instructions TEXT,environment_id TEXT,requested_by_user_id TEXT,
			created_at INTEGER NOT NULL,last_activity_at INTEGER NOT NULL
		)`,
		`CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_sessions_dm ON agent_sessions(agent_id,user_id) WHERE kind='dm'`,
		`CREATE TABLE IF NOT EXISTS agent_turns(
			id TEXT PRIMARY KEY,organization_id TEXT NOT NULL,agent_id TEXT NOT NULL,session_id TEXT NOT NULL,
			prompt_id TEXT,acting_user_id TEXT,channel_id TEXT,message_id TEXT,trigger_message_id TEXT,status TEXT NOT NULL,
			input_text TEXT NOT NULL,response_text TEXT,error TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,finished_at INTEGER,
			UNIQUE(session_id,prompt_id)
		)`,
		`CREATE INDEX IF NOT EXISTS idx_agent_turns_session ON agent_turns(session_id,created_at)`,
		`CREATE TABLE IF NOT EXISTS agent_session_events(
			session_id TEXT NOT NULL,epoch TEXT NOT NULL,seq INTEGER NOT NULL,ts INTEGER NOT NULL,payload TEXT NOT NULL,
			PRIMARY KEY(session_id,epoch,seq)
		)`,
		`CREATE TABLE IF NOT EXISTS agent_routines(
			id TEXT PRIMARY KEY,organization_id TEXT NOT NULL,agent_id TEXT NOT NULL,created_by_user_id TEXT NOT NULL,
			channel_id TEXT NOT NULL,thread_root_id TEXT,title TEXT NOT NULL,prompt TEXT NOT NULL,
			schedule TEXT,triggers TEXT NOT NULL DEFAULT '[]',enabled INTEGER NOT NULL DEFAULT 1,
			next_run_at INTEGER,last_run_at INTEGER,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS github_connections(
			user_id TEXT PRIMARY KEY,login TEXT NOT NULL,name TEXT,token_encrypted TEXT NOT NULL,
			source TEXT NOT NULL DEFAULT 'pat',last_synced_at INTEGER,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS github_repositories(
			id TEXT PRIMARY KEY,user_id TEXT NOT NULL,github_repo_id TEXT NOT NULL,owner_login TEXT NOT NULL,
			name TEXT NOT NULL,full_name TEXT NOT NULL,default_branch TEXT NOT NULL,is_private INTEGER NOT NULL DEFAULT 0,
			updated_at_remote INTEGER,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,
			UNIQUE(user_id,github_repo_id)
		)`,
		`CREATE INDEX IF NOT EXISTS idx_github_repositories_user ON github_repositories(user_id,full_name)`,
		`CREATE TABLE IF NOT EXISTS github_disconnects(
			user_id TEXT PRIMARY KEY,disconnected_at INTEGER NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS user_notify_configs(
			user_id TEXT PRIMARY KEY,enabled INTEGER NOT NULL DEFAULT 0,provider TEXT NOT NULL DEFAULT '',
			config_encrypted TEXT NOT NULL DEFAULT '',updated_at INTEGER NOT NULL
		)`,
	}
	for _, stmt := range stmts {
		if _, err := s.db.ExecContext(ctx, stmt); err != nil {
			return err
		}
	}
	if err := s.ensureAgentTurnTriggerMessageColumn(ctx); err != nil {
		return err
	}
	if err := s.ensureAgentSessionHostBindingColumn(ctx); err != nil {
		return err
	}
	if err := s.ensureUsersLocaleColumn(ctx); err != nil {
		return err
	}
	if err := s.ensureAgentSessionEventDedupeColumn(ctx); err != nil {
		return err
	}
	for _, migrate := range []func(context.Context, *sql.DB) error{
		migrateChatHistory,
		migrateAPIKeys,
		migrateHostSharing,
		migrateAutomations,
		migrateOrganizationProcedures,
		migrateBotInbox,
		migrateBotTurnUsageColumns,
	} {
		if err := migrate(ctx, s.db); err != nil {
			return err
		}
	}
	return nil
}

func (s *AuthStore) ensureUsersLocaleColumn(ctx context.Context) error {
	rows, err := s.db.QueryContext(ctx, `PRAGMA table_info(users)`)
	if err != nil {
		return err
	}
	hasLocale := false
	for rows.Next() {
		var cid int
		var name, typ string
		var notNull int
		var defaultValue any
		var pk int
		if err := rows.Scan(&cid, &name, &typ, &notNull, &defaultValue, &pk); err != nil {
			rows.Close()
			return err
		}
		if name == "locale" {
			hasLocale = true
		}
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	if err := rows.Close(); err != nil {
		return err
	}
	if !hasLocale {
		if _, err := s.db.ExecContext(ctx, `ALTER TABLE users ADD COLUMN locale TEXT`); err != nil {
			return err
		}
	}
	return nil
}

func (s *AuthStore) ensureAgentSessionHostBindingColumn(ctx context.Context) error {
	rows, err := s.db.QueryContext(ctx, `PRAGMA table_info(agent_sessions)`)
	if err != nil {
		return err
	}
	hasHostBinding := false
	for rows.Next() {
		var cid int
		var name, typ string
		var notNull int
		var defaultValue any
		var pk int
		if err := rows.Scan(&cid, &name, &typ, &notNull, &defaultValue, &pk); err != nil {
			rows.Close()
			return err
		}
		if name == "host_target_binding" {
			hasHostBinding = true
		}
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	if err := rows.Close(); err != nil {
		return err
	}
	if !hasHostBinding {
		if _, err := s.db.ExecContext(ctx, `ALTER TABLE agent_sessions ADD COLUMN host_target_binding TEXT`); err != nil {
			return err
		}
	}
	return nil
}

func (s *AuthStore) ensureAgentSessionEventDedupeColumn(ctx context.Context) error {
	rows, err := s.db.QueryContext(ctx, `PRAGMA table_info(agent_session_events)`)
	if err != nil {
		return err
	}
	hasDedupeKey := false
	for rows.Next() {
		var cid int
		var name, typ string
		var notNull int
		var defaultValue any
		var pk int
		if err := rows.Scan(&cid, &name, &typ, &notNull, &defaultValue, &pk); err != nil {
			rows.Close()
			return err
		}
		if name == "dedupe_key" {
			hasDedupeKey = true
		}
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	if err := rows.Close(); err != nil {
		return err
	}
	if !hasDedupeKey {
		if _, err := s.db.ExecContext(ctx, `ALTER TABLE agent_session_events ADD COLUMN dedupe_key TEXT`); err != nil {
			return err
		}
	}
	_, err = s.db.ExecContext(ctx, `CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_session_events_dedupe ON agent_session_events(session_id,epoch,dedupe_key) WHERE dedupe_key IS NOT NULL`)
	return err
}

func (s *AuthStore) ensureAgentTurnTriggerMessageColumn(ctx context.Context) error {
	rows, err := s.db.QueryContext(ctx, `PRAGMA table_info(agent_turns)`)
	if err != nil {
		return err
	}
	existing := map[string]bool{}
	for rows.Next() {
		var cid int
		var name, typ string
		var notNull int
		var defaultValue any
		var pk int
		if err := rows.Scan(&cid, &name, &typ, &notNull, &defaultValue, &pk); err != nil {
			rows.Close()
			return err
		}
		existing[name] = true
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	if err := rows.Close(); err != nil {
		return err
	}
	required := map[string]string{
		"trigger_message_id":       "TEXT",
		"execution_kind":           "TEXT",
		"execution_mode":           "TEXT",
		"execution_machine_id":     "TEXT",
		"execution_ssh_host_id":    "TEXT",
		"execution_project_id":     "TEXT",
		"execution_workspace_id":   "TEXT",
		"execution_workdir":        "TEXT",
		"execution_actual_workdir": "TEXT",
		"execution_channel":        "TEXT",
		"executor_kind":            "TEXT",
		"executor_metadata":        "TEXT",
		"model_id":                 "TEXT",
		"host_cancel_requested_at": "INTEGER",
		"host_cancel_settled_at":   "INTEGER",
	}
	for name, columnType := range required {
		if existing[name] {
			continue
		}
		if _, err := s.db.ExecContext(ctx, `ALTER TABLE agent_turns ADD COLUMN `+name+` `+columnType); err != nil {
			return err
		}
	}
	return nil
}

func nowMillis() int64 { return time.Now().UnixMilli() }
func timeFromMillis(v sql.NullInt64) *time.Time {
	if !v.Valid || v.Int64 == 0 {
		return nil
	}
	t := time.UnixMilli(v.Int64).UTC()
	return &t
}
func isoTime(ms int64) time.Time { return time.UnixMilli(ms).UTC() }

func legacyPasswordHash(password string) string {
	sum := sha256.Sum256([]byte("yanhuo-local-v1\x00" + password))
	return hex.EncodeToString(sum[:])
}

// passwordHash creates a fresh salted PBKDF2-SHA256 hash. The encoded form is
// self-describing so the iteration count can be raised without a schema migration.
func passwordHash(password string) string {
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return legacyPasswordHash(password)
	}
	key, err := pbkdf2.Key(sha256.New, password, salt, passwordPBKDF2Iterations, 32)
	if err != nil {
		return legacyPasswordHash(password)
	}
	return fmt.Sprintf("pbkdf2$sha256$%d$%s$%s", passwordPBKDF2Iterations,
		base64.RawStdEncoding.EncodeToString(salt), base64.RawStdEncoding.EncodeToString(key))
}

func verifyPasswordHash(stored, password string) (valid bool, needsUpgrade bool) {
	if strings.HasPrefix(stored, "pbkdf2$") {
		parts := strings.Split(stored, "$")
		if len(parts) != 5 || parts[0] != "pbkdf2" || parts[1] != "sha256" {
			return false, false
		}
		var iterations int
		if _, err := fmt.Sscanf(parts[2], "%d", &iterations); err != nil || iterations < 1 {
			return false, false
		}
		salt, err := base64.RawStdEncoding.DecodeString(parts[3])
		if err != nil {
			return false, false
		}
		expected, err := base64.RawStdEncoding.DecodeString(parts[4])
		if err != nil {
			return false, false
		}
		actual, err := pbkdf2.Key(sha256.New, password, salt, iterations, len(expected))
		if err != nil || len(actual) != len(expected) {
			return false, false
		}
		valid = subtle.ConstantTimeCompare(actual, expected) == 1
		return valid, valid && iterations < passwordPBKDF2Iterations
	}
	legacy := legacyPasswordHash(password)
	valid = subtle.ConstantTimeCompare([]byte(stored), []byte(legacy)) == 1
	return valid, valid
}

func initialAdminPassword() string {
	if configured := strings.TrimSpace(os.Getenv(adminPasswordEnv)); configured != "" {
		return configured
	}
	generated := randomToken()
	// Printed exactly when the first local identity is initialized.
	log.Printf("[control] generated initial admin password for %s: %s", defaultUserEmail, generated)
	return generated
}

func randomToken() string {
	buf := make([]byte, 24)
	_, _ = rand.Read(buf)
	return base64.RawURLEncoding.EncodeToString(buf)
}

func (s *AuthStore) ensureLocalIdentity(ctx context.Context) error {
	var count int
	if err := s.db.QueryRowContext(ctx, `SELECT count(1) FROM users`).Scan(&count); err != nil {
		return err
	}
	if count > 0 {
		return nil
	}
	now := nowMillis()
	userID := uuid.NewString()
	orgID := uuid.NewString()
	short := strings.ReplaceAll(userID[:13], "-", "")
	if _, err := s.db.ExecContext(ctx,
		`INSERT INTO users(id,email,name,image,email_verified,password_hash,onboarded_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)`,
		userID, defaultUserEmail, defaultUserName, nil, 0, passwordHash(initialAdminPassword()), now, now, now); err != nil {
		return err
	}
	if _, err := s.db.ExecContext(ctx,
		`INSERT INTO organizations(id,name,slug,logo,task_tracker,created_at) VALUES(?,?,?,?,?,?)`,
		orgID, defaultUserName+"'s Team", short+"-team", nil, "superset", now); err != nil {
		return err
	}
	_, err := s.db.ExecContext(ctx,
		`INSERT INTO organization_members(organization_id,user_id,role,created_at) VALUES(?,?,?,?)`,
		orgID, userID, "owner", now)
	return err
}

func (s *AuthStore) DefaultUser(ctx context.Context) (*User, error) {
	return s.UserByEmail(ctx, defaultUserEmail)
}

func (s *AuthStore) UserByEmail(ctx context.Context, email string) (*User, error) {
	row := s.db.QueryRowContext(ctx,
		`SELECT id,email,name,image,locale,email_verified,onboarded_at,deletion_requested_at,created_at,updated_at FROM users WHERE email=?`, email)
	return scanUser(row)
}

func (s *AuthStore) UserByID(ctx context.Context, id string) (*User, error) {
	row := s.db.QueryRowContext(ctx,
		`SELECT id,email,name,image,locale,email_verified,onboarded_at,deletion_requested_at,created_at,updated_at FROM users WHERE id=?`, id)
	return scanUser(row)
}

func (s *AuthStore) UpdateUserName(ctx context.Context, userID, name string) (*User, error) {
	if _, err := s.db.ExecContext(ctx, `UPDATE users SET name=?,updated_at=? WHERE id=?`, name, nowMillis(), userID); err != nil {
		return nil, err
	}
	return s.UserByID(ctx, userID)
}

func (s *AuthStore) UpdateUserLocale(ctx context.Context, userID string, locale *string) error {
	_, err := s.db.ExecContext(ctx, `UPDATE users SET locale=?,updated_at=? WHERE id=?`, nullableString(locale), nowMillis(), userID)
	return err
}

func (s *AuthStore) UpdateUserImage(ctx context.Context, userID, imageURL string) (*User, error) {
	if _, err := s.db.ExecContext(ctx, `UPDATE users SET image=?,updated_at=? WHERE id=?`, imageURL, nowMillis(), userID); err != nil {
		return nil, err
	}
	return s.UserByID(ctx, userID)
}

type rowScanner interface{ Scan(dest ...any) error }

func scanUser(row rowScanner) (*User, error) {
	var u User
	var image, locale sql.NullString
	var emailVerified int
	var onboarded, deletion sql.NullInt64
	var created, updated int64
	if err := row.Scan(&u.ID, &u.Email, &u.Name, &image, &locale, &emailVerified, &onboarded, &deletion, &created, &updated); err != nil {
		return nil, err
	}
	if image.Valid {
		u.Image = &image.String
	}
	if locale.Valid {
		u.Locale = &locale.String
	}
	u.EmailVerified = emailVerified != 0
	u.OnboardedAt = timeFromMillis(onboarded)
	u.DeletionRequestedAt = timeFromMillis(deletion)
	u.CreatedAt = isoTime(created)
	u.UpdatedAt = isoTime(updated)
	return &u, nil
}

func (s *AuthStore) VerifyPassword(ctx context.Context, email, password string) (*User, error) {
	row := s.db.QueryRowContext(ctx, `SELECT password_hash FROM users WHERE email=?`, email)
	var hash string
	if err := row.Scan(&hash); err != nil {
		return nil, err
	}
	valid, needsUpgrade := verifyPasswordHash(hash, password)
	if !valid {
		return nil, errors.New("invalid email or password")
	}
	if needsUpgrade {
		// Transparently move legacy rows to the current salted slow-hash format.
		_, _ = s.db.ExecContext(ctx, `UPDATE users SET password_hash=?,updated_at=? WHERE email=?`, passwordHash(password), nowMillis(), email)
	}
	return s.UserByEmail(ctx, email)
}

func (s *AuthStore) CreateUser(ctx context.Context, email, password, name string) (*User, error) {
	id := uuid.NewString()
	if name == "" {
		name = strings.Split(email, "@")[0]
	}
	hash := passwordHash(password)
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	if err := createAccount(ctx, tx, id, email, name, hash); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return s.UserByID(ctx, id)
}

func createAccount(ctx context.Context, tx *sql.Tx, id, email, name, hash string) error {
	now := nowMillis()
	_, err := tx.ExecContext(ctx,
		`INSERT INTO users(id,email,name,image,email_verified,password_hash,onboarded_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)`,
		id, email, name, nil, 0, hash, now, now, now)
	if err != nil {
		return err
	}
	orgID := uuid.NewString()
	orgName := name + "'s Team"
	short := strings.ReplaceAll(id[:13], "-", "")
	if _, err := tx.ExecContext(ctx,
		`INSERT INTO organizations(id,name,slug,logo,task_tracker,created_at) VALUES(?,?,?,?,?,?)`,
		orgID, orgName, short+"-team", nil, "superset", now); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx,
		`INSERT INTO organization_members(organization_id,user_id,role,created_at) VALUES(?,?,?,?)`,
		orgID, id, "owner", now); err != nil {
		return err
	}
	return nil
}

func (s *AuthStore) OrganizationsForUser(ctx context.Context, userID string) ([]Organization, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT o.id,o.name,o.slug,o.logo,o.task_tracker,o.created_at FROM organizations o JOIN organization_members m ON m.organization_id=o.id WHERE m.user_id=? ORDER BY o.name`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]Organization, 0)
	for rows.Next() {
		var org Organization
		var logo sql.NullString
		var created int64
		if err := rows.Scan(&org.ID, &org.Name, &org.Slug, &logo, &org.TaskTracker, &created); err != nil {
			return nil, err
		}
		if logo.Valid {
			org.Logo = &logo.String
		}
		org.CreatedAt = isoTime(created)
		org.Metadata = nil
		out = append(out, org)
	}
	return out, rows.Err()
}

func (s *AuthStore) FirstOrganization(ctx context.Context, userID string) (string, error) {
	orgs, err := s.OrganizationsForUser(ctx, userID)
	if err != nil {
		return "", err
	}
	if len(orgs) == 0 {
		return "", errors.New("user has no organization")
	}
	return orgs[0].ID, nil
}

func (s *AuthStore) CreateSession(ctx context.Context, userID, ip, userAgent string) (*Session, error) {
	orgID, err := s.FirstOrganization(ctx, userID)
	if err != nil {
		return nil, err
	}
	now := nowMillis()
	session := &Session{
		ID: uuid.NewString(), Token: randomToken(), UserID: userID,
		ActiveOrganizationID: orgID, ExpiresAt: isoTime(now + 30*24*time.Hour.Milliseconds()),
		CreatedAt: isoTime(now), UpdatedAt: isoTime(now), IPAddress: ip, UserAgent: userAgent,
	}
	_, err = s.db.ExecContext(ctx,
		`INSERT INTO auth_sessions(id,token,user_id,active_organization_id,active_team_id,expires_at,created_at,updated_at,ip_address,user_agent) VALUES(?,?,?,?,?,?,?,?,?,?)`,
		session.ID, session.Token, session.UserID, session.ActiveOrganizationID, nil,
		session.ExpiresAt.UnixMilli(), now, now, ip, userAgent)
	if err != nil {
		return nil, err
	}
	return s.SessionByToken(ctx, session.Token)
}

const (
	sessionLifetime       = 30 * 24 * time.Hour
	sessionRenewThreshold = 15 * 24 * time.Hour
)

func (s *AuthStore) SessionByToken(ctx context.Context, token string) (*Session, error) {
	row := s.db.QueryRowContext(ctx,
		`SELECT id,token,user_id,active_organization_id,active_team_id,expires_at,created_at,updated_at,coalesce(ip_address,''),coalesce(user_agent,'') FROM auth_sessions WHERE token=?`, token)
	var sess Session
	var activeTeam sql.NullString
	var expires, created, updated int64
	if err := row.Scan(&sess.ID, &sess.Token, &sess.UserID, &sess.ActiveOrganizationID, &activeTeam, &expires, &created, &updated, &sess.IPAddress, &sess.UserAgent); err != nil {
		return nil, err
	}
	if activeTeam.Valid {
		sess.ActiveTeamID = &activeTeam.String
	}
	sess.ExpiresAt = isoTime(expires)
	sess.CreatedAt = isoTime(created)
	sess.UpdatedAt = isoTime(updated)
	now := time.Now().UTC()
	if now.After(sess.ExpiresAt) {
		return nil, errors.New("session expired")
	}
	if sess.ExpiresAt.Sub(now) < sessionRenewThreshold {
		renewedAt := now.Truncate(time.Millisecond)
		renewedExpiry := renewedAt.Add(sessionLifetime)
		if _, err := s.db.ExecContext(ctx, `UPDATE auth_sessions SET expires_at=?,updated_at=? WHERE id=?`, renewedExpiry.UnixMilli(), renewedAt.UnixMilli(), sess.ID); err != nil {
			return nil, err
		}
		sess.ExpiresAt = renewedExpiry
		sess.UpdatedAt = renewedAt
	}
	orgs, err := s.OrganizationsForUser(ctx, sess.UserID)
	if err != nil {
		return nil, err
	}
	sess.OrganizationIDs = make([]string, 0, len(orgs))
	activeValid := false
	for _, org := range orgs {
		sess.OrganizationIDs = append(sess.OrganizationIDs, org.ID)
		if org.ID == sess.ActiveOrganizationID {
			activeValid = true
		}
	}
	if !activeValid {
		if len(sess.OrganizationIDs) > 0 {
			sess.ActiveOrganizationID = sess.OrganizationIDs[0]
		} else {
			sess.ActiveOrganizationID = ""
		}
	}
	sess.Role = "owner"
	sess.Plan = "pro"
	return &sess, nil
}

func (s *AuthStore) SetActiveOrganization(ctx context.Context, token, organizationID string) error {
	_, err := s.db.ExecContext(ctx, `UPDATE auth_sessions SET active_organization_id=?,updated_at=? WHERE token=?`, organizationID, nowMillis(), token)
	return err
}

func (s *AuthStore) DeleteSession(ctx context.Context, token string) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM auth_sessions WHERE token=?`, token)
	return err
}

func loadOrCreateRSAKey(path string) (*rsa.PrivateKey, string, error) {
	if data, err := os.ReadFile(path); err == nil {
		block, _ := pem.Decode(data)
		if block != nil {
			key, err := x509.ParsePKCS1PrivateKey(block.Bytes)
			if err == nil {
				return key, keyID(&key.PublicKey), nil
			}
		}
	}
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		return nil, "", err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, "", err
	}
	data := pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(key)})
	if err := os.WriteFile(path, data, 0o600); err != nil {
		return nil, "", err
	}
	return key, keyID(&key.PublicKey), nil
}

func keyID(pub *rsa.PublicKey) string {
	der, _ := x509.MarshalPKIXPublicKey(pub)
	sum := sha256.Sum256(der)
	return hex.EncodeToString(sum[:16])
}

func jwksJSON(pub *rsa.PublicKey, kid string) ([]byte, error) {
	return json.Marshal(map[string]any{
		"keys": []map[string]any{{
			"alg": "RS256", "kty": "RSA", "kid": kid,
			"n": base64.RawURLEncoding.EncodeToString(pub.N.Bytes()),
			"e": base64urlBytes(uint64Bytes(uint64(pub.E))),
		}},
	})
}

func uint64Bytes(v uint64) []byte {
	if v == 65537 {
		return []byte{1, 0, 1}
	}
	out := make([]byte, 8)
	for i := 7; i >= 0; i-- {
		out[i] = byte(v)
		v >>= 8
	}
	for len(out) > 1 && out[0] == 0 {
		out = out[1:]
	}
	return out
}

func base64urlBytes(v []byte) string { return base64.RawURLEncoding.EncodeToString(v) }
