package control

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strings"

	"github.com/google/uuid"
)

// organizationMemberID is deterministic because the base SQLite membership
// table predates upstream's separate member UUID primary key. The ID is stable
// and opaque, round-trips through organization.listMembers/updateMemberRole,
// and remains a syntactic UUID as desktop clients expect.
func organizationMemberID(organizationID, userID string) string {
	sum := sha256.Sum256([]byte("organization-member\x00" + organizationID + "\x00" + userID))
	sum[6] = (sum[6] & 0x0f) | 0x40
	sum[8] = (sum[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", sum[0:4], sum[4:6], sum[6:8], sum[8:10], sum[10:16])
}

type organizationMemberRecord struct {
	OrganizationID string
	UserID         string
	Role           string
	CreatedAt      int64
}

func (member organizationMemberRecord) id() string {
	return organizationMemberID(member.OrganizationID, member.UserID)
}

func organizationMemberWire(member organizationMemberRecord) map[string]any {
	return map[string]any{
		"id":             member.id(),
		"organizationId": member.OrganizationID,
		"userId":         member.UserID,
		"role":           member.Role,
		"createdAt":      isoTime(member.CreatedAt),
	}
}

type organizationMemberQuerier interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}

func organizationMembers(ctx context.Context, db *sql.DB, organizationID string) ([]organizationMemberRecord, error) {
	return organizationMembersWith(ctx, db, organizationID)
}

// organizationMembersWith reads the membership table through an explicit
// querier so callers can keep the read inside their mutation transaction —
// role/removal checks are only race-free when the enumeration shares the
// transaction with the write.
func organizationMembersWith(ctx context.Context, q organizationMemberQuerier, organizationID string) ([]organizationMemberRecord, error) {
	rows, err := q.QueryContext(ctx, `SELECT organization_id,user_id,role,created_at FROM organization_members WHERE organization_id=?`, organizationID)
	if err != nil {
		return nil, err
	}
	out := []organizationMemberRecord{}
	for rows.Next() {
		var member organizationMemberRecord
		if scanErr := rows.Scan(&member.OrganizationID, &member.UserID, &member.Role, &member.CreatedAt); scanErr != nil {
			rows.Close()
			return nil, scanErr
		}
		out = append(out, member)
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	return out, rows.Err()
}

func organizationWire(row Organization) map[string]any {
	return map[string]any{
		"id":          row.ID,
		"name":        row.Name,
		"slug":        row.Slug,
		"logo":        row.Logo,
		"taskTracker": row.TaskTracker,
		"createdAt":   row.CreatedAt,
		"metadata":    nil,
		// The SaaS organizations table exposes these columns from
		// organization.update's full row. Self-hosted organizations have no
		// Stripe customer or managed-domain list, but keeping the fields
		// present avoids a wire-shape regression for released desktop clients.
		"stripeCustomerId": nil,
		"allowedDomains":   []string{},
	}
}

func organizationByID(ctx context.Context, db *sql.DB, organizationID string) (*Organization, error) {
	var org Organization
	var logo sql.NullString
	var created int64
	err := db.QueryRowContext(ctx, `SELECT id,name,slug,logo,task_tracker,created_at FROM organizations WHERE id=?`, organizationID).Scan(&org.ID, &org.Name, &org.Slug, &logo, &org.TaskTracker, &created)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if logo.Valid {
		org.Logo = &logo.String
	}
	org.CreatedAt = isoTime(created)
	return &org, nil
}

func validOptionalOrganizationURL(raw any, key string, required bool) (sql.NullString, error) {
	if raw == nil {
		if required {
			return sql.NullString{}, newTRPCError("BAD_REQUEST", key+" is required", 400)
		}
		return sql.NullString{}, nil
	}
	value, ok := raw.(string)
	if !ok || strings.TrimSpace(value) == "" {
		return sql.NullString{}, newTRPCError("BAD_REQUEST", key+" must be a valid URL", 400)
	}
	parsed, err := url.Parse(value)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return sql.NullString{}, newTRPCError("BAD_REQUEST", key+" must be a valid URL", 400)
	}
	return sql.NullString{String: value, Valid: true}, nil
}

func organizationCreateAPI(s *Server, ctx context.Context, user *User, input map[string]any) (any, error) {
	db := s.auth.db
	name, err := requiredString(input, "name")
	if err != nil {
		return nil, newTRPCError("BAD_REQUEST", "name is required", 400)
	}
	slug, err := requiredString(input, "slug")
	if err != nil {
		return nil, newTRPCError("BAD_REQUEST", "slug is required", 400)
	}
	logo := sql.NullString{}
	if raw, present := input["logo"]; present {
		if logo, err = validOptionalOrganizationURL(raw, "logo", true); err != nil {
			return nil, err
		}
	}
	id := uuid.NewString()
	now := nowMillis()
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `INSERT INTO organizations(id,name,slug,logo,task_tracker,created_at) VALUES(?,?,?,?,?,?)`, id, name, slug, nullableStringSQLValue(logo), "superset", now); err != nil {
		if isSQLiteSequenceConflict(err) {
			// better-auth createOrganization checks the slug before insert and
			// surfaces ORGANIZATION_ALREADY_EXISTS as a 400 through
			// withAuthUserErrors; this is distinct from organization.update's
			// hand-written "This slug is already taken" contract.
			return nil, newTRPCError("BAD_REQUEST", "Organization already exists", 400)
		}
		return nil, err
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO organization_members(organization_id,user_id,role,created_at) VALUES(?,?,?,?)`, id, user.ID, "owner", now); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	org, err := organizationByID(ctx, db, id)
	if err != nil {
		return nil, err
	}
	return organizationWire(*org), nil
}

var organizationSlugPattern = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{1,48}[a-z0-9])?$`)

func organizationUpdateAPI(s *Server, ctx context.Context, user *User, input map[string]any) (any, error) {
	organizationID, err := requiredUUID(input, "id")
	if err != nil {
		return nil, newTRPCError("BAD_REQUEST", "id must be a valid UUID", 400)
	}
	var actorRole string
	if err := s.auth.db.QueryRowContext(ctx, `SELECT role FROM organization_members WHERE organization_id=? AND user_id=?`, organizationID, user.ID).Scan(&actorRole); errors.Is(err, sql.ErrNoRows) {
		return nil, newTRPCError("FORBIDDEN", "You are not a member of this organization", 403)
	} else if err != nil {
		return nil, err
	}
	if actorRole != "owner" {
		return nil, newTRPCError("FORBIDDEN", "Only owners can update organization settings", 403)
	}
	sets := []string{}
	args := []any{}
	if raw, present := input["name"]; present {
		name, ok := raw.(string)
		if !ok || len([]rune(name)) < 1 || len([]rune(name)) > 100 {
			return nil, newTRPCError("BAD_REQUEST", "name must be 1-100 characters", 400)
		}
		sets = append(sets, "name=?")
		args = append(args, name)
	}
	if raw, present := input["slug"]; present {
		slug, ok := raw.(string)
		if !ok || len(slug) < 3 || len(slug) > 50 || !organizationSlugPattern.MatchString(slug) {
			return nil, newTRPCError("BAD_REQUEST", "Slug can only contain lowercase letters, numbers, and hyphens, and must start and end with a letter or number", 400)
		}
		var existing string
		err := s.auth.db.QueryRowContext(ctx, `SELECT id FROM organizations WHERE slug=? AND id<>?`, slug, organizationID).Scan(&existing)
		if err == nil {
			return nil, newTRPCError("BAD_REQUEST", "This slug is already taken", 400)
		}
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return nil, err
		}
		sets = append(sets, "slug=?")
		args = append(args, slug)
	}
	if raw, present := input["logo"]; present {
		logo, err := validOptionalOrganizationURL(raw, "logo", true)
		if err != nil {
			return nil, err
		}
		sets = append(sets, "logo=?")
		args = append(args, nullableStringSQLValue(logo))
	}
	if raw, present := input["taskTracker"]; present {
		tracker, ok := raw.(string)
		if !ok || (tracker != "superset" && tracker != "linear") {
			return nil, newTRPCError("BAD_REQUEST", "taskTracker must be superset or linear", 400)
		}
		if tracker == "linear" {
			return nil, newTRPCError("PRECONDITION_FAILED", "Connect your Linear account before tracking tasks in Linear.", 412)
		}
		sets = append(sets, "task_tracker=?")
		args = append(args, tracker)
	}
	if len(sets) > 0 {
		args = append(args, organizationID)
		if _, err := s.auth.db.ExecContext(ctx, `UPDATE organizations SET `+strings.Join(sets, ",")+` WHERE id=?`, args...); err != nil {
			if isSQLiteSequenceConflict(err) {
				return nil, newTRPCError("BAD_REQUEST", "This slug is already taken", 400)
			}
			return nil, err
		}
	}
	org, err := organizationByID(ctx, s.auth.db, organizationID)
	if err != nil {
		return nil, err
	}
	if org == nil {
		return nil, newTRPCError("NOT_FOUND", "Organization not found", 404)
	}
	return organizationWire(*org), nil
}

