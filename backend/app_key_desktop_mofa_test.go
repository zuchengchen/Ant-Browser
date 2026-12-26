package backend

import (
	"ant-chrome/backend/internal/keydesk"
	"ant-chrome/backend/internal/keydesk/store"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"reflect"
	"slices"
	"testing"
	"time"
)

type desktopMofaTestStore struct {
	targets func(context.Context, store.RecordInfoScope, int64, int64) ([]keydesk.MofaInfoTarget, error)
	save    func(context.Context, keydesk.MofaInfoTarget, string, map[string]any) (store.RecordInfoResult, error)
}

func (s desktopMofaTestStore) MofaRecordInfoSession() (keydesk.MofaInfoSession, error) {
	return keydesk.MofaInfoSession{}, nil
}

func (s desktopMofaTestStore) MofaRecordInfoTargets(ctx context.Context, scope store.RecordInfoScope, id, version int64) ([]keydesk.MofaInfoTarget, error) {
	return s.targets(ctx, scope, id, version)
}

func (s desktopMofaTestStore) SaveMofaRecordInfo(ctx context.Context, target keydesk.MofaInfoTarget, site string, values map[string]any) (store.RecordInfoResult, error) {
	return s.save(ctx, target, site, values)
}

func TestDesktopMofaRefreshRoutes(t *testing.T) {
	for _, tc := range []struct {
		path    string
		matched bool
		invalid bool
		want    desktopMofaRoute
	}{
		{path: "/api/records/9"},
		{path: "/api/records/9/schedulable"},
		{path: "/api/records/9/refresh-info", matched: true, want: desktopMofaRoute{id: 9}},
		{path: "/api/records/9/refresh-info?deleted=1", matched: true, want: desktopMofaRoute{id: 9, scope: store.RecordInfoScope{Deleted: true}}},
		{path: "/api/records/refresh-info?group=4", matched: true, want: desktopMofaRoute{scope: store.RecordInfoScope{GroupID: 4}}},
		{path: "/api/records/refresh-info?deleted=1", matched: true, want: desktopMofaRoute{scope: store.RecordInfoScope{Deleted: true}}},
		{path: "/api/records/refresh-info?group=4&deleted=1", matched: true, invalid: true},
		{path: "/api/records/refresh-info?group=4&group=4", matched: true, invalid: true},
		{path: "/api/records/refresh-info", matched: true, invalid: true},
		{path: "/api/records/0/refresh-info", matched: true, invalid: true},
		{path: "/api/records/9/refresh-info?group=4", matched: true, invalid: true},
	} {
		got, matched, err := parseDesktopMofaRoute(tc.path)
		if matched != tc.matched || (err != nil) != tc.invalid || err == nil && got != tc.want {
			t.Errorf("route %q: got %+v, matched=%v, err=%v", tc.path, got, matched, err)
		}
	}
}

func TestDesktopMofaWebviewRequestUsesLocalRefreshRoute(t *testing.T) {
	app := &App{}
	reply := app.KeyDesktopRequest(http.MethodGet, "/api/records/refresh-info", "")
	var failure map[string]string
	if reply.Status != http.StatusBadRequest || json.Unmarshal([]byte(reply.Body), &failure) != nil || failure["error"] != "invalid" {
		t.Fatalf("invalid batch scope did not reach the local refresh handler: %+v", reply)
	}
}

func TestDesktopMofaSaveRejectsObservationFromPreviousSite(t *testing.T) {
	app := newKeyPouchSettingsTestApp(t)
	if _, err := app.SaveMofaSite("https://current.example.test"); err != nil {
		t.Fatal(err)
	}
	client := desktopMofaAppStore{app: app}
	_, err := client.SaveMofaRecordInfo(context.Background(), keydesk.MofaInfoTarget{}, "https://old.example.test", map[string]any{"schedulable": true})
	if !errors.Is(err, errDesktopMofaSiteChanged) {
		t.Fatalf("observation from previous site reached storage: %v", err)
	}
}

