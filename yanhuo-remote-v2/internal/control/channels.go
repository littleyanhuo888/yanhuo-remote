package control

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/google/uuid"
)

type channelRow struct {
	ID              string
	OrganizationID  string
	Name            string
	Description     *string
	Visibility      string
	CreatedByUserID *string
	LastSeq         int64
	LastMessageAt   *int64
	ArchivedAt      *int64
	CreatedAt       int64
}

type channelMembershipRow struct {
	Role               string
	Notify             *string
	Muted              bool
	SuppressBroadcasts bool
	LastReadSeq        int64
}

type channelMessageRow struct {
	ID           string
	ChannelID    string
	Seq          int64
	ThreadRootID *string
	AuthorID     *string
	Body         string
	Subtype      *string
	InviterID    *string
	MentionedIDs []string
	Broadcast    *string
	ClientID     *string
	ReplyCount   int64
	LastReplyAt  *int64
	EditedAt     *int64
	DeletedAt    *int64
	CreatedAt    int64
}

func nullString(v sql.NullString) *string {
	if !v.Valid {
		return nil
	}
	out := v.String
	return &out
}

func nullInt(v sql.NullInt64) *int64 {
	if !v.Valid {
		return nil
	}
	out := v.Int64
	return &out
}

func scanChannel(scanner interface{ Scan(...any) error }) (*channelRow, error) {
	var row channelRow
	var description, createdBy sql.NullString
	var lastMessageAt, archivedAt sql.NullInt64
	if err := scanner.Scan(&row.ID, &row.OrganizationID, &row.Name, &description, &row.Visibility, &createdBy, &row.LastSeq, &lastMessageAt, &archivedAt, &row.CreatedAt); err != nil {
		return nil, err
	}
	row.Description = nullString(description)
	row.CreatedByUserID = nullString(createdBy)
	row.LastMessageAt = nullInt(lastMessageAt)
	row.ArchivedAt = nullInt(archivedAt)
	return &row, nil
}

const channelSelect = `SELECT id,organization_id,name,description,visibility,created_by_user_id,last_seq,last_message_at,archived_at,created_at FROM channels`

func (s *AuthStore) channelByID(ctx context.Context, id string) (*channelRow, error) {
	row, err := scanChannel(s.db.QueryRowContext(ctx, channelSelect+` WHERE id=?`, id))
	if err == sql.ErrNoRows {
		return nil, newTRPCError("NOT_FOUND", "Channel not found", 404)
	}
	return row, err
}

func (s *AuthStore) channelMembership(ctx context.Context, channelID, userID string) (*channelMembershipRow, error) {
	var row channelMembershipRow
	var notify sql.NullString
	var muted, suppress int
	err := s.db.QueryRowContext(ctx,
		`SELECT role,notify,muted,suppress_broadcasts,last_read_seq FROM channel_members WHERE channel_id=? AND actor_id=?`, channelID, userID).
		Scan(&row.Role, &notify, &muted, &suppress, &row.LastReadSeq)
	if err == sql.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	row.Notify = nullString(notify)
	row.Muted = muted != 0
	row.SuppressBroadcasts = suppress != 0
	return &row, nil
}