func organizationListTeamsAPI(s *Server, ctx context.Context, user *User, organizationID string) (any, error) {
	if err := requireActiveOrganizationSelected(organizationID); err != nil {
		return nil, err
	}
	member, err := s.auth.IsOrganizationMember(ctx, user.ID, organizationID)
	if err != nil {
		return nil, err
	}
	if !member {
		return nil, newTRPCError("FORBIDDEN", "Not a member of this organization", 403)
	}
	teamRows, err := s.auth.db.QueryContext(ctx, `SELECT t.id,t.name,t.slug,t.created_at,ts.key FROM teams t LEFT JOIN task_sequences ts ON ts.team_id=t.id WHERE t.organization_id=? ORDER BY lower(t.name),t.id`, organizationID)
	if err != nil {
		return nil, err
	}
	type teamRecord struct {
		id, name, slug string
		createdAt      int64
		taskKey        sql.NullString
	}
	teams := []teamRecord{}
	for teamRows.Next() {
		var team teamRecord
		if scanErr := teamRows.Scan(&team.id, &team.name, &team.slug, &team.createdAt, &team.taskKey); scanErr != nil {
			teamRows.Close()
			return nil, scanErr
		}
		teams = append(teams, team)
	}
	if err := teamRows.Close(); err != nil {
		return nil, err
	}
	if err := teamRows.Err(); err != nil {
		return nil, err
	}
	memberRows, err := s.auth.db.QueryContext(ctx, `SELECT id,team_id,user_id,created_at FROM team_members WHERE organization_id=? ORDER BY created_at,id`, organizationID)
	if err != nil {
		return nil, err
	}
	membersByTeam := map[string][]map[string]any{}
	for memberRows.Next() {
		var id, teamID, userID string
		var created sql.NullInt64
		if scanErr := memberRows.Scan(&id, &teamID, &userID, &created); scanErr != nil {
			memberRows.Close()
			return nil, scanErr
		}
		membersByTeam[teamID] = append(membersByTeam[teamID], map[string]any{"id": id, "userId": userID, "createdAt": nullIntTime(created)})
	}
	if err := memberRows.Close(); err != nil {
		return nil, err
	}
	if err := memberRows.Err(); err != nil {
		return nil, err
	}
	out := make([]map[string]any, 0, len(teams))
	for _, team := range teams {
		members := membersByTeam[team.id]
		if members == nil {
			members = []map[string]any{}
		}
		out = append(out, map[string]any{"id": team.id, "name": team.name, "slug": team.slug, "taskKey": nullSQLString(team.taskKey), "createdAt": isoTime(team.createdAt), "members": members})
	}
	return out, nil
}

