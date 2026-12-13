package keydesk

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"ant-chrome/backend/internal/keydesk/store"
)

// Each pull waits for the test to release a page. Login must finish even when
// the server cannot return the first page until the login caller is done.
func TestDesktopInitialSyncInBackground(t *testing.T) {
	type pull struct {
		cursor store.DesktopCursor
		size   string
		reply  chan store.DesktopPage
	}
	pulls := make(chan pull)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/login":
			w.Header().Set("X-Key-User", "0123456789abcdef0123456789abcdef")
			http.SetCookie(w, &http.Cookie{Name: "km_session", Value: "synthetic"})
			io.WriteString(w, `{"user":{"id":7,"username":"fixture"},"csrf":"synthetic"}`)
		case "/api/events":
			w.WriteHeader(http.StatusNoContent)
		case "/api/desktop/pull":
			var batch store.DesktopBatch
			if err := json.NewDecoder(r.Body).Decode(&batch); err != nil {
				t.Error(err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			p := pull{batch.Cursor, r.Header.Get("X-Key-Page-Size"), make(chan store.DesktopPage, 1)}
			select {
			case pulls <- p:
			case <-r.Context().Done():
				return
			}
			select {
			case page, ok := <-p.reply:
				if !ok {
					w.WriteHeader(http.StatusServiceUnavailable)
					return
				}
				_ = json.NewEncoder(w).Encode(page)
			case <-r.Context().Done():
			}
		default:
			t.Errorf("unexpected request to %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(server.Close)
	nextPull := func(cursor store.DesktopCursor, size string) chan<- store.DesktopPage {
		t.Helper()
		select {
		case p := <-pulls:
			if p.cursor != cursor || p.size != size {
				close(p.reply)
				t.Fatalf("pull at %d with page size %q, want cursor %d and size %q", p.cursor.Seq, p.size, cursor.Seq, size)
			}
			return p.reply
		case <-time.After(20 * time.Second):
			t.Fatalf("no pull at cursor %d", cursor.Seq)
			return nil
		}
	}

	dir := t.TempDir()
	ready := make(chan struct{}, 1)
	open := func() *Client {
		c := New(dir, "initial-sync", server.URL, func(_ string, value any) {
			if s, ok := value.(Status); ok && !s.Initializing && s.State == "online" && s.Last != "" {
				select {
				case ready <- struct{}{}:
				default:
				}
			}
		})
		t.Cleanup(c.Close)
		return c
	}
	checkInitializing := func(c *Client, imported int64) {
		t.Helper()
		st := c.Status()
		if !st.Initializing || st.Imported != imported || st.Last != "" || st.Pending != 0 {
			t.Fatalf("unexpected status during initial sync: %+v", st)
		}
		var s session
		r := c.Request("GET", "/api/session", "")
		if r.Status != 200 || json.Unmarshal([]byte(r.Body), &s) != nil || s.User.ID != 7 {
			t.Fatal("signed-in session unavailable while waiting for a page")
		}
		if r := c.Request("GET", "/api/groups", ""); r.Status != 503 {
			t.Fatalf("read exposed incomplete groups, status %d", r.Status)
		}
		if r := c.Request("POST", "/api/groups", `{"name":"premature"}`); r.Status != 503 {
			t.Fatalf("accepted edit during initial sync, status %d", r.Status)
		}
		if _, err := c.Links(); err != errSession {
			t.Fatalf("exposed incomplete account bindings: %v", err)
		}
		if _, err := c.Control("history", "{}"); err == nil {
			t.Fatal("exposed incomplete history")
		}
	}
	c := open()
	login := make(chan Reply, 1)
	go func() { login <- c.Request("POST", "/api/login", "{}") }()
	nextPull(store.DesktopCursor{}, "500")
	select {
	case r := <-login:
		if r.Status != 200 {
			t.Fatalf("login returned %d", r.Status)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("login is waiting for the first page")
	}
	checkInitializing(c, 0)
	c.Close()

	// Restart before the first page arrives. Reopening an empty replica must
	// not manufacture a local business_config UID that conflicts with the site.
	c = open()
	first := nextPull(store.DesktopCursor{}, "500")
	checkInitializing(c, 0)

	// Gaps in visible sequence numbers must not inflate the imported count.
	start := store.DesktopCursor{Database: newID(), Generation: newID(), Seq: 7, Token: newID()}
	first <- store.DesktopPage{Cursor: start, More: true, Changes: []store.DesktopChange{
		{Seq: 2, Token: newID(), Kind: "meta", ID: "business_config", UID: newID(), Revision: 1, Data: json.RawMessage(`{"key":"business_config","value":"{\"version\":1,\"users_locked\":true,\"partner_ids\":[7,8],\"field_roles\":{}}"}`)},
		{Seq: start.Seq, Token: start.Token, Kind: "grp", ID: "1", UID: newID(), Data: json.RawMessage(`{"id":1,"name":"first","sort":1}`)},
	}}
	nextPull(start, "500")
	checkInitializing(c, 2)
	c.Close()

	// A cursor alone only proves the first page was committed.
	resumed := open()
	// A temporary 503 must leave the first page durable, keep reads gated
	// and retry automatically at that same cursor without another login.
	close(nextPull(start, "500"))
	second := nextPull(start, "500")
	if st := resumed.Status(); st.State != "offline" || st.Error == "" {
		t.Fatalf("missing retry status after 503: %+v", st)
	}
	checkInitializing(resumed, 2)
	end := start
	end.Seq, end.Token = 15, newID()
	second <- store.DesktopPage{Cursor: end, Changes: []store.DesktopChange{
		{Seq: end.Seq, Token: end.Token, Kind: "grp", ID: "2", UID: newID(), Data: json.RawMessage(`{"id":2,"name":"second","sort":2}`)},
	}}
	select {
	case <-ready:
	case <-time.After(5 * time.Second):
		t.Fatal("missing completion event after the last page")
	}
	resumed.Close()

	// On later launches an in-flight incremental pull must allow local reads.
	reopened := open()
	delayed := nextPull(end, "")
	if st := reopened.Status(); st.Initializing || st.Last == "" || st.Pending != 0 {
		t.Fatalf("unexpected status after completed sync: %+v", st)
	}
	var groups []store.Group
	r := reopened.Request("GET", "/api/groups", "")
	if r.Status != 200 || json.Unmarshal([]byte(r.Body), &groups) != nil || len(groups) != 2 ||
		groups[0].Name != "first" || groups[1].Name != "second" {
		t.Fatal("completed replica did not retain both pages")
	}

	// A long-running exchange must respect the idle lock between pages.
	reopened.mu.Lock()
	reopened.status.Minutes = 1
	reopened.lastUse = time.Now().Add(-2 * time.Minute)
	reopened.mu.Unlock()
	more := end
	more.Seq, more.Token = 16, newID()
	delayed <- store.DesktopPage{Cursor: more, More: true, Changes: []store.DesktopChange{
		{Seq: more.Seq, Token: more.Token, Kind: "grp", ID: "3", UID: newID(), Data: json.RawMessage(`{"id":3,"name":"third","sort":3}`)},
	}}
	limit := time.Now().Add(5 * time.Second)
	for reopened.Status().State != "locked" {
		if time.Now().After(limit) {
			t.Fatal("a continued pull delayed the idle lock")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if r := reopened.Request("GET", "/api/groups", ""); r.Status != 401 {
		t.Fatal("local groups accessible after idle lock")
	}
}
