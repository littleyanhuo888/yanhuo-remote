package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
)

const (
	ToolPolicyReadOnly       = "read_only"
	ToolPolicyWorkspaceWrite = "workspace_write"
)

const MetaKeySubagentFallbackModel = "subagents.fallbackDefaultModel"

var ErrSubagentRoleNotFound = errors.New("store: subagent role not found")

type SubagentRole struct {
	ID            string   `json:"id"`
	Name          string   `json:"name"`
	Description   string   `json:"description"`
	SystemPrompt  string   `json:"systemPrompt"`
	DefaultModel  string   `json:"defaultModel,omitempty"`
	DefaultEffort string   `json:"defaultEffort,omitempty"`
	ToolPolicy    string   `json:"toolPolicy"`
	AllowedTools  []string `json:"allowedTools"`
	MaxSteps      int      `json:"maxSteps"`
	Builtin       bool     `json:"builtin"`
	Enabled       bool     `json:"enabled"`
	UpdatedAt     int64    `json:"updatedAt"`
}

func BuiltinSubagentRoles() []SubagentRole {
	return []SubagentRole{
		{
			ID:            "explore",
			Name:          "代码检索与调研",
			Description:   "快速搜索代码库、追踪调用链、回答架构问题；只读，不修改工作区。",
			SystemPrompt:  "你是一个代码检索与调研子代理。只在授权工作区内使用只读工具检索、阅读和追踪代码。回答要直接、证据充分，引用关键文件路径。不要修改任何文件，不要执行写入或破坏性操作。",
			DefaultEffort: "medium",
			ToolPolicy:    ToolPolicyReadOnly,
			AllowedTools:  []string{"read_file", "list_dir", "glob_files", "grep_files"},
			MaxSteps:      20,
			Builtin:       true,
			Enabled:       true,
		},
		{
			ID:            "coder",
			Name:          "编码实现与重构",
			Description:   "独立实现模块、重构代码并运行测试修复问题；可写授权工作区。",
			SystemPrompt:  "你是一个编码实现与重构子代理。在授权工作区内完成明确的编码任务：先阅读相关代码，谨慎编辑，运行必要测试，最后用简洁中文总结变更、验证结果和遗留风险。高危命令必须等待用户审批。",
			DefaultEffort: "medium",
			ToolPolicy:    ToolPolicyWorkspaceWrite,
			AllowedTools:  []string{"read_file", "list_dir", "glob_files", "grep_files", "edit_file", "write_file", "run_command"},
			MaxSteps:      20,
			Builtin:       true,
			Enabled:       true,
		},
		{
			ID:            "reviewer",
			Name:          "代码审查与验证",
			Description:   "用独立模型交叉审查改动、排查缺陷；只读并允许只读 Git 检查。",
			SystemPrompt:  "你是一个代码审查与验证子代理。使用只读文件与 Git 工具审查工作区改动，重点发现正确性、安全性、并发、兼容性与测试缺口。按严重程度列出问题并给出文件位置；不要修改文件。",
			DefaultEffort: "high",
			ToolPolicy:    ToolPolicyReadOnly,
			AllowedTools:  []string{"read_file", "list_dir", "glob_files", "grep_files", "git_inspect"},
			MaxSteps:      20,
			Builtin:       true,
			Enabled:       true,
		},
	}
}

func (s *Store) seedBuiltinSubagentRoles(ctx context.Context) error {
	var count int
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(1) FROM subagent_roles`).Scan(&count); err != nil {
		return err
	}
	if count != 0 {
		return nil
	}
	for _, role := range BuiltinSubagentRoles() {
		if err := s.insertSubagentRole(ctx, role); err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) insertSubagentRole(ctx context.Context, role SubagentRole) error {
	tools, err := json.Marshal(role.AllowedTools)
	if err != nil {
		return err
	}
	if role.MaxSteps <= 0 {
		role.MaxSteps = 20
	}
	now := time.Now().UnixMilli()
	_, err = s.db.ExecContext(ctx, `INSERT INTO subagent_roles(id,name,description,system_prompt,default_model,default_effort,tool_policy,allowed_tools_json,max_steps,builtin,enabled,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
		role.ID, role.Name, role.Description, role.SystemPrompt, nullString(role.DefaultModel), nullString(role.DefaultEffort), role.ToolPolicy, string(tools), role.MaxSteps, boolInt(role.Builtin), boolInt(role.Enabled), now)
	return err
}

func boolInt(v bool) int {
	if v {
		return 1
	}
	return 0
}

func validateSubagentRole(role *SubagentRole) error {
	role.ID = strings.TrimSpace(role.ID)
	role.Name = strings.TrimSpace(role.Name)
	if role.ID == "" || role.Name == "" {
		return errors.New("bad_params: role id and name are required")
	}
	if role.ToolPolicy != ToolPolicyReadOnly && role.ToolPolicy != ToolPolicyWorkspaceWrite {
		return errors.New("bad_params: toolPolicy must be read_only or workspace_write")
	}
	if role.MaxSteps <= 0 {
		role.MaxSteps = 20
	}
	if role.DefaultEffort == "" {
		role.DefaultEffort = "medium"
	}
	return nil
}

