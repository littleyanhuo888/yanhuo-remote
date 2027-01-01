package control

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
)

type hostSharingMembership struct {
	OrganizationID string
	UserID         string
	HostID         string
	Role           string
	CreatedAt      int64
	UpdatedAt      int64
}

func scanHostSharingMembership(scanner interface{ Scan(...any) error }) (*hostSharingMembership, error) {
	var row hostSharingMembership
	if err := scanner.Scan(&row.OrganizationID, &row.UserID, &row.HostID, &row.Role, &row.CreatedAt, &row.UpdatedAt); err != nil {
		return nil, err
	}
	return &row, nil
}

const hostSharingMembershipSelect = `SELECT organization_id,user_id,host_id,role,created_at,updated_at FROM user_hosts`

type hostSharingRowQuerier interface {
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
}

func hostSharingMembershipWith(ctx context.Context, q hostSharingRowQuerier, organizationID, userID, hostID string) (*hostSharingMembership, error) {
	row, err := scanHostSharingMembership(q.QueryRowContext(ctx, hostSharingMembershipSelect+` WHERE organization_id=? AND user_id=? AND host_id=?`, organizationID, userID, hostID))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return row, err
}

func hostSharingHostWith(ctx context.Context, q hostSharingRowQuerier, organizationID, hostID string) (*Host, error) {
	host, err := scanHost(q.QueryRowContext(ctx, `SELECT `+hostColumns+` FROM hosts WHERE organization_id=? AND machine_id=?`, organizationID, hostID))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, newTRPCError("NOT_FOUND", "Host not found in this organization", 404)
	}
	return host, err
}

func hostSharingOrgMemberWith(ctx context.Context, q hostSharingRowQuerier, userID, organizationID string) (bool, error) {
	var count int
	if err := q.QueryRowContext(ctx, `SELECT COUNT(*) FROM organization_members WHERE user_id=? AND organization_id=?`, userID, organizationID).Scan(&count); err != nil {
		return false, err
	}
	return count > 0, nil
}

func requireHostSharingOwnerWith(ctx context.Context, q hostSharingRowQuerier, userID, organizationID, hostID string) (*Host, error) {
	host, err := hostSharingHostWith(ctx, q, organizationID, hostID)
	if err != nil {
		return nil, err
	}
	access, err := hostSharingMembershipWith(ctx, q, organizationID, userID, hostID)
	if err != nil {
		return nil, err
	}
	if access == nil || access.Role != "owner" {
		return nil, newTRPCError("FORBIDDEN", "Only host owners can change membership", 403)
	}
	return host, nil
}

func hostSharingWire(row *hostSharingMembership) map[string]any {
	return map[string]any{
		"organizationId": row.OrganizationID,
		"userId":         row.UserID,
		"hostId":         row.HostID,
		"role":           row.Role,
		"createdAt":      isoTime(row.CreatedAt),
		"updatedAt":      isoTime(row.UpdatedAt),
	}
}

func validHostSharingRole(role string) bool {
	return role == "owner" || role == "member"
}

func hostSharingExactString(input map[string]any, key string) (string, error) {
	raw, exists := input[key]
	if !exists || raw == nil {
		return "", newTRPCError("BAD_REQUEST", key+" is required", 400)
	}
	value, ok := raw.(string)
	if !ok || value == "" {
		return "", newTRPCError("BAD_REQUEST", key+" is required", 400)
	}
	return value, nil
}

func hostSharingRoleInput(input map[string]any, defaultRole string, required bool) (string, error) {
	raw, exists := input["role"]
	if !exists || raw == nil {
		if required {
			return "", newTRPCError("BAD_REQUEST", "role is required", 400)
		}
		return defaultRole, nil
	}
	role, ok := raw.(string)
	if !ok || !validHostSharingRole(role) {
		return "", newTRPCError("BAD_REQUEST", "role must be owner or member", 400)
	}
	return role, nil
}

func hostSharingHostID(input map[string]any) (string, error) {
	// Upstream validates only z.string().min(1): machine IDs are opaque host-
	// supplied text, so do not add a self-hosted length or character policy.
	return hostSharingExactString(input, "hostId")
}

