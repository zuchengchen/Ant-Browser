package keydesk

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"

	"ant-chrome/backend/internal/keydesk/store"
)

const mofaInfoFixtureSite = "https://mofa.example.invalid"

func mofaInfoTarget(t *testing.T, c *Client, version int64) MofaInfoTarget {
	t.Helper()
	targets, err := c.MofaRecordInfoTargets(context.Background(), store.RecordInfoScope{}, 1, version)
	if err != nil || len(targets) != 1 {
		t.Fatalf("targets = %#v, %v", targets, err)
	}
	return targets[0]
}

func mofaInfoQuotaField(t *testing.T, f *recoveryFixture) string {
	t.Helper()
	for _, field := range f.st.ListFields(false) {
		if field.Role == "quota" {
			return strconv.FormatInt(field.ID, 10)
		}
	}
	t.Fatal("no quota field in fixture")
	return ""
}

func mofaInfoSyncFixture(t *testing.T, c *Client) {
	t.Helper()
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.syncMofaInfo(); err != nil {
		t.Fatal(err)
	}
}

func mofaInfoApplyCanonical(t *testing.T, f *recoveryFixture, mutation string, args ...any) {
	t.Helper()
	var uid, data string
	if err := f.db.QueryRow("SELECT uid,"+mutation+" FROM desk_remote WHERE kind='record' AND id='1'", args...).Scan(&uid, &data); err != nil {
		t.Fatal(err)
	}
	next := f.cursor
	next.Seq++
	next.Token = newID()
	page := store.DesktopPage{Cursor: next, Changes: []store.DesktopChange{{Seq: next.Seq, Token: next.Token,
		Kind: "record", ID: "1", UID: uid, Data: json.RawMessage(data)}}}
	if err := f.applyPage(context.Background(), page); err != nil {
		t.Fatal(err)
	}
}