func organizationRoleLevel(role string) int {
	switch role {
	case "owner":
		return 2
	case "admin":
		return 1
	default:
		return 0
	}
}

func organizationCanModifyRole(actorRole, targetRole string) bool {
	return organizationRoleLevel(actorRole) >= organizationRoleLevel(targetRole) && actorRole != "member"
}

func organizationUpdateMemberRoleAPI(s *Server, ctx context.Context, user *User, input map[string]any) (any, error) {
	organizationID, err := requiredUUID(input, "organizationId")
	if err != nil {
		return nil, newTRPCError("BAD_REQUEST", "organizationId must be a valid UUID", 400)
	}
	memberID, err := requiredUUID(input, "memberId")
	if err != nil {
		return nil, newTRPCError("BAD_REQUEST", "memberId must be a valid UUID", 400)
	}
	role, _ := input["role"].(string)
	if role != "owner" && role != "admin" && role != "member" {
		return nil, newTRPCError("BAD_REQUEST", "role must be owner, admin, or member", 400)
	}
	// The role check-then-write sequence must share one transaction: the
	// control plane runs on a single SQLite connection, so a transaction is
	// the only serialization point keeping two concurrent demotions from
	// both observing ownerCount==2 and bricking the org to zero owners.
	tx, err := s.auth.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	members, err := organizationMembersWith(ctx, tx, organizationID)
	if err != nil {
		return nil, err
	}
	var target *organizationMemberRecord
	var actor *organizationMemberRecord
	ownerCount := 0
	for i := range members {
		member := &members[i]
		if member.id() == memberID {
			target = member
		}
		if member.UserID == user.ID {
			actor = member
		}
		if member.Role == "owner" {
			ownerCount++
		}
	}
	if target == nil {
		return nil, newTRPCError("NOT_FOUND", "Member not found", 404)
	}
	if actor == nil {
		return nil, newTRPCError("FORBIDDEN", "You are not a member of this organization", 403)
	}
	if actor.Role == "admin" && target.Role == "owner" {
		return nil, newTRPCError("FORBIDDEN", "Admins cannot modify owners", 403)
	}
	if actor.Role == "admin" && role == "owner" {
		return nil, newTRPCError("FORBIDDEN", "Admins cannot promote members to owner", 403)
	}
	if actor.Role == "member" {
		return nil, newTRPCError("FORBIDDEN", "Members cannot modify roles", 403)
	}
	if target.Role == "owner" && ownerCount == 1 && role != "owner" {
		return nil, newTRPCError("FORBIDDEN", "Cannot demote the last owner. Promote someone else first.", 403)
	}
	if _, err := tx.ExecContext(ctx, `UPDATE organization_members SET role=? WHERE organization_id=? AND user_id=?`, role, organizationID, target.UserID); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	target.Role = role
	return organizationMemberWire(*target), nil
}