func hostSharingUserID(input map[string]any) (string, error) {
	userID, err := hostSharingExactString(input, "userId")
	if err != nil {
		return "", err
	}
	if !validZUUIDString(userID) {
		return "", newTRPCError("BAD_REQUEST", "userId must be a UUID", 400)
	}
	return userID, nil
}

func (s *Server) requireHostSharingOwner(ctx context.Context, userID, organizationID, hostID string) (*Host, error) {
	return requireHostSharingOwnerWith(ctx, s.auth.db, userID, organizationID, hostID)
}

func (s *Server) requireHostSharingOrg(ctx context.Context, userID, organizationID string) error {
	if err := requireActiveOrganizationSelected(organizationID); err != nil {
		return err
	}
	member, err := s.auth.IsOrganizationMember(ctx, userID, organizationID)
	if err != nil {
		return err
	}
	if !member {
		return newTRPCError("FORBIDDEN", "Not a member of this organization", 403)
	}
	return nil
}

func (s *Server) hostSharingMembership(ctx context.Context, organizationID, userID, hostID string) (*hostSharingMembership, error) {
	return hostSharingMembershipWith(ctx, s.auth.db, organizationID, userID, hostID)
}

func localMutationTxid() int64 { return nowMillis() }

func (s *Server) hostListMembersAPI(ctx context.Context, user *User, activeOrganizationID string) (any, error) {
	organizationID := strings.TrimSpace(activeOrganizationID)
	if err := s.requireHostSharingOrg(ctx, user.ID, organizationID); err != nil {
		return nil, err
	}
	rows, err := s.auth.db.QueryContext(ctx, `SELECT organization_id,user_id,host_id,role,created_at,updated_at FROM user_hosts WHERE organization_id=? ORDER BY host_id,user_id`, organizationID)
	if err != nil {
		return nil, err
	}
	memberships := []*hostSharingMembership{}
	for rows.Next() {
		row, scanErr := scanHostSharingMembership(rows)
		if scanErr != nil {
			rows.Close()
			return nil, scanErr
		}
		memberships = append(memberships, row)
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := make([]map[string]any, 0, len(memberships))
	for _, row := range memberships {
		out = append(out, map[string]any{
			"hostId":    row.HostID,
			"userId":    row.UserID,
			"role":      row.Role,
			"createdAt": isoTime(row.CreatedAt),
		})
	}
	return out, nil
}

func (s *Server) hostSharedUsersAPI(ctx context.Context, user *User, activeOrganizationID string, input map[string]any) (any, error) {
	organizationID := strings.TrimSpace(activeOrganizationID)
	if err := s.requireHostSharingOrg(ctx, user.ID, organizationID); err != nil {
		return nil, err
	}
	hostID, err := hostSharingHostID(input)
	if err != nil {
		return nil, err
	}
	// Reading the share list is itself host-gated. Otherwise the endpoint would
	// disclose exactly which organization members can reach a private machine.
	allowed, err := s.auth.UserHasHost(ctx, user.ID, organizationID, hostID)
	if err != nil {
		return nil, err
	}
	if !allowed {
		var exists int
		if err := s.auth.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM hosts WHERE organization_id=? AND machine_id=?`, organizationID, hostID).Scan(&exists); err != nil {
			return nil, err
		}
		if exists == 0 {
			return nil, newTRPCError("NOT_FOUND", "Host not found in this organization", 404)
		}
		return nil, newTRPCError("FORBIDDEN", "No access to this host", 403)
	}
	rows, err := s.auth.db.QueryContext(ctx, hostSharingMembershipSelect+` WHERE organization_id=? AND host_id=? ORDER BY user_id`, organizationID, hostID)
	if err != nil {
		return nil, err
	}
	memberships := []*hostSharingMembership{}
	for rows.Next() {
		row, scanErr := scanHostSharingMembership(rows)
		if scanErr != nil {
			rows.Close()
			return nil, scanErr
		}
		memberships = append(memberships, row)
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := make([]map[string]any, 0, len(memberships))
	for _, row := range memberships {
		out = append(out, hostSharingWire(row))
	}
	return out, nil
}

func (s *Server) hostAddMemberAPI(ctx context.Context, user *User, activeOrganizationID string, input map[string]any) (any, error) {
	organizationID := strings.TrimSpace(activeOrganizationID)
	if err := s.requireHostSharingOrg(ctx, user.ID, organizationID); err != nil {
		return nil, err
	}
	hostID, err := hostSharingHostID(input)
	if err != nil {
		return nil, err
	}
	targetUserID, err := hostSharingUserID(input)
	if err != nil {
		return nil, err
	}
	role, err := hostSharingRoleInput(input, "member", false)
	if err != nil {
		return nil, err
	}

	tx, err := s.auth.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	callerStillMember, err := hostSharingOrgMemberWith(ctx, tx, user.ID, organizationID)
	if err != nil {
		return nil, err
	}
	if !callerStillMember {
		return nil, newTRPCError("FORBIDDEN", "Not a member of this organization", 403)
	}
	if _, err := requireHostSharingOwnerWith(ctx, tx, user.ID, organizationID, hostID); err != nil {
		return nil, err
	}
	targetIsMember, err := hostSharingOrgMemberWith(ctx, tx, targetUserID, organizationID)
	if err != nil {
		return nil, err
	}
	if !targetIsMember {
		return nil, newTRPCError("BAD_REQUEST", "User is not a member of this organization", 400)
	}
	now := nowMillis()
	_, err = tx.ExecContext(ctx, `INSERT INTO user_hosts(organization_id,user_id,host_id,role,created_at,updated_at) VALUES(?,?,?,?,?,?)`, organizationID, targetUserID, hostID, role, now, now)
	if err != nil {
		if isSQLiteSequenceConflict(err) {
			return nil, newTRPCError("CONFLICT", "User already has access to this host", 409)
		}
		return nil, err
	}
	row, err := hostSharingMembershipWith(ctx, tx, organizationID, targetUserID, hostID)
	if err != nil || row == nil {
		return nil, fmt.Errorf("inserted host membership could not be read back: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	out := hostSharingWire(row)
	out["txid"] = localMutationTxid()
	return out, nil
}

func (s *Server) hostRemoveMemberAPI(ctx context.Context, user *User, activeOrganizationID string, input map[string]any) (any, error) {
	organizationID := strings.TrimSpace(activeOrganizationID)
	if err := s.requireHostSharingOrg(ctx, user.ID, organizationID); err != nil {
		return nil, err
	}
	hostID, err := hostSharingHostID(input)
	if err != nil {
		return nil, err
	}
	targetUserID, err := hostSharingUserID(input)
	if err != nil {
		return nil, err
	}
	tx, err := s.auth.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	callerStillMember, err := hostSharingOrgMemberWith(ctx, tx, user.ID, organizationID)
	if err != nil {
		return nil, err
	}
	if !callerStillMember {
		return nil, newTRPCError("FORBIDDEN", "Not a member of this organization", 403)
	}
	host, err := requireHostSharingOwnerWith(ctx, tx, user.ID, organizationID, hostID)
	if err != nil {
		return nil, err
	}
	if host.CreatedByUserID != nil && *host.CreatedByUserID == targetUserID {
		return nil, newTRPCError("BAD_REQUEST", "This user runs the host service for this device and can't be removed.", 400)
	}
	target, err := hostSharingMembershipWith(ctx, tx, organizationID, targetUserID, hostID)
	if err != nil {
		return nil, err
	}
	if target == nil {
		if err := tx.Commit(); err != nil {
			return nil, err
		}
		return map[string]any{"success": true, "txid": nil}, nil
	}
	if target.Role == "owner" {
		var otherOwners int
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM user_hosts WHERE organization_id=? AND host_id=? AND role='owner' AND user_id<>?`, organizationID, hostID, targetUserID).Scan(&otherOwners); err != nil {
			return nil, err
		}
		if otherOwners == 0 {
			return nil, newTRPCError("BAD_REQUEST", "A host must have at least one owner.", 400)
		}
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM user_hosts WHERE organization_id=? AND user_id=? AND host_id=?`, organizationID, targetUserID, hostID); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return map[string]any{"success": true, "txid": localMutationTxid()}, nil
}

func (s *Server) hostSetMemberRoleAPI(ctx context.Context, user *User, activeOrganizationID string, input map[string]any) (any, error) {
	organizationID := strings.TrimSpace(activeOrganizationID)
	if err := s.requireHostSharingOrg(ctx, user.ID, organizationID); err != nil {
		return nil, err
	}
	hostID, err := hostSharingHostID(input)
	if err != nil {
		return nil, err
	}
	targetUserID, err := hostSharingUserID(input)
	if err != nil {
		return nil, err
	}
	role, err := hostSharingRoleInput(input, "", true)
	if err != nil {
		return nil, err
	}
	tx, err := s.auth.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	callerStillMember, err := hostSharingOrgMemberWith(ctx, tx, user.ID, organizationID)
	if err != nil {
		return nil, err
	}
	if !callerStillMember {
		return nil, newTRPCError("FORBIDDEN", "Not a member of this organization", 403)
	}
	host, err := requireHostSharingOwnerWith(ctx, tx, user.ID, organizationID, hostID)
	if err != nil {
		return nil, err
	}
	if role == "member" && host.CreatedByUserID != nil && *host.CreatedByUserID == targetUserID {
		return nil, newTRPCError("BAD_REQUEST", "This user runs the host service for this device and must remain an owner.", 400)
	}
	target, err := hostSharingMembershipWith(ctx, tx, organizationID, targetUserID, hostID)
	if err != nil {
		return nil, err
	}
	if target == nil {
		return nil, newTRPCError("NOT_FOUND", "User is not a member of this host", 404)
	}
	if role == "member" && target.Role == "owner" {
		var otherOwners int
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM user_hosts WHERE organization_id=? AND host_id=? AND role='owner' AND user_id<>?`, organizationID, hostID, targetUserID).Scan(&otherOwners); err != nil {
			return nil, err
		}
		if otherOwners == 0 {
			return nil, newTRPCError("BAD_REQUEST", "A host must have at least one owner.", 400)
		}
	}
	if _, err := tx.ExecContext(ctx, `UPDATE user_hosts SET role=?,updated_at=? WHERE organization_id=? AND user_id=? AND host_id=?`, role, nowMillis(), organizationID, targetUserID, hostID); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return map[string]any{"success": true, "txid": localMutationTxid()}, nil
}

