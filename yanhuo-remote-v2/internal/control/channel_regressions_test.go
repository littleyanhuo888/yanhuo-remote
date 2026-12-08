package control

import (
	"context"
	"path/filepath"
	"strings"
	"testing"
)

func newChannelTestStore(t *testing.T) (*AuthStore, string, string, string) {
	t.Helper()
	ctx := context.Background()
	store, err := OpenAuthStore(ctx, filepath.Join(t.TempDir(), "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	user, err := store.DefaultUser(ctx)
	if err != nil {
		t.Fatal(err)
	}
	orgID, err := store.FirstOrganization(ctx, user.ID)
	if err != nil {
		t.Fatal(err)
	}
	channelID, err := store.CreateChannel(ctx, user.ID, orgID, "regression-test", nil, "public", nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { store.Close() })
	return store, user.ID, orgID, channelID
}

func TestDeleteThreadReplyRestoresParentCountersAndClearsPayload(t *testing.T) {
	ctx := context.Background()
	store, userID, _, channelID := newChannelTestStore(t)
	root, err := store.SendChannelMessage(ctx, userID, channelID, "root", nil, "", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	rootID := root["id"].(string)
	reply, err := store.SendChannelMessage(ctx, userID, channelID, "reply", &rootID, "", []string{userID}, nil)
	if err != nil {
		t.Fatal(err)
	}
	replyID := reply["id"].(string)
	parent, err := store.messageByID(ctx, rootID)
	if err != nil {
		t.Fatal(err)
	}
	if parent.ReplyCount != 1 || parent.LastReplyAt == nil {
		t.Fatalf("before parent count=%d last=%v", parent.ReplyCount, parent.LastReplyAt)
	}
	deleted, updatedParent, err := store.DeleteChannelMessage(ctx, userID, replyID)
	if err != nil {
		t.Fatal(err)
	}
	if deleted.Body != "" || deleted.DeletedAt == nil || len(deleted.MentionedIDs) != 0 || deleted.Broadcast != nil {
		t.Fatalf("deleted row=%+v", deleted)
	}
	if updatedParent == nil || updatedParent.ReplyCount != 0 || updatedParent.LastReplyAt != nil {
		t.Fatalf("parent=%+v", updatedParent)
	}
}

func TestChannelNameUniqueIndexAllowsArchivedReuseAndDM(t *testing.T) {
	ctx := context.Background()
	store, userID, orgID, _ := newChannelTestStore(t)
	if _, err := store.CreateChannel(ctx, userID, orgID, "unique-name", nil, "public", nil); err != nil {
		t.Fatal(err)
	}
	if _, err := store.CreateChannel(ctx, userID, orgID, "unique-name", nil, "public", nil); err == nil || !strings.Contains(err.Error(), "already exists") {
		t.Fatalf("duplicate err=%v", err)
	}
	var firstID string
	if err := store.db.QueryRow(`SELECT id FROM channels WHERE name='unique-name' AND archived_at IS NULL`).Scan(&firstID); err != nil {
		t.Fatal(err)
	}
	if err := store.ArchiveChannel(ctx, userID, firstID); err != nil {
		t.Fatal(err)
	}
	if _, err := store.CreateChannel(ctx, userID, orgID, "unique-name", nil, "public", nil); err != nil {
		t.Fatalf("reuse archived name err=%v", err)
	}
	now := nowMillis()
	if _, err := store.db.Exec(`INSERT INTO channels(id,organization_id,name,kind,visibility,created_at,updated_at) VALUES(?,?,?,?,?,?,?)`, "00000000-0000-4000-8000-0000000000da", orgID, "unique-name", "dm", "private", now, now); err != nil {
		t.Fatalf("dm same name err=%v", err)
	}
}

func TestChannelMembersExposeDevAvatarAndAddRemove(t *testing.T) {
	ctx := context.Background()
	store, userID, orgID, channelID := newChannelTestStore(t)
	agents, err := store.ListAgents(ctx, userID, orgID)
	if err != nil {
		t.Fatal(err)
	}
	agentID := agents[0]["id"].(string)
	added, err := store.AddChannelMembers(ctx, userID, channelID, []string{agentID})
	if err != nil {
		t.Fatal(err)
	}
	if added != 1 {
		t.Fatalf("added=%d", added)
	}
	members, err := store.ListChannelMembers(ctx, userID, channelID)
	if err != nil {
		t.Fatal(err)
	}
	var dev map[string]any
	for _, member := range members {
		if member["actorId"] == agentID {
			dev = member
		}
	}
	if dev == nil || dev["kind"] != "dev" || dev["name"] != "烟火 Bot" {
		t.Fatalf("dev=%v members=%v", dev, members)
	}
	avatar, ok := dev["avatar"].(map[string]any)
	if !ok || avatar["shape"] == nil || avatar["eyes"] == nil || avatar["color"] == nil {
		t.Fatalf("avatar=%v", dev["avatar"])
	}
	if err := store.RemoveChannelMember(ctx, userID, channelID, agentID); err != nil {
		t.Fatal(err)
	}
	members, err = store.ListChannelMembers(ctx, userID, channelID)
	if err != nil {
		t.Fatal(err)
	}
	for _, member := range members {
		if member["actorId"] == agentID {
			t.Fatalf("member still present: %v", member)
		}
	}
}