func (s *AuthStore) orgMemberIDs(ctx context.Context, organizationID string) ([]string, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT user_id FROM organization_members WHERE organization_id=?`, organizationID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []string{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out = append(out, id)
	}
	return out, rows.Err()
}

func (s *AuthStore) requireChannelAccess(ctx context.Context, userID, channelID string) (*channelRow, *channelMembershipRow, error) {
	channel, err := s.channelByID(ctx, channelID)
	if err != nil {
		return nil, nil, err
	}
	member, err := s.IsOrganizationMember(ctx, userID, channel.OrganizationID)
	if err != nil {
		return nil, nil, err
	}
	if !member {
		var agent int
		if err := s.db.QueryRowContext(ctx, `SELECT 1 FROM agents WHERE id=? AND organization_id=? AND archived_at IS NULL`, userID, channel.OrganizationID).Scan(&agent); err != nil {
			return nil, nil, newTRPCError("FORBIDDEN", "Only people in this organization can read this channel", 403)
		}
	}
	membership, err := s.channelMembership(ctx, channelID, userID)
	if err != nil {
		return nil, nil, err
	}
	if channel.Visibility != "public" && membership == nil {
		return nil, nil, newTRPCError("FORBIDDEN", "Ask a member to add you to this channel", 403)
	}
	return channel, membership, nil
}

func normalizeChannelName(value string) string {
	value = strings.TrimSpace(strings.ToLower(value))
	value = strings.ReplaceAll(value, " ", "-")
	return value
}

func validChannelName(value string) bool {
	if value == "" || len(value) > 80 {
		return false
	}
	for _, r := range value {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			continue
		}
		return false
	}
	return true
}

func (s *AuthStore) CreateChannel(ctx context.Context, userID, organizationID, name string, description *string, visibility string, memberIDs []string) (string, error) {
	member, err := s.IsOrganizationMember(ctx, userID, organizationID)
	if err != nil {
		return "", err
	}
	if !member {
		return "", newTRPCError("FORBIDDEN", "Only people in this organization can join", 403)
	}
	name = normalizeChannelName(name)
	if !validChannelName(name) {
		return "", newTRPCError("BAD_REQUEST", "Use lowercase letters, numbers, dashes and underscores", 400)
	}
	if visibility == "" {
		visibility = "public"
	}
	if visibility != "public" && visibility != "private" {
		return "", newTRPCError("BAD_REQUEST", "visibility is invalid", 400)
	}
	id := uuid.NewString()
	now := nowMillis()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	var descriptionValue any
	if description != nil && strings.TrimSpace(*description) != "" {
		descriptionValue = strings.TrimSpace(*description)
	}
	if _, err := tx.ExecContext(ctx,
		`INSERT INTO channels(id,organization_id,name,description,visibility,created_by_user_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)`,
		id, organizationID, name, descriptionValue, visibility, userID, now, now); err != nil {
		if strings.Contains(strings.ToLower(err.Error()), "unique") {
			return "", newTRPCError("CONFLICT", "A channel with this name already exists", 409)
		}
		return "", err
	}
	actors := map[string]bool{userID: true}
	for _, actorID := range memberIDs {
		if validUUID(actorID) {
			actors[actorID] = true
		}
	}
	for actorID := range actors {
		role := "member"
		if actorID == userID {
			role = "admin"
		}
		if _, err := tx.ExecContext(ctx,
			`INSERT OR IGNORE INTO channel_members(channel_id,actor_id,role,joined_at) VALUES(?,?,?,?)`, id, actorID, role, now); err != nil {
			return "", err
		}
	}
	if err := tx.Commit(); err != nil {
		return "", err
	}
	return id, nil
}

func (s *AuthStore) ListChannels(ctx context.Context, userID, organizationID string) ([]map[string]any, error) {
	member, err := s.IsOrganizationMember(ctx, userID, organizationID)
	if err != nil {
		return nil, err
	}
	if !member {
		return nil, newTRPCError("FORBIDDEN", "Not a member of this organization", 403)
	}
	rows, err := s.db.QueryContext(ctx, `SELECT c.id,c.name,c.visibility,c.last_seq,c.last_message_at,m.notify,m.muted,m.last_read_seq,
		(SELECT COUNT(*) FROM channel_messages cm WHERE cm.channel_id=c.id AND cm.thread_root_id IS NULL AND cm.deleted_at IS NULL AND cm.seq>COALESCE(m.last_read_seq,0) AND COALESCE(cm.author_id,'')<>?),
		(SELECT COUNT(*) FROM channel_messages cm WHERE cm.channel_id=c.id AND cm.deleted_at IS NULL AND cm.seq>COALESCE(m.last_read_seq,0) AND COALESCE(cm.author_id,'')<>? AND cm.mentioned_ids LIKE '%'||?||'%'),
		m.actor_id IS NOT NULL
		FROM channels c LEFT JOIN channel_members m ON m.channel_id=c.id AND m.actor_id=?
		WHERE c.organization_id=? AND c.kind='channel' AND c.archived_at IS NULL AND (m.actor_id IS NOT NULL OR c.visibility='public') ORDER BY lower(c.name)`, userID, userID, userID, userID, organizationID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []map[string]any{}
	for rows.Next() {
		var id, name, visibility string
		var lastSeq, lastReadSeq, unread, mentions int64
		var lastAt sql.NullInt64
		var notify sql.NullString
		var muted, isMember bool
		if err := rows.Scan(&id, &name, &visibility, &lastSeq, &lastAt, &notify, &muted, &lastReadSeq, &unread, &mentions, &isMember); err != nil {
			return nil, err
		}
		var lastValue any
		if lastAt.Valid {
			lastValue = isoTime(lastAt.Int64)
		}
		var notifyValue any
		if notify.Valid {
			notifyValue = notify.String
		}
		out = append(out, map[string]any{"id": id, "name": name, "visibility": visibility, "lastSeq": lastSeq, "lastMessageAt": lastValue, "notify": notifyValue, "muted": muted, "lastReadSeq": lastReadSeq, "hasUnread": unread > 0, "mentionCount": mentions, "isMember": isMember})
	}
	return out, rows.Err()
}

func (s *AuthStore) ChannelSummary(ctx context.Context, userID, channelID string) (map[string]any, error) {
	ch, member, err := s.requireChannelAccess(ctx, userID, channelID)
	if err != nil {
		return nil, err
	}
	var count int64
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM channel_members WHERE channel_id=?`, channelID).Scan(&count); err != nil {
		return nil, err
	}
	var membership any
	canManage := false
	if member != nil {
		canManage = member.Role == "admin"
		membership = map[string]any{"role": member.Role, "notify": member.Notify, "muted": member.Muted, "suppressBroadcasts": member.SuppressBroadcasts, "lastReadSeq": member.LastReadSeq}
	}
	var archived any
	if ch.ArchivedAt != nil {
		archived = isoTime(*ch.ArchivedAt)
	}
	return map[string]any{"id": ch.ID, "organizationId": ch.OrganizationID, "name": ch.Name, "description": ch.Description, "visibility": ch.Visibility, "createdByUserId": ch.CreatedByUserID, "lastSeq": ch.LastSeq, "archivedAt": archived, "createdAt": isoTime(ch.CreatedAt), "memberCount": count, "membership": membership, "canManage": canManage}, nil
}