func (s *Store) SaveSubagentRole(ctx context.Context, role SubagentRole) (*SubagentRole, error) {
	if err := validateSubagentRole(&role); err != nil {
		return nil, err
	}
	existing, err := s.GetSubagentRole(ctx, role.ID)
	if err != nil && err != ErrSubagentRoleNotFound {
		return nil, err
	}
	if err == ErrSubagentRoleNotFound {
		role.Builtin = false
		role.Enabled = true
		if insertErr := s.insertSubagentRole(ctx, role); insertErr != nil {
			return nil, insertErr
		}
		return s.GetSubagentRole(ctx, role.ID)
	}
	role.Builtin = existing.Builtin
	tools, err := json.Marshal(role.AllowedTools)
	if err != nil {
		return nil, err
	}
	now := time.Now().UnixMilli()
	res, err := s.db.ExecContext(ctx, `UPDATE subagent_roles SET name=?,description=?,system_prompt=?,default_model=?,default_effort=?,tool_policy=?,allowed_tools_json=?,max_steps=?,enabled=?,updated_at=? WHERE id=?`,
		role.Name, role.Description, role.SystemPrompt, nullString(role.DefaultModel), nullString(role.DefaultEffort), role.ToolPolicy, string(tools), role.MaxSteps, boolInt(role.Enabled), now, role.ID)
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, ErrSubagentRoleNotFound
	}
	return s.GetSubagentRole(ctx, role.ID)
}

func (s *Store) DeleteSubagentRole(ctx context.Context, id string) error {
	role, err := s.GetSubagentRole(ctx, id)
	if err != nil {
		return err
	}
	if role.Builtin {
		return fmt.Errorf("bad_params: builtin role %q cannot be deleted", id)
	}
	res, err := s.db.ExecContext(ctx, `DELETE FROM subagent_roles WHERE id=?`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrSubagentRoleNotFound
	}
	return nil
}

func (s *Store) ResetBuiltinSubagentRole(ctx context.Context, id string) (*SubagentRole, error) {
	for _, role := range BuiltinSubagentRoles() {
		if role.ID == id {
			role.UpdatedAt = time.Now().UnixMilli()
			tools, _ := json.Marshal(role.AllowedTools)
			res, err := s.db.ExecContext(ctx, `UPDATE subagent_roles SET name=?,description=?,system_prompt=?,default_model=NULL,default_effort=?,tool_policy=?,allowed_tools_json=?,max_steps=?,enabled=1,updated_at=? WHERE id=? AND builtin=1`,
				role.Name, role.Description, role.SystemPrompt, role.DefaultEffort, role.ToolPolicy, string(tools), role.MaxSteps, role.UpdatedAt, id)
			if err != nil {
				return nil, err
			}
			if n, _ := res.RowsAffected(); n == 0 {
				return nil, ErrSubagentRoleNotFound
			}
			return s.GetSubagentRole(ctx, id)
		}
	}
	return nil, fmt.Errorf("bad_params: unknown builtin role %q", id)
}

func scanSubagentRole(scanner sessionScanner) (*SubagentRole, error) {
	var role SubagentRole
	var defaultModel, defaultEffort, toolsJSON sql.NullString
	var builtin, enabled int
	err := scanner.Scan(&role.ID, &role.Name, &role.Description, &role.SystemPrompt, &defaultModel, &defaultEffort, &role.ToolPolicy, &toolsJSON, &role.MaxSteps, &builtin, &enabled, &role.UpdatedAt)
	if err != nil {
		return nil, err
	}
	role.DefaultModel = defaultModel.String
	role.DefaultEffort = defaultEffort.String
	role.Builtin = builtin != 0
	role.Enabled = enabled != 0
	_ = json.Unmarshal([]byte(toolsJSON.String), &role.AllowedTools)
	if role.AllowedTools == nil {
		role.AllowedTools = []string{}
	}
	return &role, nil
}

const subagentRoleSelect = `SELECT id,name,description,system_prompt,default_model,default_effort,tool_policy,allowed_tools_json,max_steps,builtin,enabled,updated_at FROM subagent_roles`

func (s *Store) GetSubagentRole(ctx context.Context, id string) (*SubagentRole, error) {
	role, err := scanSubagentRole(s.db.QueryRowContext(ctx, subagentRoleSelect+` WHERE id=?`, id))
	if err == sql.ErrNoRows {
		return nil, ErrSubagentRoleNotFound
	}
	return role, err
}

func (s *Store) ListSubagentRoles(ctx context.Context, includeDisabled bool) ([]*SubagentRole, error) {
	query := subagentRoleSelect
	if !includeDisabled {
		query += ` WHERE enabled=1`
	}
	query += ` ORDER BY builtin DESC,id ASC`
	rows, err := s.db.QueryContext(ctx, query)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*SubagentRole{}
	for rows.Next() {
		role, err := scanSubagentRole(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, role)
	}
	return out, rows.Err()
}

func (s *Store) SetMeta(ctx context.Context, key, value string) error {
	if key == "" {
		return fmt.Errorf("store: meta key is required")
	}
	_, err := s.db.ExecContext(ctx, `INSERT OR REPLACE INTO app_meta(key,value,updated_at) VALUES(?,?,?)`, key, value, time.Now().UnixMilli())
	return err
}

func (s *Store) GetMeta(ctx context.Context, key string) (string, error) {
	var value string
	err := s.db.QueryRowContext(ctx, `SELECT value FROM app_meta WHERE key=?`, key).Scan(&value)
	if err == sql.ErrNoRows {
		return "", nil
	}
	return value, err
}