func TestDesktopMofaSingleRefreshUsesLocalIdentityAndSavesUnknown(t *testing.T) {
	const email = "target@example.test"
	const site = "https://mofa.example.test"
	var calls []string
	client := desktopMofaTestStore{
		targets: func(_ context.Context, scope store.RecordInfoScope, id, version int64) ([]keydesk.MofaInfoTarget, error) {
			if id != 5 || version != 13 || !scope.Deleted {
				t.Fatalf("wrong record scope: %d %d %+v", id, version, scope)
			}
			calls = append(calls, "read local record")
			return []keydesk.MofaInfoTarget{{Email: email}}, nil
		},
		save: func(_ context.Context, target keydesk.MofaInfoTarget, origin string, values map[string]any) (store.RecordInfoResult, error) {
			if target.Email != email || origin != site || !reflect.DeepEqual(values, map[string]any{"schedulable": nil}) {
				t.Fatalf("wrong MOFA observation: %+v %q %v", target, origin, values)
			}
			calls = append(calls, "save local record")
			return store.RecordInfoResult{Updated: []string{"schedulable"}, Unavailable: []string{"quota"}, Unbound: []string{}}, nil
		},
	}
	begin := func() (context.Context, func(), error) {
		return context.Background(), func() { calls = append(calls, "finish") }, nil
	}
	lookup := func(_ context.Context, emails []string) (string, map[string]map[string]any, error) {
		if !slices.Equal(emails, []string{email}) {
			t.Fatalf("lookup did not use local account: %v", emails)
		}
		calls = append(calls, "read MOFA")
		return site, map[string]map[string]any{email: {"schedulable": nil}}, nil
	}
	route := desktopMofaRoute{id: 5, scope: store.RecordInfoScope{Deleted: true}}
	reply := refreshDesktopMofaRecord(route, `{"version":13,"email":"untrusted@example.test"}`, client, begin, lookup)
	var result store.RecordInfoResult
	if reply.Status != http.StatusOK || json.Unmarshal([]byte(reply.Body), &result) != nil || !slices.Equal(result.Updated, []string{"schedulable"}) {
		t.Fatalf("unexpected response: %+v", reply)
	}
	if !slices.Equal(calls, []string{"read local record", "read MOFA", "save local record", "finish"}) {
		t.Fatal(calls)
	}
}

func TestDesktopMofaSingleRefreshRejectsUnconfirmedReadings(t *testing.T) {
	const email = "target@example.test"
	for _, tc := range []struct {
		name       string
		targetErr  error
		lookupErr  error
		wantStatus int
		wantCode   string
	}{
		{"stale record", store.ErrConflict, nil, http.StatusConflict, "conflict"},
		{"source unavailable", nil, errors.New("MOFA 查找失败"), http.StatusServiceUnavailable, "source_unavailable"},
		{"ambiguous account", nil, nil, http.StatusConflict, "ambiguous_account"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			client := desktopMofaTestStore{
				targets: func(context.Context, store.RecordInfoScope, int64, int64) ([]keydesk.MofaInfoTarget, error) {
					return []keydesk.MofaInfoTarget{{Email: email}}, tc.targetErr
				},
				save: func(context.Context, keydesk.MofaInfoTarget, string, map[string]any) (store.RecordInfoResult, error) {
					t.Fatal("unconfirmed reading reached local storage")
					return store.RecordInfoResult{}, nil
				},
			}
			lookup := func(context.Context, []string) (string, map[string]map[string]any, error) {
				if tc.targetErr != nil {
					t.Fatal("stale record reached MOFA")
				}
				return "", nil, tc.lookupErr
			}
			begin := func() (context.Context, func(), error) { return context.Background(), func() {}, nil }
			reply := refreshDesktopMofaRecord(desktopMofaRoute{id: 5}, `{"version":13}`, client, begin, lookup)
			var failure map[string]string
			if reply.Status != tc.wantStatus || json.Unmarshal([]byte(reply.Body), &failure) != nil || failure["error"] != tc.wantCode {
				t.Fatalf("unexpected response: %+v", reply)
			}
		})
	}
}

