package keydesk

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"ant-chrome/backend/internal/keydesk/api"
	"ant-chrome/backend/internal/keydesk/store"
)

func TestDesktopRequestWakesOnlyForQueuedLocalWrite(t *testing.T) {
	c, f, cred := loginFixture(t)
	c.wake = make(chan struct{}, 1) // Drive the signalled work explicitly, without a polling ticker.
	c.v.api = api.New(c.v.st, c.v.user, c.change)
	c.status.State = "online"
	var remoteCalls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		remoteCalls.Add(1)
		if r.Method != http.MethodGet || r.URL.Path != "/api/status" {
			t.Error("unexpected Key request")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		_, _ = w.Write([]byte(`{"version":"fixture"}`))
	}))
	defer server.Close()
	c.site, c.http = server.URL, server.Client()

	// Neither the pre-existing queue nor the successful status of a read-only
	// POST is evidence that this action produced an operation to send.
	f.exec("INSERT INTO desk_pending(op,kind,id,uid) VALUES('earlier','record','2','fixture')")
	f.exec(setKV, "allow_dup", "1")
	assertNoWake := func() {
		t.Helper()
		if len(c.wake) != 0 || remoteCalls.Load() != 0 {
			t.Fatal("local action triggered Key interaction")
		}
	}
	dedup := c.Request(http.MethodPost, "/api/records/check-email?fixture=1", encode(map[string]string{"username": cred.Email}))
	var matches struct {
		Groups []struct{ Name string }
	}
	if dedup.Status != http.StatusOK || json.Unmarshal([]byte(dedup.Body), &matches) != nil || len(matches.Groups) != 1 || matches.Groups[0].Name != "test" {
		t.Fatalf("duplicate lookup did not read expected local data: HTTP %d", dedup.Status)
	}
	assertNoWake()
	if got := f.get("allow_dup"); got != "1" {
		t.Fatal("duplicate lookup modified local write context")
	}

	const route = "/api/records/1/refunded"
	none := c.Request(http.MethodPatch, route, `{"version":1,"refunded":true}`)
	if none.Status != http.StatusOK {
		t.Fatalf("no-op did not execute: HTTP %d", none.Status)
	}
	assertNoWake()
	bad := c.Request(http.MethodPatch, route, `{"version":99,"refunded":false}`)
	if bad.Status != http.StatusConflict {
		t.Fatalf("stale edit did not conflict: HTTP %d", bad.Status)
	}
	assertNoWake()
	f.check("(SELECT count(*) FROM desk_pending)=1")
	saved := c.Request(http.MethodPatch, route, `{"version":1,"refunded":false}`)
	var rec store.Record
	if saved.Status != http.StatusOK || json.Unmarshal([]byte(saved.Body), &rec) != nil || rec.Refunded || rec.Version != 2 {
		t.Fatalf("save did not return the new local record: HTTP %d", saved.Status)
	}
	f.check("(SELECT refunded FROM record WHERE id=1)=0 AND (SELECT count(*) FROM desk_pending WHERE id='1')=1")
	if len(c.wake) != 1 || remoteCalls.Load() != 0 || c.status.Pending != 2 {
		t.Fatal("committed edit did not queue background work independently of HTTP")
	}

	remote := c.Request(http.MethodGet, "/api/status", "")
	if remote.Status != http.StatusOK || remote.Body != `{"version":"fixture"}` || remoteCalls.Load() != 1 {
		t.Fatal("request recorder did not observe the expected online status lookup")
	}
}