func TestMofaRecordInfoOfflineProjectionAndReopen(t *testing.T) {
	c, f, cred := loginFixture(t)
	ctx := context.Background()
	quota := mofaInfoQuotaField(t, f)
	// Record queries do not rely on an Ant browser instance binding.
	f.exec("DELETE FROM desk_links")
	f.exec("UPDATE record SET username=?,schedulable=1 WHERE id=1", strings.ToUpper(cred.Email))
	storeMofaRemoteRecord(f)
	target := mofaInfoTarget(t, c, 1)
	if target.Email != cred.Email || target.cursor != f.cursor || c.status.State != "offline" {
		t.Fatal("the unlocked offline vault did not provide the canonical identity")
	}
	result, err := c.SaveMofaRecordInfo(ctx, target, mofaInfoFixtureSite, map[string]any{"schedulable": nil, "quota": 87.5})
	if err != nil || !reflect.DeepEqual(result.Updated, []string{"quota", "schedulable"}) {
		t.Fatalf("local refresh = %+v, %v", result, err)
	}
	check := func() {
		t.Helper()
		got, err := f.st.GetRecord(ctx, 1, true)
		if err != nil || got.SchedulableKnown || got.Schedulable || got.Fields[quota] != 87.5 || got.Version != 1 ||
			got.Password == nil || *got.Password != cred.Password || got.TOTPSecret == nil || *got.TOTPSecret != cred.TOTPSecret ||
			got.Prefix != "retain" || !got.Refunded {
			t.Fatal("offline record lost identity, another field, or its pending projection", err)
		}
		f.check(`EXISTS(SELECT 1 FROM desk_mofa_info WHERE id=1 AND state='pending' AND length(op)=32)
			AND EXISTS(SELECT 1 FROM desk_remote WHERE kind='record' AND id='1' AND json_extract(data,'$.schedulable')=1)
			AND NOT EXISTS(SELECT 1 FROM desk_pending)
			AND NOT EXISTS(SELECT 1 FROM history WHERE record_id=1)`)
	}
	check()
	path := f.st.Path()
	if err := f.st.Close(); err != nil {
		t.Fatal(err)
	}
	reopened, err := store.Open(path, f.key, store.Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	f.st, f.db = reopened, reopened.DB()
	if err := f.init(); err != nil {
		t.Fatal(err)
	}
	check()
	mofaInfoApplyCanonical(t, f, "data")
	check()
}

func TestMofaRecordInfoUploadRetriesTheSameObservation(t *testing.T) {
	c, f, cred := loginFixture(t)
	ctx := context.Background()
	quota := mofaInfoQuotaField(t, f)
	f.exec("UPDATE record SET schedulable=1 WHERE id=1")
	storeMofaRemoteRecord(f)
	target := mofaInfoTarget(t, c, 1)
	values := map[string]any{"schedulable": nil, "quota": 82.5}
	if _, err := c.SaveMofaRecordInfo(ctx, target, mofaInfoFixtureSite, values); err != nil {
		t.Fatal(err)
	}
	c.status.State, c.auth.CSRF, c.auth.Cookie = "online", "csrf", "session"
	received := make(chan string, 3)
	var attempts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cookie, err := r.Cookie("km_session")
		if r.Method != "POST" || r.URL.Path != "/api/desktop/mofa-observation" || r.Header.Get("X-CSRF-Token") != "csrf" || err != nil || cookie.Value != "session" {
			t.Error("unexpected observation route or authentication")
		}
		raw, err := io.ReadAll(r.Body)
		var payload mofaInfoObservation
		if err != nil || json.Unmarshal(raw, &payload) != nil || payload.ID != 1 || payload.UID != target.uid ||
			payload.Version != 1 || payload.Email != cred.Email || payload.Site != mofaInfoFixtureSite || payload.Cursor != target.cursor ||
			len(payload.Op) != 32 || !reflect.DeepEqual(payload.Values, values) || strings.Contains(string(raw), "original-fixture") ||
			strings.Contains(string(raw), cred.TOTPSecret) {
			t.Error("unexpected observation identity, payload, or credential exposure")
		}
		received <- string(raw)
		if attempts.Add(1) == 1 {
			http.Error(w, "fixture lost receipt", http.StatusServiceUnavailable)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"confirmed": payload.Op, "id": payload.ID, "uid": payload.UID, "version": 2})
	}))
	defer server.Close()
	c.site, c.http = server.URL, server.Client()
	mofaInfoSyncFixture(t, c)
	f.check("EXISTS(SELECT 1 FROM desk_mofa_info WHERE id=1 AND state='retry' AND retry_at>0)")
	mofaInfoSyncFixture(t, c)
	if attempts.Load() != 1 {
		t.Fatal("retry ignored its delay")
	}
	f.exec("UPDATE desk_mofa_info SET retry_at=0 WHERE id=1")
	mofaInfoSyncFixture(t, c)
	if attempts.Load() != 2 || <-received != <-received {
		t.Fatal("retry changed the recorded operation or values")
	}
	f.check(`NOT EXISTS(SELECT 1 FROM desk_mofa_info)
		AND EXISTS(SELECT 1 FROM desk_dirty WHERE kind='record' AND id='1')
		AND NOT EXISTS(SELECT 1 FROM desk_pending)`)
	mofaInfoApplyCanonical(t, f, `json_set(data,'$.schedulable',NULL,'$.version',2,'$.fields',?)`, fmt.Sprintf(`{"%s":82.5}`, quota))
	got, err := f.st.GetRecord(ctx, 1, false)
	if err != nil || got.Version != 2 || got.SchedulableKnown || got.Fields[quota] != 82.5 {
		t.Fatal("Key acknowledgement did not converge to the canonical row", err)
	}
	f.check("NOT EXISTS(SELECT 1 FROM desk_dirty)")
}