func TestDesktopMofaBatchCoalescesScopeAndLooksUpOnce(t *testing.T) {
	const found = "found@example.test"
	const duplicate = "duplicate@example.test"
	const site = "https://mofa.example.test"
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	state := desktopMofaState{}
	scope := store.RecordInfoScope{GroupID: 4}
	done := make(chan struct{})
	reading := make(chan struct{})
	allowRead := make(chan struct{})
	var saves int
	client := desktopMofaTestStore{
		targets: func(_ context.Context, gotScope store.RecordInfoScope, id, version int64) ([]keydesk.MofaInfoTarget, error) {
			if gotScope != scope || id != 0 || version != 0 {
				t.Fatalf("wrong batch scope: %+v %d %d", gotScope, id, version)
			}
			return []keydesk.MofaInfoTarget{{Email: found}, {Email: found}, {Email: duplicate}, {}}, nil
		},
		save: func(_ context.Context, target keydesk.MofaInfoTarget, origin string, values map[string]any) (store.RecordInfoResult, error) {
			if target.Email != found || origin != site || values["schedulable"] != true {
				t.Errorf("wrong confirmed observation: %+v %s %v", target, origin, values)
			}
			saves++
			if saves == 2 {
				return store.RecordInfoResult{}, store.ErrConflict
			}
			return store.RecordInfoResult{Updated: []string{"schedulable"}}, nil
		},
	}
	lookup := func(worker context.Context, emails []string) (string, map[string]map[string]any, error) {
		if !slices.Equal(emails, []string{found, duplicate}) {
			t.Errorf("lookup should receive unique, eligible emails: %v", emails)
		}
		close(reading)
		select {
		case <-worker.Done():
			return "", nil, worker.Err()
		case <-allowRead:
			return site, map[string]map[string]any{found: {"schedulable": true}}, nil
		}
	}
	var starts int
	begin := func() (context.Context, func(), error) {
		starts++
		return ctx, func() { close(done) }, nil
	}
	read := func(method string, scope store.RecordInfoScope, status int) desktopMofaProgress {
		t.Helper()
		reply := state.batch(method, scope, client, begin, lookup)
		var progress desktopMofaProgress
		if reply.Status != status || json.Unmarshal([]byte(reply.Body), &progress) != nil {
			t.Fatalf("unexpected response: %+v", reply)
		}
		return progress
	}
	if before := read(http.MethodGet, scope, http.StatusOK); before != (desktopMofaProgress{}) {
		t.Fatal(before)
	}
	first := read(http.MethodPost, scope, http.StatusAccepted)
	select {
	case <-reading:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	if !first.Running || first.Total != 4 || read(http.MethodPost, scope, http.StatusAccepted) != first || starts != 1 {
		t.Fatalf("unexpected batch progress: %+v, starts=%d", first, starts)
	}
	if other := read(http.MethodGet, store.RecordInfoScope{GroupID: 6}, http.StatusOK); other.Running {
		t.Fatal("another scope joined the running batch")
	}
	close(allowRead)
	select {
	case <-done:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	finished := read(http.MethodGet, scope, http.StatusOK)
	if finished.Running || finished.StartedAt != first.StartedAt || finished.Total != 4 || finished.Updated != 1 || finished.Skipped != 3 || finished.Failed != 0 || saves != 2 {
		t.Fatalf("unexpected final progress: %+v, saves=%d", finished, saves)
	}
}

func TestDesktopMofaBatchCancelsWithoutSavingReadings(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	var state desktopMofaState
	scope := store.RecordInfoScope{Deleted: true}
	started := make(chan struct{})
	done := make(chan struct{})
	client := desktopMofaTestStore{
		targets: func(context.Context, store.RecordInfoScope, int64, int64) ([]keydesk.MofaInfoTarget, error) {
			return []keydesk.MofaInfoTarget{{Email: "target@example.test"}, {}}, nil
		},
		save: func(context.Context, keydesk.MofaInfoTarget, string, map[string]any) (store.RecordInfoResult, error) {
			t.Error("canceled batch attempted to save a reading")
			return store.RecordInfoResult{}, nil
		},
	}
	begin := func() (context.Context, func(), error) { return ctx, func() { close(done) }, nil }
	lookup := func(worker context.Context, _ []string) (string, map[string]map[string]any, error) {
		close(started)
		<-worker.Done()
		return "", nil, worker.Err()
	}
	if got := state.batch(http.MethodPost, scope, client, begin, lookup); got.Status != http.StatusAccepted {
		t.Fatal(got)
	}
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	cancel()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("the background refresh did not finish after cancellation")
	}
	reply := state.batch(http.MethodGet, scope, client, begin, lookup)
	var progress desktopMofaProgress
	if reply.Status != http.StatusOK || json.Unmarshal([]byte(reply.Body), &progress) != nil || progress.Running || progress.Total != 2 || progress.Failed != 1 || progress.Skipped != 1 {
		t.Fatalf("unexpected progress after cancellation: %+v", reply)
	}
}
