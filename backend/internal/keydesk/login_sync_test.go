package keydesk

import (
	"context"
	"encoding/json"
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
