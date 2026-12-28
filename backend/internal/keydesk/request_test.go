package keydesk

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"sync/atomic"
	"testing"
	"time"

	"ant-chrome/backend/internal/keydesk/api"
	"ant-chrome/backend/internal/keydesk/store"
)

func TestDesktopRecordSaveDoesNotWaitForWebsiteSync(t *testing.T) {
	c, f, _ := loginFixture(t)
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	c.ctx = ctx
	c.wake = make(chan struct{}, 1)
	c.v.api = api.New(c.v.st, c.v.user, c.change)
	c.status.State = "online"
	states := make(chan Status, 16)
	c.emit = func(event string, value any) {
		if event == "key:status" {
			states <- value.(Status)
		}
	}

	cursor := f.cursor
	pullStarted := make(chan struct{})
	releasePull := make(chan struct{})
	pushes := make(chan store.DesktopBatch, 4)
	var pulls, attempts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/desktop/pull":
			if pulls.Add(1) == 1 {
				close(pullStarted)
				select {
				case <-releasePull:
				case <-r.Context().Done():
					return
				}
			}
			_ = json.NewEncoder(w).Encode(store.DesktopPage{Cursor: cursor})
		case "/api/desktop/push":
			var batch store.DesktopBatch
			if err := json.NewDecoder(r.Body).Decode(&batch); err != nil {
				t.Error("invalid background batch", err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			select {
			case pushes <- batch:
			case <-r.Context().Done():
				return
			}
			if attempts.Add(1) == 1 {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]string{"confirmed": batch.Op})
		default:
			t.Errorf("unexpected website request: %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	c.site, c.http = server.URL, server.Client()
	workerDone := make(chan struct{})
	go func() {
		defer close(workerDone)
		c.loop()
	}()
	defer func() {
		cancel()
		<-workerDone
	}()
	c.signal()
	select {
	case <-pullStarted:
	case <-ctx.Done():
		t.Fatal("background pull did not start")
	}

	save := func(method, path, body string, status int, version int64) store.Record {
		t.Helper()
		done := make(chan Reply, 1)
		go func() { done <- c.Request(method, path, body) }()
		select {
		case reply := <-done:
			var rec store.Record
			if reply.Status != status || json.Unmarshal([]byte(reply.Body), &rec) != nil || rec.Version != version {
				t.Fatalf("%s did not return the committed local revision: HTTP %d", method, reply.Status)
			}
			return rec
		case <-ctx.Done():
			t.Fatalf("%s waited for the blocked website pull", method)
			return store.Record{}
		}
	}
	created := save(http.MethodPost, "/api/records", `{"group_id":12,"username":"new@example.invalid","fields":{}}`, http.StatusCreated, 1)
	id := strconv.FormatInt(created.ID, 10)
	saved := save(http.MethodPut, "/api/records/"+id, `{"group_id":12,"username":"new@example.invalid","prefix":"edited","fields":{},"version":1}`, http.StatusOK, 2)
	if saved.ID != created.ID || saved.Prefix != "edited" {
		t.Fatal("saved record does not contain the local edit")
	}
	f.check(fmt.Sprintf(`EXISTS(SELECT 1 FROM record WHERE id=%s AND version=2 AND prefix='edited')
		AND (SELECT count(*) FROM desk_pending WHERE kind='record' AND id='%s')=2`, id, id))
	if attempts.Load() != 0 {
		t.Fatal("record reached the website before the blocked pull was released")
	}
	close(releasePull)

	waitStatus := func(state string, pending int) {
		t.Helper()
		for {
			select {
			case got := <-states:
				if got.State == state && got.Pending == pending {
					return
				}
			case <-ctx.Done():
				t.Fatalf("background sync did not report %s with %d pending operations", state, pending)
			}
		}
	}
	waitStatus("offline", 2)
	c.signal()
	waitStatus("online", 0)
	if attempts.Load() != 3 {
		t.Fatalf("expected one failed delivery and two confirmations, got %d pushes", attempts.Load())
	}
	first, retry, edit := <-pushes, <-pushes, <-pushes
	if first.Op == "" || first.Op != retry.Op || edit.Op == "" || edit.Op == first.Op {
		t.Fatal("background delivery did not retry the same queued operation")
	}
	if len(retry.Edits) != 1 || retry.Edits[0].ID != id || retry.Edits[0].Base != nil ||
		retry.Edits[0].Next["username"] != "new@example.invalid" ||
		len(edit.Edits) != 1 || edit.Edits[0].ID != id || edit.Edits[0].UID != retry.Edits[0].UID ||
		edit.Edits[0].Next["prefix"] != "edited" {
		t.Fatal("background delivery did not send the committed create and edit in order")
	}
	f.check("(SELECT count(*) FROM desk_pending)=0")
}

func TestDesktopRecordSaveCommitsWithOutbox(t *testing.T) {
	c, f, cred := loginFixture(t)
	c.wake = make(chan struct{}, 1)
	c.v.api = api.New(c.v.st, c.v.user, c.change)
	request := func(method, path, body string, status int) Reply {
		t.Helper()
		reply := c.Request(method, path, body)
		if reply.Status != status {
			t.Fatalf("%s %s returned HTTP %d, want %d", method, path, reply.Status, status)
		}
		return reply
	}
	const route = "/api/records"
	f.exec(`CREATE TRIGGER reject_record_finish BEFORE UPDATE ON desktop_context
		WHEN length(OLD.op)=32 AND NEW.op=''
		BEGIN SELECT RAISE(ABORT,'fixture'); END`)
	request(http.MethodPost, route, `{"group_id":12,"username":"rollback@example.invalid","fields":{}}`, http.StatusInternalServerError)
	request(http.MethodPut, route+"/1", encode(map[string]any{
		"group_id": 12, "username": cred.Email, "password": cred.Password, "totp_secret": cred.TOTPSecret,
		"prefix": "rollback", "version": 1,
	}), http.StatusInternalServerError)
	f.check(`EXISTS(SELECT 1 FROM record WHERE id=1 AND prefix='retain' AND version=1)
		AND NOT EXISTS(SELECT 1 FROM record WHERE username='rollback@example.invalid')
		AND NOT EXISTS(SELECT 1 FROM history)
		AND NOT EXISTS(SELECT 1 FROM desk_pending)
		AND (SELECT op FROM desktop_context)=''`)
	if len(c.wake) != 0 {
		t.Fatal("rolled-back record signalled background delivery")
	}
	f.exec("DROP TRIGGER reject_record_finish")

	input := map[string]any{"group_id": 12, "username": cred.Email, "fields": map[string]any{}}
	request(http.MethodPost, route, encode(input), http.StatusConflict)
	input["allow_duplicate_email"] = true
	reply := request(http.MethodPost, route, encode(input), http.StatusCreated)
	var created store.Record
	if err := json.Unmarshal([]byte(reply.Body), &created); err != nil || created.ID == 0 || created.Version != 1 {
		t.Fatal("confirmed duplicate did not return a new local record")
	}
	f.check(`(SELECT count(*) FROM record WHERE username='owner@example.invalid')=2
		AND (SELECT count(*) FROM history)=1
		AND (SELECT count(*) FROM desk_pending WHERE kind='record' AND allow_dup=1)=1
		AND (SELECT op FROM desktop_context)=''`)
	select {
	case <-c.wake:
	default:
		t.Fatal("committed record did not signal background delivery")
	}
	delete(input, "allow_duplicate_email")
	input["version"] = created.Version
	reply = request(http.MethodPut, route+"/"+strconv.FormatInt(created.ID, 10), encode(input), http.StatusOK)
	var unchanged store.Record
	if err := json.Unmarshal([]byte(reply.Body), &unchanged); err != nil || unchanged.Version != created.Version || len(c.wake) != 0 {
		t.Fatal("a no-op edit changed the record version or signalled background delivery")
	}
	f.check(`(SELECT count(*) FROM history)=1 AND (SELECT count(*) FROM desk_pending)=1
		AND (SELECT op FROM desktop_context)=''`)
}

func TestDesktopDraftSaveCommitsWithOutbox(t *testing.T) {
	c, f, _ := loginFixture(t)
	c.wake = make(chan struct{}, 1)
	c.v.api = api.New(c.v.st, c.v.user, c.change)
	const path = "/api/drafts/02222222-2222-2222-2222-222222222222"
	const input = `{"revision":2,"form":{"username":"draft-fixture"}}`
	request := func(method, query, body string, status int) {
		t.Helper()
		if reply := c.Request(method, path+query, body); reply.Status != status {
			t.Fatalf("%s draft returned HTTP %d, want %d", method, reply.Status, status)
		}
	}
	f.exec(`CREATE TRIGGER reject_draft_finish BEFORE UPDATE ON desktop_context
		WHEN length(OLD.op)=32 AND NEW.op=''
		BEGIN SELECT RAISE(ABORT,'fixture'); END`)
	request(http.MethodPut, "", input, http.StatusInternalServerError)
	f.check(`NOT EXISTS(SELECT 1 FROM record_draft WHERE id='02222222-2222-2222-2222-222222222222')
		AND NOT EXISTS(SELECT 1 FROM desk_pending) AND (SELECT op FROM desktop_context)=''`)
	f.exec("DROP TRIGGER reject_draft_finish")
	request(http.MethodPut, "", input, http.StatusOK)
	select {
	case <-c.wake:
	default:
		t.Fatal("committed draft did not signal background delivery")
	}
	request(http.MethodPut, "", input, http.StatusOK)
	request(http.MethodPut, "", `{"revision":1,"form":{"username":"stale-fixture"}}`, http.StatusConflict)
	request(http.MethodDelete, "?revision=1", "", http.StatusConflict)
	if len(c.wake) != 0 {
		t.Fatal("idempotent or stale draft attempt signalled background delivery")
	}
	f.check(`(SELECT count(*) FROM desk_pending WHERE kind='record_draft')=1 AND (SELECT op FROM desktop_context)=''`)
	request(http.MethodDelete, "?revision=2", "", http.StatusNoContent)
	f.check(`(SELECT deleted FROM record_draft WHERE id='02222222-2222-2222-2222-222222222222')=1
		AND (SELECT count(*) FROM desk_pending WHERE kind='record_draft')=2 AND (SELECT op FROM desktop_context)=''`)
}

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

func TestDesktopGlobalRecordSearchCanIncludeDeleted(t *testing.T) {
	c, f, _ := loginFixture(t)
	f.api = api.New(f.st, f.user, c.change)
	const route = "/api/records"
	create := func(username string) int64 {
		t.Helper()
		reply := c.Request(http.MethodPost, route, encode(map[string]any{
			"username": username, "password": "list-must-omit-this-fixture", "group_id": 12, "fields": map[string]any{},
		}))
		var record store.Record
		if reply.Status != http.StatusCreated || json.Unmarshal([]byte(reply.Body), &record) != nil || record.ID == 0 {
			t.Fatalf("create record returned HTTP %d", reply.Status)
		}
		return record.ID
	}
	active := create("search-scope-active@example.invalid")
	deleted := create("search-scope-deleted@example.invalid")
	if reply := c.Request(http.MethodDelete, route+"/"+strconv.FormatInt(deleted, 10), ""); reply.Status != http.StatusNoContent {
		t.Fatalf("delete record returned HTTP %d", reply.Status)
	}
	type recordList struct {
		Total int
		Items []store.Record
	}
	read := func(query string) recordList {
		t.Helper()
		reply := c.Request(http.MethodGet, route+query, "")
		var list recordList
		if reply.Status != http.StatusOK || json.Unmarshal([]byte(reply.Body), &list) != nil {
			t.Fatalf("list records returned HTTP %d", reply.Status)
		}
		for _, record := range list.Items {
			if record.Password != nil || record.TOTPSecret != nil {
				t.Fatal("search returned a stored credential")
			}
			if (record.DeletedAt != nil) != (record.ID == deleted) {
				t.Fatalf("wrong deletion state for record %d", record.ID)
			}
		}
		return list
	}
	const keyword = "?q=search-scope&sort=username&order=asc"
	for _, test := range []struct {
		name, query string
		total       int
		ids         []int64
	}{
		{"default", keyword, 1, []int64{active}},
		{"first page", keyword + "&include_deleted=1&limit=1", 2, []int64{active}},
		{"second page", keyword + "&include_deleted=1&limit=1&offset=1", 2, []int64{deleted}},
		{"deleted only", keyword + "&include_deleted=1&deleted=1", 1, []int64{deleted}},
		{"group only", keyword + "&include_deleted=1&group=12", 1, []int64{active}},
	} {
		t.Run(test.name, func(t *testing.T) {
			list := read(test.query)
			if list.Total != test.total || len(list.Items) != len(test.ids) {
				t.Fatalf("got total %d with %d rows, want %d with %d rows", list.Total, len(list.Items), test.total, len(test.ids))
			}
			for i, id := range test.ids {
				if list.Items[i].ID != id {
					t.Fatalf("row %d has ID %d, want %d", i, list.Items[i].ID, id)
				}
			}
		})
	}
	baseline := read("")
	withoutKeyword := read("?q=%20&include_deleted=1")
	if withoutKeyword.Total != baseline.Total || len(withoutKeyword.Items) != len(baseline.Items) {
		t.Fatal("including deleted records widened a list with no keyword")
	}
	for i, record := range withoutKeyword.Items {
		if record.ID != baseline.Items[i].ID || record.DeletedAt != nil {
			t.Fatal("blank search changed the unfiltered list")
		}
	}
}