func (s *Server) hostSetCloudWorkspaceAccessAPI(ctx context.Context, user *User, input map[string]any) (any, error) {
	organizationID, err := hostSharingExactString(input, "organizationId")
	if err != nil {
		return nil, err
	}
	if !validZUUIDString(organizationID) {
		return nil, newTRPCError("BAD_REQUEST", "organizationId must be a UUID", 400)
	}
	machineID, err := hostSharingExactString(input, "machineId")
	if err != nil {
		return nil, err
	}
	rawAllowed, exists := input["allowed"]
	if !exists {
		return nil, newTRPCError("BAD_REQUEST", "allowed is required", 400)
	}
	allowed, ok := rawAllowed.(bool)
	if !ok {
		return nil, newTRPCError("BAD_REQUEST", "allowed must be a boolean", 400)
	}
	tx, err := s.auth.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	member, err := hostSharingOrgMemberWith(ctx, tx, user.ID, organizationID)
	if err != nil {
		return nil, err
	}
	if !member {
		return nil, newTRPCError("FORBIDDEN", "No access to this host", 403)
	}
	// Upstream's cloud-workspace switch checks only the caller's owner access
	// row (joined to organization membership), not whether the host row can be
	// found first. In particular a missing host is indistinguishable from no
	// access and therefore remains FORBIDDEN rather than becoming enumerable.
	var ownerRows int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM user_hosts uh JOIN organization_members om ON om.organization_id=uh.organization_id AND om.user_id=uh.user_id WHERE uh.organization_id=? AND uh.host_id=? AND uh.user_id=? AND uh.role='owner'`, organizationID, machineID, user.ID).Scan(&ownerRows); err != nil {
		return nil, err
	}
	if ownerRows == 0 {
		return nil, newTRPCError("FORBIDDEN", "Only the host owner can let cloud workspaces reach it", 403)
	}
	value := 0
	if allowed {
		value = 1
	}
	if _, err := tx.ExecContext(ctx, `UPDATE hosts SET allow_cloud_workspaces=?,updated_at=? WHERE organization_id=? AND machine_id=?`, value, nowMillis(), organizationID, machineID); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return map[string]any{"allowed": allowed}, nil
}