func organizationRemovalEffectsTx(ctx context.Context, tx *sql.Tx, organizationID, userID string) (automations int, hosts int, err error) {
	rows, err := tx.QueryContext(ctx, `SELECT id FROM automations WHERE organization_id=? AND owner_user_id=? AND archived_at IS NULL`, organizationID, userID)
	if err != nil {
		return 0, 0, err
	}
	automationIDs := []string{}
	for rows.Next() {
		var id string
		if scanErr := rows.Scan(&id); scanErr != nil {
			rows.Close()
			return 0, 0, scanErr
		}
		automationIDs = append(automationIDs, id)
	}
	if err := rows.Close(); err != nil {
		return 0, 0, err
	}
	if err := rows.Err(); err != nil {
		return 0, 0, err
	}
	automations = len(automationIDs)
	for _, id := range automationIDs {
		if _, err := tx.ExecContext(ctx, `UPDATE automations SET enabled=0,updated_at=? WHERE id=?`, nowMillis(), id); err != nil {
			return 0, 0, err
		}
	}

	accessRows, err := tx.QueryContext(ctx, `SELECT host_id,user_id,role FROM user_hosts WHERE organization_id=?`, organizationID)
	if err != nil {
		return automations, 0, err
	}
	type access struct{ hostID, userID, role string }
	accesses := []access{}
	for accessRows.Next() {
		var row access
		if scanErr := accessRows.Scan(&row.hostID, &row.userID, &row.role); scanErr != nil {
			accessRows.Close()
			return automations, 0, scanErr
		}
		accesses = append(accesses, row)
	}
	if err := accessRows.Close(); err != nil {
		return automations, 0, err
	}
	if err := accessRows.Err(); err != nil {
		return automations, 0, err
	}
	remainingRows, err := tx.QueryContext(ctx, `SELECT user_id FROM organization_members WHERE organization_id=? AND user_id<>?`, organizationID, userID)
	if err != nil {
		return automations, 0, err
	}
	remaining := map[string]bool{}
	for remainingRows.Next() {
		var id string
		if scanErr := remainingRows.Scan(&id); scanErr != nil {
			remainingRows.Close()
			return automations, 0, scanErr
		}
		remaining[id] = true
	}
	if err := remainingRows.Close(); err != nil {
		return automations, 0, err
	}
	if err := remainingRows.Err(); err != nil {
		return automations, 0, err
	}
	keptOwners := map[string]bool{}
	reachable := map[string]bool{}
	for _, row := range accesses {
		if row.role == "owner" && row.userID != userID && remaining[row.userID] {
			keptOwners[row.hostID] = true
		}
		if row.userID == userID {
			reachable[row.hostID] = true
		}
	}
	orphaned := []string{}
	for hostID := range reachable {
		if !keptOwners[hostID] {
			orphaned = append(orphaned, hostID)
		}
	}
	hosts = len(orphaned)
	for _, hostID := range orphaned {
		if _, err := tx.ExecContext(ctx, `DELETE FROM hosts WHERE organization_id=? AND machine_id=?`, organizationID, hostID); err != nil {
			return automations, hosts, err
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM user_hosts WHERE organization_id=? AND host_id=?`, organizationID, hostID); err != nil {
			return automations, hosts, err
		}
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM user_hosts WHERE organization_id=? AND user_id=?`, organizationID, userID); err != nil {
		return automations, hosts, err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM channel_members WHERE actor_id=? AND channel_id IN (SELECT id FROM channels WHERE organization_id=?)`, userID, organizationID); err != nil {
		return automations, hosts, err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM channel_thread_follows WHERE actor_id=? AND channel_id IN (SELECT id FROM channels WHERE organization_id=?)`, userID, organizationID); err != nil {
		return automations, hosts, err
	}
	return automations, hosts, nil
}

func organizationRemoveMemberAPI(s *Server, ctx context.Context, user *User, input map[string]any) (any, error) {
	organizationID, err := requiredUUID(input, "organizationId")
	if err != nil {
		return nil, newTRPCError("BAD_REQUEST", "organizationId must be a valid UUID", 400)
	}
	targetUserID, err := requiredUUID(input, "userId")
	if err != nil {
		return nil, newTRPCError("BAD_REQUEST", "userId must be a valid UUID", 400)
	}
	// Same TOCTOU discipline as role updates: the owner-count check is only
	// race-free when the enumeration shares the mutation transaction.
	tx, err := s.auth.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	members, err := organizationMembersWith(ctx, tx, organizationID)
	if err != nil {
		return nil, err
	}
	var target *organizationMemberRecord
	var actor *organizationMemberRecord
	ownerCount := 0
	for i := range members {
		member := &members[i]
		if member.UserID == targetUserID {
			target = member
		}
		if member.UserID == user.ID {
			actor = member
		}
		if member.Role == "owner" {
			ownerCount++
		}
	}
	if target == nil {
		return nil, newTRPCError("NOT_FOUND", "Member not found", 404)
	}
	if actor == nil {
		return nil, newTRPCError("FORBIDDEN", "You are not a member of this organization", 403)
	}
	isSelf := target.UserID == user.ID
	canRemove := !isSelf && organizationCanModifyRole(actor.Role, target.Role) && !(target.Role == "owner" && ownerCount == 1)
	if !canRemove {
		if isSelf {
			return nil, newTRPCError("FORBIDDEN", "Cannot remove yourself", 403)
		}
		if target.Role == "owner" && ownerCount == 1 {
			return nil, newTRPCError("FORBIDDEN", "Cannot remove the last owner. Transfer ownership first.", 403)
		}
		return nil, newTRPCError("FORBIDDEN", "You don't have permission to remove this member", 403)
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM organization_members WHERE organization_id=? AND user_id=?`, organizationID, targetUserID); err != nil {
		return nil, err
	}
	automationCount, hostCount, err := organizationRemovalEffectsTx(ctx, tx, organizationID, targetUserID)
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return map[string]any{"success": true, "cleanup": map[string]any{"automations": automationCount, "hosts": hostCount}}, nil
}