func (s *AuthStore) ListChannelMembers(ctx context.Context, userID, channelID string) ([]map[string]any, error) {
	if _, _, err := s.requireChannelAccess(ctx, userID, channelID); err != nil {
		return nil, err
	}
	rows, err := s.db.QueryContext(ctx, `SELECT cm.actor_id,cm.role,cm.joined_at,u.name,u.email,u.image,a.name,a.avatar,a.archived_at FROM channel_members cm LEFT JOIN users u ON u.id=cm.actor_id LEFT JOIN agents a ON a.id=cm.actor_id WHERE cm.channel_id=? ORDER BY lower(COALESCE(u.name,a.name,'')),cm.actor_id`, channelID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []map[string]any{}
	for rows.Next() {
		var actor, role string
		var joined int64
		var name, email, image, agentName, agentAvatar sql.NullString
		var agentArchived sql.NullInt64
		if err := rows.Scan(&actor, &role, &joined, &name, &email, &image, &agentName, &agentAvatar, &agentArchived); err != nil {
			return nil, err
		}
		if agentArchived.Valid {
			continue
		}
		entry := map[string]any{"actorId": actor, "role": role, "joinedAt": isoTime(joined)}
		if email.Valid {
			entry["kind"] = "person"
			entry["name"] = name.String
			entry["email"] = email.String
			if image.Valid {
				entry["image"] = image.String
			} else {
				entry["image"] = nil
			}
		} else {
			entry["kind"] = "dev"
			entry["name"] = "Dev"
			avatar := defaultDevAvatar()
			if agentName.Valid && !agentArchived.Valid {
				entry["name"] = agentName.String
				if agentAvatar.Valid {
					var parsed map[string]any
					if json.Unmarshal([]byte(agentAvatar.String), &parsed) == nil && parsed["shape"] != nil && parsed["eyes"] != nil && parsed["color"] != nil {
						avatar = parsed
					}
				}
			}
			entry["avatar"] = avatar
		}
		out = append(out, entry)
	}
	return out, rows.Err()
}

func (s *AuthStore) AddChannelMembers(ctx context.Context, userID, channelID string, actorIDs []string) (int, error) {
	if err := s.requireChannelAdmin(ctx, userID, channelID); err != nil {
		return 0, err
	}
	added := 0
	for _, actorID := range actorIDs {
		if !validUUID(actorID) {
			continue
		}
		result, err := s.db.ExecContext(ctx, `INSERT OR IGNORE INTO channel_members(channel_id,actor_id,role,joined_at) VALUES(?,?,?,?)`, channelID, actorID, "member", nowMillis())
		if err != nil {
			return added, err
		}
		if count, _ := result.RowsAffected(); count > 0 {
			added++
		}
	}
	return added, nil
}

func (s *AuthStore) RemoveChannelMember(ctx context.Context, userID, channelID, actorID string) error {
	if err := s.requireChannelAdmin(ctx, userID, channelID); err != nil {
		return err
	}
	_, err := s.db.ExecContext(ctx, `DELETE FROM channel_members WHERE channel_id=? AND actor_id=?`, channelID, actorID)
	return err
}

func scanMessage(scanner interface{ Scan(...any) error }) (*channelMessageRow, error) {
	var row channelMessageRow
	var thread, author, subtype, inviter, broadcast, client sql.NullString
	var mentioned string
	var lastReply, edited, deleted sql.NullInt64
	if err := scanner.Scan(&row.ID, &row.ChannelID, &row.Seq, &thread, &author, &row.Body, &subtype, &inviter, &mentioned, &broadcast, &client, &row.ReplyCount, &lastReply, &edited, &deleted, &row.CreatedAt); err != nil {
		return nil, err
	}
	row.ThreadRootID = nullString(thread)
	row.AuthorID = nullString(author)
	row.Subtype = nullString(subtype)
	row.InviterID = nullString(inviter)
	row.Broadcast = nullString(broadcast)
	row.ClientID = nullString(client)
	row.LastReplyAt = nullInt(lastReply)
	row.EditedAt = nullInt(edited)
	row.DeletedAt = nullInt(deleted)
	row.MentionedIDs = []string{}
	_ = json.Unmarshal([]byte(mentioned), &row.MentionedIDs)
	if row.MentionedIDs == nil {
		row.MentionedIDs = []string{}
	}
	return &row, nil
}

const messageSelect = `SELECT id,channel_id,seq,thread_root_id,author_id,body,subtype,inviter_id,mentioned_ids,broadcast,client_id,reply_count,last_reply_at,edited_at,deleted_at,created_at FROM channel_messages`

func msTime(v *int64) any {
	if v == nil {
		return nil
	}
	return isoTime(*v)
}
func (s *AuthStore) wireMessages(ctx context.Context, rows []*channelMessageRow) ([]map[string]any, error) {
	out := make([]map[string]any, len(rows))
	for i, row := range rows {
		reactions := []map[string]any{}
		rrows, err := s.db.QueryContext(ctx, `SELECT emoji,actor_id FROM channel_message_reactions WHERE message_id=? ORDER BY created_at`, row.ID)
		if err != nil {
			return nil, err
		}
		by := map[string][]string{}
		order := []string{}
		for rrows.Next() {
			var emoji, actor string
			if err := rrows.Scan(&emoji, &actor); err == nil {
				if _, ok := by[emoji]; !ok {
					order = append(order, emoji)
				}
				by[emoji] = append(by[emoji], actor)
			}
		}
		rrows.Close()
		for _, emoji := range order {
			reactions = append(reactions, map[string]any{"emoji": emoji, "actorIds": by[emoji]})
		}
		out[i] = map[string]any{"id": row.ID, "channelId": row.ChannelID, "seq": row.Seq, "threadRootId": row.ThreadRootID, "authorId": row.AuthorID, "body": row.Body, "subtype": row.Subtype, "inviterId": row.InviterID, "mentionedIds": row.MentionedIDs, "broadcast": row.Broadcast, "clientId": row.ClientID, "replyCount": row.ReplyCount, "lastReplyAt": msTime(row.LastReplyAt), "editedAt": msTime(row.EditedAt), "deletedAt": msTime(row.DeletedAt), "createdAt": isoTime(row.CreatedAt), "reactions": reactions, "attachments": []any{}}
	}
	return out, nil
}
func (s *AuthStore) messageByID(ctx context.Context, id string) (*channelMessageRow, error) {
	row, err := scanMessage(s.db.QueryRowContext(ctx, messageSelect+` WHERE id=?`, id))
	if err == sql.ErrNoRows {
		return nil, newTRPCError("NOT_FOUND", "Message not found", 404)
	}
	return row, err
}
func (s *AuthStore) ListChannelMessages(ctx context.Context, userID, channelID string, cursor int64, limit int) (map[string]any, error) {
	if _, _, err := s.requireChannelAccess(ctx, userID, channelID); err != nil {
		return nil, err
	}
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	q := messageSelect + ` WHERE channel_id=? AND thread_root_id IS NULL`
	args := []any{channelID}
	if cursor > 0 {
		q += ` AND seq<?`
		args = append(args, cursor)
	}
	q += ` ORDER BY seq DESC LIMIT ?`
	args = append(args, limit+1)
	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	msgs := []*channelMessageRow{}
	for rows.Next() {
		m, err := scanMessage(rows)
		if err != nil {
			rows.Close()
			return nil, err
		}
		msgs = append(msgs, m)
	}
	rows.Close()
	var next any
	if len(msgs) > limit {
		next = msgs[limit-1].Seq
		msgs = msgs[:limit]
	}
	for i, j := 0, len(msgs)-1; i < j; i, j = i+1, j-1 {
		msgs[i], msgs[j] = msgs[j], msgs[i]
	}
	items, err := s.wireMessages(ctx, msgs)
	if err != nil {
		return nil, err
	}
	return map[string]any{"messages": items, "nextCursor": next}, nil
}
func (s *AuthStore) ListThreadMessages(ctx context.Context, userID, messageID string) (map[string]any, error) {
	root, err := s.messageByID(ctx, messageID)
	if err != nil {
		return nil, err
	}
	if _, _, err := s.requireChannelAccess(ctx, userID, root.ChannelID); err != nil {
		return nil, err
	}
	rows, err := s.db.QueryContext(ctx, messageSelect+` WHERE thread_root_id=? ORDER BY seq`, messageID)
	if err != nil {
		return nil, err
	}
	msgs := []*channelMessageRow{}
	for rows.Next() {
		m, err := scanMessage(rows)
		if err != nil {
			rows.Close()
			return nil, err
		}
		msgs = append(msgs, m)
	}
	rows.Close()
	replies, err := s.wireMessages(ctx, msgs)
	if err != nil {
		return nil, err
	}
	rootRows, err := s.wireMessages(ctx, []*channelMessageRow{root})
	if err != nil {
		return nil, err
	}
	return map[string]any{"root": rootRows[0], "replies": replies, "follow": nil}, nil
}

func stringArrayInput(input map[string]any, key string) []string {
	vals, ok := input[key].([]any)
	if !ok {
		return []string{}
	}
	out := []string{}
	for _, v := range vals {
		if s, ok := v.(string); ok && validUUID(s) {
			out = append(out, s)
		}
	}
	return out
}
func inputInt64(input map[string]any, key string) int64 {
	if v, ok := input[key].(float64); ok {
		return int64(v)
	}
	return 0
}
func requiredUUID(input map[string]any, key string) (string, error) {
	v, err := requiredString(input, key)
	if err != nil {
		return "", err
	}
	if !validUUID(v) {
		return "", fmt.Errorf("%s must be a valid UUID", key)
	}
	return v, nil
}
func optionalUUID(input map[string]any, key string) *string {
	if v, ok := input[key].(string); ok && validUUID(v) {
		return &v
	}
	return nil
}

func (s *AuthStore) SendChannelMessage(ctx context.Context, userID, channelID, body string, threadRootID *string, clientID string, mentionedIDs []string, broadcast *string) (map[string]any, error) {
	ch, membership, err := s.requireChannelAccess(ctx, userID, channelID)
	if err != nil {
		return nil, err
	}
	if membership == nil {
		return nil, newTRPCError("FORBIDDEN", "Join the channel before sending", 403)
	}
	if ch.ArchivedAt != nil {
		return nil, newTRPCError("BAD_REQUEST", "Channel is archived", 400)
	}
	body = strings.TrimSpace(body)
	if body == "" {
		return nil, newTRPCError("BAD_REQUEST", "Message body is required", 400)
	}
	if len(body) > 40000 {
		return nil, newTRPCError("BAD_REQUEST", "Message is too long", 400)
	}
	if clientID != "" {
		var existing string
		err := s.db.QueryRowContext(ctx, `SELECT id FROM channel_messages WHERE author_id=? AND channel_id=? AND client_id=?`, userID, channelID, clientID).Scan(&existing)
		if err == nil {
			row, e := s.messageByID(ctx, existing)
			if e != nil {
				return nil, e
			}
			items, e := s.wireMessages(ctx, []*channelMessageRow{row})
			if e != nil {
				return nil, e
			}
			return items[0], nil
		}
		if err != sql.ErrNoRows {
			return nil, err
		}
	}
	if threadRootID != nil {
		root, err := s.messageByID(ctx, *threadRootID)
		if err != nil {
			return nil, err
		}
		if root.ChannelID != channelID || root.ThreadRootID != nil {
			return nil, newTRPCError("BAD_REQUEST", "threadRootId is invalid", 400)
		}
	}
	if mentionedIDs == nil {
		mentionedIDs = []string{}
	}
	mentionedJSON, _ := json.Marshal(mentionedIDs)
	id := uuid.NewString()
	now := nowMillis()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	if _, err = tx.ExecContext(ctx, `UPDATE channels SET last_seq=last_seq+1,last_message_at=?,updated_at=? WHERE id=?`, now, now, channelID); err != nil {
		return nil, err
	}
	var seq int64
	if err = tx.QueryRowContext(ctx, `SELECT last_seq FROM channels WHERE id=?`, channelID).Scan(&seq); err != nil {
		return nil, err
	}
	var threadValue, broadcastValue, clientValue any
	if threadRootID != nil {
		threadValue = *threadRootID
	}
	if broadcast != nil && (*broadcast == "here" || *broadcast == "channel") {
		broadcastValue = *broadcast
	}
	if clientID != "" {
		clientValue = clientID
	}
	if _, err = tx.ExecContext(ctx, `INSERT INTO channel_messages(id,channel_id,seq,thread_root_id,author_id,body,mentioned_ids,broadcast,client_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)`, id, channelID, seq, threadValue, userID, body, string(mentionedJSON), broadcastValue, clientValue, now); err != nil {
		return nil, err
	}
	if threadRootID != nil {
		if _, err = tx.ExecContext(ctx, `UPDATE channel_messages SET reply_count=reply_count+1,last_reply_at=? WHERE id=?`, now, *threadRootID); err != nil {
			return nil, err
		}
		_, _ = tx.ExecContext(ctx, `INSERT OR IGNORE INTO channel_thread_follows(root_id,channel_id,actor_id,following) VALUES(?,?,?,1)`, *threadRootID, channelID, userID)
	}
	if err = tx.Commit(); err != nil {
		return nil, err
	}
	row, err := s.messageByID(ctx, id)
	if err != nil {
		return nil, err
	}
	items, err := s.wireMessages(ctx, []*channelMessageRow{row})
	if err != nil {
		return nil, err
	}
	return items[0], nil
}

func (s *AuthStore) JoinChannel(ctx context.Context, userID, channelID string) error {
	ch, m, err := s.requireChannelAccess(ctx, userID, channelID)
	if err != nil {
		return err
	}
	if m != nil {
		return nil
	}
	if ch.Visibility != "public" {
		return newTRPCError("FORBIDDEN", "Ask a member to add you to this channel", 403)
	}
	_, err = s.db.ExecContext(ctx, `INSERT OR IGNORE INTO channel_members(channel_id,actor_id,role,joined_at) VALUES(?,?,?,?)`, channelID, userID, "member", nowMillis())
	return err
}
func (s *AuthStore) LeaveChannel(ctx context.Context, userID, channelID string) error {
	if _, m, err := s.requireChannelAccess(ctx, userID, channelID); err != nil {
		return err
	} else if m == nil {
		return nil
	}
	_, err := s.db.ExecContext(ctx, `DELETE FROM channel_members WHERE channel_id=? AND actor_id=?`, channelID, userID)
	return err
}
func (s *AuthStore) MarkChannelUnread(ctx context.Context, userID, channelID string, seq int64) error {
	if seq > 0 {
		seq--
	}
	_, err := s.db.ExecContext(ctx, `UPDATE channel_members SET last_read_seq=? WHERE channel_id=? AND actor_id=?`, seq, channelID, userID)
	return err
}

func (s *AuthStore) MarkChannelRead(ctx context.Context, userID, channelID string, seq int64) error {
	if _, m, err := s.requireChannelAccess(ctx, userID, channelID); err != nil {
		return err
	} else if m == nil {
		return newTRPCError("FORBIDDEN", "Join the channel first", 403)
	}
	if seq == 0 {
		if err := s.db.QueryRowContext(ctx, `SELECT last_seq FROM channels WHERE id=?`, channelID).Scan(&seq); err != nil {
			return err
		}
	}
	_, err := s.db.ExecContext(ctx, `UPDATE channel_members SET last_read_seq=? WHERE channel_id=? AND actor_id=?`, seq, channelID, userID)
	return err
}
func (s *AuthStore) EditChannelMessage(ctx context.Context, userID, messageID, body string, mentionedIDs []string, broadcast *string) (map[string]any, error) {
	row, err := s.messageByID(ctx, messageID)
	if err != nil {
		return nil, err
	}
	if row.AuthorID == nil || *row.AuthorID != userID {
		return nil, newTRPCError("FORBIDDEN", "Only the author can edit this message", 403)
	}
	body = strings.TrimSpace(body)
	if body == "" {
		return nil, newTRPCError("BAD_REQUEST", "Message body is required", 400)
	}
	mj, _ := json.Marshal(mentionedIDs)
	var bv any
	if broadcast != nil && (*broadcast == "here" || *broadcast == "channel") {
		bv = *broadcast
	}
	if _, err = s.db.ExecContext(ctx, `UPDATE channel_messages SET body=?,mentioned_ids=?,broadcast=?,edited_at=? WHERE id=?`, body, string(mj), bv, nowMillis(), messageID); err != nil {
		return nil, err
	}
	row, err = s.messageByID(ctx, messageID)
	if err != nil {
		return nil, err
	}
	items, err := s.wireMessages(ctx, []*channelMessageRow{row})
	if err != nil {
		return nil, err
	}
	return items[0], nil
}
func (s *AuthStore) DeleteChannelMessage(ctx context.Context, userID, messageID string) (*channelMessageRow, *channelMessageRow, error) {
	row, err := s.messageByID(ctx, messageID)
	if err != nil {
		return nil, nil, err
	}
	if row.AuthorID == nil || *row.AuthorID != userID {
		return nil, nil, newTRPCError("FORBIDDEN", "Only the author can delete this message", 403)
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, nil, err
	}
	defer tx.Rollback()
	if _, err = tx.ExecContext(ctx, `UPDATE channel_messages SET body='',mentioned_ids='[]',broadcast=NULL,deleted_at=? WHERE id=?`, nowMillis(), messageID); err != nil {
		return nil, nil, err
	}
	if row.ThreadRootID != nil {
		if _, err = tx.ExecContext(ctx, `UPDATE channel_messages SET reply_count=MAX(reply_count-1,0),last_reply_at=(SELECT MAX(created_at) FROM channel_messages WHERE thread_root_id=? AND deleted_at IS NULL) WHERE id=?`, *row.ThreadRootID, *row.ThreadRootID); err != nil {
			return nil, nil, err
		}
	}
	if err = tx.Commit(); err != nil {
		return nil, nil, err
	}
	updated, err := s.messageByID(ctx, messageID)
	if err != nil {
		return nil, nil, err
	}
	var parent *channelMessageRow
	if row.ThreadRootID != nil {
		parent, err = s.messageByID(ctx, *row.ThreadRootID)
		if err != nil {
			return nil, nil, err
		}
	}
	return updated, parent, nil
}
func (s *AuthStore) ReactChannelMessage(ctx context.Context, userID, messageID, emoji string, reacted bool) error {
	row, err := s.messageByID(ctx, messageID)
	if err != nil {
		return err
	}
	if _, _, err = s.requireChannelAccess(ctx, userID, row.ChannelID); err != nil {
		return err
	}
	if reacted {
		_, err = s.db.ExecContext(ctx, `INSERT OR IGNORE INTO channel_message_reactions(message_id,actor_id,emoji,created_at) VALUES(?,?,?,?)`, messageID, userID, emoji, nowMillis())
	} else {
		_, err = s.db.ExecContext(ctx, `DELETE FROM channel_message_reactions WHERE message_id=? AND actor_id=? AND emoji=?`, messageID, userID, emoji)
	}
	return err
}

func (s *Server) publishUsers(userIDs []string, event map[string]any) {
	if s == nil || s.realtime == nil {
		return
	}
	seen := map[string]bool{}
	clients := []*realtimeClient{}
	s.realtime.mu.Lock()
	for _, id := range userIDs {
		if seen[id] {
			continue
		}
		seen[id] = true
		for c := range s.realtime.users[id] {
			clients = append(clients, c)
		}
	}
	s.realtime.mu.Unlock()
	for _, c := range clients {
		writeRealtimeJSON(c, event)
	}
}
func (s *Server) publishChannelChanged(ctx context.Context, organizationID string) {
	users, err := s.auth.orgMemberIDs(ctx, organizationID)
	if err == nil {
		s.publishUsers(users, map[string]any{"type": "channels.changed", "organizationId": organizationID})
	}
}
func (s *Server) publishChannelMessage(ctx context.Context, channelID string, message map[string]any) {
	rows, err := s.auth.db.QueryContext(ctx, `SELECT actor_id FROM channel_members WHERE channel_id=?`, channelID)
	if err != nil {
		return
	}
	defer rows.Close()
	users := []string{}
	for rows.Next() {
		var id string
		if rows.Scan(&id) == nil {
			users = append(users, id)
		}
	}
	s.publishUsers(users, map[string]any{"type": "channel.message", "channelId": channelID, "message": message})
}

func (s *AuthStore) requireChannelAdmin(ctx context.Context, userID, channelID string) error {
	_, m, err := s.requireChannelAccess(ctx, userID, channelID)
	if err != nil {
		return err
	}
	if m == nil || m.Role != "admin" {
		return newTRPCError("FORBIDDEN", "Only a channel admin can do this", 403)
	}
	return nil
}
func (s *AuthStore) UpdateChannel(ctx context.Context, userID, channelID string, input map[string]any) error {
	if err := s.requireChannelAdmin(ctx, userID, channelID); err != nil {
		return err
	}
	sets := []string{}
	args := []any{}
	if raw, ok := input["name"].(string); ok {
		name := normalizeChannelName(raw)
		if !validChannelName(name) {
			return newTRPCError("BAD_REQUEST", "Use lowercase letters, numbers, dashes and underscores", 400)
		}
		sets = append(sets, "name=?")
		args = append(args, name)
	}
	if raw, exists := input["description"]; exists {
		var v any
		if raw != nil {
			if text, ok := raw.(string); ok && strings.TrimSpace(text) != "" {
				v = strings.TrimSpace(text)
			}
		}
		sets = append(sets, "description=?")
		args = append(args, v)
	}
	if raw, ok := input["visibility"].(string); ok {
		if raw != "public" && raw != "private" {
			return newTRPCError("BAD_REQUEST", "visibility is invalid", 400)
		}
		sets = append(sets, "visibility=?")
		args = append(args, raw)
	}
	if len(sets) == 0 {
		return nil
	}
	sets = append(sets, "updated_at=?")
	args = append(args, nowMillis(), channelID)
	_, err := s.db.ExecContext(ctx, `UPDATE channels SET `+strings.Join(sets, ",")+` WHERE id=?`, args...)
	if err != nil && strings.Contains(err.Error(), "UNIQUE constraint failed") {
		return newTRPCError("CONFLICT", "A channel with this name already exists", 409)
	}
	return err
}
func (s *AuthStore) ArchiveChannel(ctx context.Context, userID, channelID string) error {
	if err := s.requireChannelAdmin(ctx, userID, channelID); err != nil {
		return err
	}
	_, err := s.db.ExecContext(ctx, `UPDATE channels SET archived_at=?,updated_at=? WHERE id=?`, nowMillis(), nowMillis(), channelID)
	return err
}
func (s *AuthStore) UpdateChannelMembershipPrefs(ctx context.Context, userID, channelID string, input map[string]any) error {
	if _, m, err := s.requireChannelAccess(ctx, userID, channelID); err != nil {
		return err
	} else if m == nil {
		return newTRPCError("FORBIDDEN", "Join the channel first", 403)
	}
	if raw, ok := input["muted"].(bool); ok {
		v := 0
		if raw {
			v = 1
		}
		_, err := s.db.ExecContext(ctx, `UPDATE channel_members SET muted=? WHERE channel_id=? AND actor_id=?`, v, channelID, userID)
		return err
	}
	if raw, ok := input["suppressBroadcasts"].(bool); ok {
		v := 0
		if raw {
			v = 1
		}
		_, err := s.db.ExecContext(ctx, `UPDATE channel_members SET suppress_broadcasts=? WHERE channel_id=? AND actor_id=?`, v, channelID, userID)
		return err
	}
	if raw, exists := input["notify"]; exists {
		var v any
		if raw != nil {
			text, ok := raw.(string)
			if !ok || (text != "all" && text != "mentions" && text != "nothing") {
				return newTRPCError("BAD_REQUEST", "notify is invalid", 400)
			}
			v = text
		}
		_, err := s.db.ExecContext(ctx, `UPDATE channel_members SET notify=? WHERE channel_id=? AND actor_id=?`, v, channelID, userID)
		return err
	}
	return nil
}
