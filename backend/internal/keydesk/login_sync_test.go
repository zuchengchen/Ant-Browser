package keydesk

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"ant-chrome/backend/internal/keydesk/store"
)

func TestLoginResultWaitsForCompatibleKeyPouch(t *testing.T) {
	c, f, _ := loginFixture(t)
	ctx := context.Background()
	var supported atomic.Bool
	var pulls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.URL.Path != "/api/desktop/pull" {
			t.Error("unexpected request", r.Method, r.URL.Path)
			w.WriteHeader(400)
			return
		}
		pulls.Add(1)
		if supported.Load() {
			w.Header().Set("X-Key-Login-Result", "1")
		}
		_ = json.NewEncoder(w).Encode(store.DesktopPage{Cursor: f.cursor})
	}))
	defer server.Close()
	c.http, c.site = server.Client(), server.URL
	pull := func() {
		t.Helper()
		c.mu.Lock()
		defer c.mu.Unlock()
		var page store.DesktopPage
		if err := c.call(true)(ctx, "pull", store.DesktopBatch{Cursor: f.cursor}, &page); err != nil || page.Cursor != f.cursor {
			t.Fatal("pull did not return the expected cursor", err)
		}
	}
	pull()
	f.exec("UPDATE desktop_context SET op=?,device='test',actor=7", newID())
	f.exec("UPDATE record SET login_status='success',version=version+1 WHERE id=1")
	f.exec("INSERT INTO desk_login_results SELECT op FROM desktop_context")
	f.exec("UPDATE desktop_context SET op=?", newID())
	f.exec("UPDATE record SET prefix='independent' WHERE id=2")
	f.exec(resetContext)
	independent, err := f.batch(ctx)
	if err != nil || independent.LoginResult || len(independent.Edits) != 1 || independent.Edits[0].ID != "2" {
		t.Fatal("other records must still sync", err)
	}
	if err = f.finish(ctx, independent, nil); err != nil {
		t.Fatal(err)
	}
	pending, err := f.batch(ctx)
	if err != nil || pending.Op != "" {
		t.Fatal("sent a login verdict to a legacy server", err)
	}
	f.check("EXISTS(SELECT 1 FROM desk_login_results JOIN desk_pending USING(op) WHERE id='1')")
	supported.Store(true)
	pull()
	guarded, err := f.batch(ctx)
	if err != nil || !guarded.LoginResult || len(guarded.Edits) != 1 || guarded.Edits[0].Next["login_status"] != "success" {
		t.Fatal("login result lost its revision constraint", err)
	}
	supported.Store(false)
	pull()
	if b, err := f.batch(ctx); err != nil || b.Op != "" || pulls.Load() != 3 {
		t.Fatal("capability survived a server downgrade", err)
	}
}

func TestResolveStaleLoginResultThroughControl(t *testing.T) {
	f := testRecovery(t)
	ctx := context.Background()
	c := &Client{ctx: ctx, v: f.vault, status: Status{State: "online"}, emit: func(string, any) {}}
	f.exec("DELETE FROM desk_kv WHERE key='recovery'")
	f.loginResultSync = true
	record, err := f.st.GetRecord(ctx, 1, true)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.beginLocalWrite(false); err != nil {
		t.Fatal(err)
	}
	if err := f.st.UpdateDesktopLoginResult(ctx, f.user.ID, record.ID, record.Version, record.LoginStatus, "success", false); err != nil {
		t.Fatal(err)
	}
	f.exec(resetContext)
	batch, err := f.batch(ctx)
	if err != nil || !batch.LoginResult || len(batch.Edits) != 1 {
		t.Fatal("expected one queued login result", err)
	}
	edit := batch.Edits[0]
	website := maps.Clone(edit.Base)
	website["version"] = record.Version + 1
	website["password"] = "updated-website-fixture"
	conflict := &store.DesktopConflict{DesktopEdit: edit, Remote: website, Fields: []string{"login_status"}, Reason: "网站记录已更新"}
	if err := f.finish(ctx, batch, conflict); err != nil {
		t.Fatal(err)
	}
	latest := maps.Clone(website)
	latest["version"] = record.Version + 2
	latest["prefix"] = "latest website prefix"
	cursor := f.cursor
	cursor.Seq++
	cursor.Token = newID()
	if err := f.applyPage(ctx, store.DesktopPage{Cursor: cursor, Changes: []store.DesktopChange{{
		Seq: cursor.Seq, Token: cursor.Token, Kind: edit.Kind, ID: edit.ID, UID: edit.UID, Data: json.RawMessage(encode(latest)),
	}}}); err != nil {
		t.Fatal(err)
	}

	listed, err := c.Control("conflicts", "{}")
	if err != nil {
		t.Fatal(err)
	}
	var result struct {
		Items []struct {
			ID                     string `json:"id"`
			RequiresWebsiteVersion bool   `json:"requiresWebsiteVersion"`
		} `json:"items"`
	}
	if err := json.Unmarshal([]byte(listed), &result); err != nil || len(result.Items) != 1 ||
		result.Items[0].ID != batch.Op || !result.Items[0].RequiresWebsiteVersion {
		t.Fatal("persisted login conflict did not require the website version", err)
	}
	resolve := func(side string) error {
		_, err := c.Control("resolve", encode(params{ID: batch.Op, Choices: map[string]string{"login_status": side}}))
		return err
	}
	if err := resolve("local"); !errors.Is(err, errStaleLoginResult) {
		t.Fatal("expected the stale login result error through Control", err)
	}
	f.check(`EXISTS(SELECT 1 FROM desk_conflict JOIN desk_pending USING(op) JOIN desk_login_results USING(op))
		AND EXISTS(SELECT 1 FROM record WHERE id=1 AND login_status='success')
		AND NOT EXISTS(SELECT 1 FROM desktop_event WHERE json_extract(body,'$.type')='resolution')`)
	if err := resolve("remote"); err != nil {
		t.Fatal(err)
	}
	f.check(`NOT EXISTS(SELECT 1 FROM desk_conflict) AND NOT EXISTS(SELECT 1 FROM desk_login_results)
		AND NOT EXISTS(SELECT 1 FROM desk_pending WHERE kind='record')
		AND EXISTS(SELECT 1 FROM desktop_event WHERE json_extract(body,'$.type')='resolution'
			AND json_extract(body,'$.conflict.next.login_status')='success' AND json_extract(body,'$.result.login_status')='unverified')`)
	if err := f.applyPage(ctx, store.DesktopPage{Cursor: cursor}); err != nil {
		t.Fatal(err)
	}
	f.check(`NOT EXISTS(SELECT 1 FROM desk_dirty)
		AND EXISTS(SELECT 1 FROM record WHERE id=1 AND login_status='unverified'
			AND password='updated-website-fixture' AND prefix='latest website prefix')`)
}
