//go:build desktopintegration

package keydesk

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"ant-chrome/backend/internal/keydesk/store"
)

// Hold the initial pull across pause and resume. A successful handoff proves
// the browser completed its checks before any replica data could arrive.
type smokePullGate struct {
	released atomic.Bool
	release  chan struct{}
}

func (g *smokePullGate) RoundTrip(r *http.Request) (*http.Response, error) {
	if r.URL.Path == "/api/desktop/pull" && !g.released.Load() {
		select {
		case <-g.release:
			g.released.Store(true)
		case <-r.Context().Done():
			r.Body.Close()
			return nil, r.Context().Err()
		}
	}
	return http.DefaultTransport.RoundTrip(r)
}

// TestDesktopSmoke reuses the isolated KeyPouch and encrypted desktop fixtures.
// The browser controls quit, while the host checks local persistence twice.
func TestDesktopSmoke(t *testing.T) {
	for _, name := range []string{"KEY_DESKTOP_BINARY", "KEY_DESKTOP_VERSION", "KEYPOUCH_DIR", "ANT_ROOT", "ANT_DIST", "DESKTOP_REPORT"} {
		need(t, os.Getenv(name) != "", "请通过 scripts/test-keypouch-smoke.sh 运行测试")
	}
	s := newTestSite(t)
	// Select five of six rows. All five must reach the opener before the
	// first one completes, and the unchecked row must never be dispatched.
	for _, name := range []string{"one", "two", "three", "four", "five", "six"} {
		s.web.create(t, s.group, name+"@example.test")
	}
	var mu sync.Mutex
	events := []testRow{}
	d := s.desktop("smoke", func(name string, data any) {
		mu.Lock()
		events = append(events, testRow{"name": name, "data": data})
		mu.Unlock()
	})
	gate := &smokePullGate{release: make(chan struct{})}
	d.http.Transport = gate
	local := "Lock-9-" + fixtureID()
	finalInput := "unfinished-" + fixtureID() + "@"
	var rejected, quit atomic.Int32
	draftOnDisk := func() bool {
		x := d.Request("GET", "/api/drafts", "")
		var rows []store.DraftSummary
		if x.Status != 200 || json.Unmarshal([]byte(x.Body), &rows) != nil || len(rows) != 1 {
			return false
		}
		x = d.Request("GET", "/api/drafts/"+rows[0].ID, "")
		var draft store.Draft
		return x.Status == 200 && json.Unmarshal([]byte(x.Body), &draft) == nil && draft.Form.Username == finalInput && draft.Revision > 0 && d.Status().Pending > 0
	}
	// Force an actual transaction abort when the draft and the outbox are
	// committed together. Only the disposable paused test vault is affected.
	fault := func(enabled bool) bool {
		d.mu.Lock()
		defer d.mu.Unlock()
		if d.v == nil || d.status.State != "paused" || d.status.Pending != 0 {
			return false
		}
		sql := "DROP TRIGGER smoke_disk_fault"
		if enabled {
			sql = "CREATE TRIGGER smoke_disk_fault BEFORE INSERT ON desk_pending WHEN NEW.kind='record_draft' BEGIN SELECT RAISE(ABORT,'smoke'); END"
		}
		_, err := d.v.db.Exec(sql)
		return err == nil
	}
	endpoint := "/" + fixtureID()
	bridge := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Method string
			Args   []string
		}
		if r.URL.Path != endpoint || r.Method != "POST" || r.Header.Get("Origin") != "" || r.Header.Get("Content-Type") != "application/json" || json.NewDecoder(io.LimitReader(r.Body, 4<<20)).Decode(&req) != nil {
			w.WriteHeader(400)
			return
		}
		var out any
		var err error
		switch {
		case req.Method == "events":
			mu.Lock()
			out, events = events, []testRow{}
			mu.Unlock()
		case req.Method == "KeyDesktopStatus":
			out = d.Status()
		case req.Method == "KeyDesktopRequest" && len(req.Args) == 3:
			reply := d.Request(req.Args[0], req.Args[1], req.Args[2])
			if req.Args[0] == "PUT" && strings.HasPrefix(req.Args[1], "/api/drafts/") && reply.Status == 500 {
				rejected.Add(1)
			}
			out = reply
		case req.Method == "KeyDesktopControl" && len(req.Args) == 2:
			out, err = d.Control(req.Args[0], req.Args[1])
		case req.Method == "releaseFirstPull":
			select {
			case gate.release <- struct{}{}:
				out = true
			case <-time.After(3 * time.Second):
				out = false
			}
		case req.Method == "failWrites":
			out = fault(true)
		case req.Method == "allowWrites":
			out = rejected.Load() > 0 && fault(false)
		case req.Method == "QuitAppOnly":
			out = quit.Add(1) == 1 && draftOnDisk()
		default:
			w.WriteHeader(400)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(testRow{"result": out, "error": err != nil})
	}))
	defer bridge.Close()
	files := httptest.NewServer(http.FileServer(http.Dir(os.Getenv("ANT_DIST"))))
	defer files.Close()
	root := filepath.Dir(reportFile(t, "smoke.json"))
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "node", filepath.Join(os.Getenv("ANT_ROOT"), "scripts", "desktop-smoke.mjs"), files.URL, bridge.URL+endpoint, root)
	cmd.Env = append(os.Environ(), "TEST_LOGIN_PASSWORD="+s.password, "TEST_LOCAL_PASSWORD="+local, "TEST_FINAL_INPUT="+finalInput)
	log, e := cmd.CombinedOutput()
	s.redaction(t, string(log))
	check(t, os.WriteFile(filepath.Join(root, "smoke.log"), log, 0600))
	t.Log(string(log))
	check(t, e)
	data, e := os.ReadFile(filepath.Join(root, "smoke.json"))
	check(t, e)
	s.redaction(t, string(data))
	need(t, !strings.Contains(string(data), finalInput), "报告包含草稿内容")
	var report struct {
		Passed bool
		Cases  []struct {
			Name   string
			Passed bool
		}
	}
	check(t, json.Unmarshal(data, &report))
	need(t, report.Passed && len(report.Cases) == 8, "浏览器步骤不完整")
	groupChecks := 0
	for _, c := range report.Cases {
		need(t, c.Passed, "浏览器检查失败")
		if strings.HasPrefix(c.Name, "分组右键") {
			groupChecks++
		}
	}
	need(t, groupChecks == 1, "分组右键检查缺失或重复")
	need(t, rejected.Load() > 0 && quit.Load() == 1 && draftOnDisk(), "退出时未确认最新草稿")
	need(t, len(decodeTest[[]store.DraftSummary](t, s.web.get(t, "/api/drafts"))) == 0, "暂停时发生回写")
	d.link.disconnect()
	d.close()
	d.open(nil)
	need(t, d.Status().State == "locked", "重启绕过锁定")
	d.control("unlock", testRow{"password": local})
	need(t, draftOnDisk(), "断网重启后未读到退出前的最后输入")
	check(t, os.WriteFile(filepath.Join(root, "reopened"), []byte("PASS\n"), 0600))
	t.Log("真实本地库已拒绝草稿事务，失败后没有退出。成功后仅一次退出回调，断网重开加密库并解锁验证最后输入和待传队列")
}