func TestMofaRecordInfoKeepsConcurrentCanonicalUpdate(t *testing.T) {
	c, f, _ := loginFixture(t)
	ctx := context.Background()
	quota := mofaInfoQuotaField(t, f)
	storeMofaRemoteRecord(f)
	target := mofaInfoTarget(t, c, 1)
	if _, err := c.SaveMofaRecordInfo(ctx, target, mofaInfoFixtureSite, map[string]any{"schedulable": true, "quota": 88.0}); err != nil {
		t.Fatal(err)
	}
	if _, err := c.SaveMofaRecordInfo(ctx, target, mofaInfoFixtureSite, map[string]any{"schedulable": false}); !errors.Is(err, store.ErrConflict) {
		t.Fatal("a superseded local query accepted a stale write", err)
	}
	mofaInfoApplyCanonical(t, f, `json_set(data,'$.schedulable',0,'$.version',2,'$.prefix','key-edit','$.fields',?)`, fmt.Sprintf(`{"%s":70}`, quota))
	c.status.State = "online"
	var attempts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		attempts.Add(1)
		w.WriteHeader(http.StatusConflict)
		_, _ = fmt.Fprint(w, `{"error":"conflict"}`)
	}))
	defer server.Close()
	c.site, c.http = server.URL, server.Client()
	mofaInfoSyncFixture(t, c)
	mofaInfoSyncFixture(t, c)
	if attempts.Load() != 1 {
		t.Fatal("stale observation was lost or retried")
	}
	f.check("EXISTS(SELECT 1 FROM desk_mofa_info WHERE id=1 AND state='conflict')")
	if err := f.applyPage(ctx, store.DesktopPage{Cursor: f.cursor}); err != nil {
		t.Fatal(err)
	}
	got, err := f.st.GetRecord(ctx, 1, false)
	if err != nil || got.Version != 2 || !got.SchedulableKnown || got.Schedulable || got.Prefix != "key-edit" || got.Fields[quota] != float64(70) {
		t.Fatal("an old observation replaced the concurrent Key update", err)
	}
}

func TestMofaRecordInfoDoesNotBecomeAnOrdinaryEdit(t *testing.T) {
	c, f, _ := loginFixture(t)
	ctx := context.Background()
	quota := mofaInfoQuotaField(t, f)
	storeMofaRemoteRecord(f)
	if _, err := c.SaveMofaRecordInfo(ctx, mofaInfoTarget(t, c, 1), mofaInfoFixtureSite, map[string]any{"schedulable": true, "quota": 80.0}); err != nil {
		t.Fatal(err)
	}
	if err := f.beginLocalWrite(false); err != nil {
		t.Fatal(err)
	}
	f.exec("UPDATE record SET prefix='new-local-prefix',version=version+1 WHERE id=1")
	f.exec(resetContext)
	batch, err := f.batch(ctx)
	if err != nil || len(batch.Edits) != 1 {
		t.Fatalf("ordinary queue = %+v, %v", batch, err)
	}
	var data string
	if err := f.db.QueryRowContext(ctx, "SELECT data FROM desk_remote WHERE kind='record' AND id='1'").Scan(&data); err != nil {
		t.Fatal(err)
	}
	remote, err := store.DecodeRow([]byte(data))
	if err != nil {
		t.Fatal(err)
	}
	merged, conflict := store.MergeDesktop(batch.Edits[0], remote, nil)
	if len(conflict) != 0 || merged["prefix"] != "new-local-prefix" || merged["schedulable"] != nil {
		t.Fatal("independent MOFA projection leaked into an ordinary edit", conflict)
	}
	fields, err := store.DecodeRow([]byte(fmt.Sprint(merged["fields"])))
	if err != nil || fields[quota] != nil {
		t.Fatal("ordinary edit overwrote the subscription fields", err)
	}
	// With the ordinary edit still pending, the observation must stay queued.
	// No transport is configured, so an erroneous network attempt cannot pass.
	mofaInfoSyncFixture(t, c)
	f.check(`EXISTS(SELECT 1 FROM desk_mofa_info WHERE id=1 AND state='pending' AND retry_at=0)
		AND (SELECT count(*) FROM desk_pending)=1`)
}
