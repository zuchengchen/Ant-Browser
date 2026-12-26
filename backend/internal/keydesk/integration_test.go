//go:build desktopintegration

// Run with scripts/test-keypouch-desktop.sh. All servers, synthetic users,
// browser contexts and vaults are disposable and use only loopback traffic.
package keydesk

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"ant-chrome/backend/internal/keydesk/auth"
	"ant-chrome/backend/internal/keydesk/store"
	"ant-chrome/backend/internal/keypouch"
)

type testRow = map[string]any

func TestDesktopIntegration(t *testing.T) {
	for _, name := range []string{"KEY_DESKTOP_BINARY", "KEY_DESKTOP_VERSION", "ANT_ROOT", "ANT_DIST", "DESKTOP_REPORT"} {
		if os.Getenv(name) == "" {
			t.Fatalf("请使用 scripts/test-keypouch-desktop.sh 运行联调，缺少 %s", name)
		}
	}
	t.Run("Browser", desktopBrowser)
	t.Run("Offline", desktopOffline)
	t.Run("MofaRecordInfo", desktopMofaRecordInfo)
	t.Run("PluginWriteback", desktopPluginWriteback)
	t.Run("Config", desktopConfig)
	t.Run("Mailboxes", desktopMailboxes)
	t.Run("Conflicts", desktopConflicts)
	t.Run("Interrupted", desktopInterrupted)
	t.Run("Security", desktopSecurity)
	t.Run("Recovery", desktopRecovery)
}

func need(t *testing.T, ok bool, why string, args ...any) {
	t.Helper()
	if !ok {
		t.Fatalf(why, args...)
	}
}
func check(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}
func eventually(t *testing.T, why string, condition func() bool) {
	t.Helper()
	end := time.Now().Add(25 * time.Second)
	for {
		if condition() {
			return
		}
		if time.Now().After(end) {
			t.Fatalf("等待超时，%s", why)
		}
		time.Sleep(50 * time.Millisecond)
	}
}
func encodeTest(t *testing.T, x any) string {
	t.Helper()
	if x == nil {
		return ""
	}
	b, e := json.Marshal(x)
	check(t, e)
	return string(b)
}
func decodeTest[T any](t *testing.T, s string) T {
	t.Helper()
	var result T
	check(t, json.Unmarshal([]byte(s), &result))
	return result
}
func fixtureID() string {
	b := make([]byte, 16)
	rand.Read(b)
	return hex.EncodeToString(b)
}
func recordPath(id int64) string { return "/api/records/" + strconv.FormatInt(id, 10) }
func reportFile(t *testing.T, name string) string {
	t.Helper()
	dir := filepath.Join(os.Getenv("DESKTOP_REPORT"), filepath.Base(t.Name()))
	check(t, os.MkdirAll(dir, 0700))
	return filepath.Join(dir, name)
}

type testRequest func(string, string, string) Reply

func (r testRequest) call(t *testing.T, code int, method, path string, payload any) string {
	t.Helper()
	reply := r(method, path, encodeTest(t, payload))
	// Diagnostic paths never include search strings, request or response bodies.
	if reply.Status != code {
		var reason struct{ Error string }
		_ = json.Unmarshal([]byte(reply.Body), &reason)
		t.Fatalf("%s %s 响应 %d (%s)，预期 %d", method, strings.Split(path, "?")[0], reply.Status, reason.Error, code)
	}
	return reply.Body
}
func (r testRequest) get(t *testing.T, path string) string {
	t.Helper()
	return r.call(t, 200, "GET", path, nil)
}
func (r testRequest) read(t *testing.T, id int64) store.Record {
	t.Helper()
	return decodeTest[store.Record](t, r.get(t, recordPath(id)))
}
func (r testRequest) create(t *testing.T, group int64, name string) store.Record {
	t.Helper()
	return decodeTest[store.Record](t, r.call(t, 201, "POST", "/api/records", testRow{"group_id": group, "username": name, "fields": testRow{}}))
}
func (r testRequest) edit(t *testing.T, rec store.Record) store.Record {
	t.Helper()
	return decodeTest[store.Record](t, r.call(t, 200, "PUT", recordPath(rec.ID), rec))
}
func (r testRequest) count(t *testing.T, pattern string) int {
	t.Helper()
	return decodeTest[struct{ Total int }](t, r.get(t, "/api/records?q="+url.QueryEscape(pattern))).Total
}
func (r testRequest) history(t *testing.T, id int64) []store.HistoryEntry {
	t.Helper()
	return decodeTest[[]store.HistoryEntry](t, r.get(t, recordPath(id)+"/history"))
}
func (r testRequest) stock(t *testing.T) store.OutlookMailboxStock {
	t.Helper()
	return decodeTest[store.OutlookMailboxStock](t, r.get(t, "/api/outlook-mailboxes"))
}

type testSite struct {
	t                            *testing.T
	root, addr, password, canary string
	mofaOrigin                   string
	proc                         *exec.Cmd
	log                          *os.File
	web                          testRequest
	group                        int64
}

func newTestSite(t *testing.T) *testSite {
	t.Helper()
	return newTestSiteWithMofaOrigin(t, "")
}

func newTestSiteWithMofaOrigin(t *testing.T, origin string) *testSite {
	t.Helper()
	l, e := net.Listen("tcp4", "127.0.0.1:0")
	check(t, e)
	s := &testSite{t: t, root: t.TempDir(), addr: l.Addr().String(), password: "Synthetic9-" + fixtureID(), canary: fixtureID(), mofaOrigin: origin}
	check(t, l.Close())
	s.log, e = os.OpenFile(filepath.Join(s.root, "server.log"), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	check(t, e)
	t.Cleanup(func() {
		s.stop()
		check(t, s.log.Close())
		data, err := os.ReadFile(s.log.Name())
		check(t, err)
		s.redaction(t, string(data))
		redacted := strings.NewReplacer("alice", "<user-1>", "bob", "<user-2>", s.root, "<tmp>").Replace(string(data))
		check(t, os.WriteFile(reportFile(t, "key.log"), []byte(redacted), 0600))
	})
	check(t, os.WriteFile(filepath.Join(s.root, "db.key"), []byte(fixtureID()+fixtureID()), 0600))
	for _, name := range []string{"alice", "bob"} {
		cmd := s.command("user", "create", name)
		cmd.Stdin = strings.NewReader(s.password + "\n")
		check(t, cmd.Run())
	}
	s.start()
	s.web = s.session("alice")
	groups := decodeTest[[]store.Group](t, s.web.get(t, "/api/groups"))
	need(t, len(groups) > 0, "初始化缺少分组")
	s.group = groups[0].ID
	return s
}
func (s *testSite) redaction(t *testing.T, data string) {
	t.Helper()
	need(t, !strings.Contains(data, s.password) && !strings.Contains(data, s.canary) && !strings.Contains(data, privateSample) && !strings.Contains(data, "Synthetic9-") && !strings.Contains(data, "Changed9-") && !strings.Contains(data, "Lock-9-"), "日志或界面报告中出现敏感内容")
}
func (s *testSite) command(args ...string) *exec.Cmd {
	c := exec.Command(os.Getenv("KEY_DESKTOP_BINARY"), args...)
	c.Dir = s.root
	c.Stdout = s.log
	c.Stderr = s.log
	// Whitelist variables. In particular never inherit configured backup
	// destinations, production key material, external DBs or import hooks.
	c.Env = []string{"KEYMEMO_ADDR=" + s.addr, "KEYMEMO_DATA_DIR=" + filepath.Join(s.root, "data"),
		"KEYMEMO_KEY_FILE=" + filepath.Join(s.root, "db.key"), "KEYMEMO_COOKIE_SECURE=false",
		"KEYMEMO_ANT_ENABLED=true", "KEYMEMO_SUB2API_DB_DSN=", "KEYMEMO_MOFA_OBSERVATION_ORIGIN=" + s.mofaOrigin, "HOME=" + s.root}
	return c
}
func (s *testSite) url() string { return "http://" + s.addr }
func (s *testSite) start() {
	t := s.t
	s.proc = s.command("serve")
	check(t, s.proc.Start())
	probe := http.Client{Timeout: time.Second}
	eventually(t, "Key 服务启动和嵌入版本核验", func() bool {
		res, e := probe.Get(s.url() + "/api/version")
		if e != nil {
			return false
		}
		defer res.Body.Close()
		var version struct{ Version string }
		check(t, json.NewDecoder(res.Body).Decode(&version))
		need(t, res.StatusCode == 200 && version.Version == os.Getenv("KEY_DESKTOP_VERSION"), "运行版本与本次 Key 构建不匹配")
		t.Logf("KeyPouch %s，loopback %s", version.Version, s.addr)
		return true
	})
}
func (s *testSite) stop() {
	if s.proc == nil || s.proc.Process == nil {
		return
	}
	proc := s.proc
	s.proc = nil
	if e := proc.Process.Signal(os.Interrupt); e != nil {
		s.t.Error(e)
	}
	timeout := time.AfterFunc(10*time.Second, func() { _ = proc.Process.Kill() })
	defer timeout.Stop()
	if e := proc.Wait(); e != nil {
		s.t.Errorf("Key 退出失败 %v", e)
	}
}
func (s *testSite) login(name string) testRow {
	return testRow{"username": name, "password": s.password}
}
func (s *testSite) session(name string) testRequest {
	t := s.t
	jar, err := cookiejar.New(nil)
	check(t, err)
	client := http.Client{Timeout: 8 * time.Second, Jar: jar, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	var csrf string
	fn := testRequest(func(method, path, body string) Reply {
		req, e := http.NewRequest(method, s.url()+path, strings.NewReader(body))
		check(t, e)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-CSRF-Token", csrf)
		res, e := client.Do(req)
		check(t, e)
		defer res.Body.Close()
		b, e := io.ReadAll(res.Body)
		check(t, e)
		return Reply{Status: res.StatusCode, Body: string(b)}
	})
	login := fn.call(t, 200, "POST", "/api/login", s.login(name))
	csrf = decodeTest[struct{ CSRF string }](t, login).CSRF
	need(t, csrf != "", "网页登录缺少 CSRF")
	return fn
}

// The proxy delivers actual SSE, JSON and errors. Its audit log intentionally
// contains only route names, counts, cursor positions and outcome codes.
type wireEntry struct {
	At                             time.Time
	Path                           string
	Status                         int
	Sent, Received, Edits, Changes int
	From, To                       int64
	More, Lost, Applied            bool
	PageSize                       string `json:",omitempty"`
	Kinds                          []string
	op                             string
}
type testLink struct {
	*httptest.Server
	down, lose atomic.Bool
	mu         sync.Mutex
	trace      []wireEntry
}

func (l *testLink) entries() []wireEntry {
	l.mu.Lock()
	defer l.mu.Unlock()
	return slices.Clone(l.trace)
}
func (l *testLink) disconnect() {
	l.down.Store(true)
	l.CloseClientConnections()
}
func (l *testLink) connect() { l.down.Store(false) }
func (s *testSite) link(name string) *testLink {
	t := s.t
	link := new(testLink)
	dest, e := url.Parse(s.url())
	check(t, e)
	proxy := httputil.NewSingleHostReverseProxy(dest)
	proxy.ErrorHandler = func(w http.ResponseWriter, r *http.Request, e error) { w.WriteHeader(503) }
	proxy.ModifyResponse = func(resp *http.Response) error {
		req := resp.Request
		item := wireEntry{Path: req.URL.Path, Status: resp.StatusCode, At: time.Now()}
		item.PageSize = req.Header.Get("X-Key-Page-Size")
		if req.GetBody != nil {
			b, err := req.GetBody()
			if err != nil {
				return err
			}
			defer b.Close()
			var batch store.DesktopBatch
			if strings.HasPrefix(item.Path, "/api/desktop/") {
				if err = json.NewDecoder(b).Decode(&batch); err != nil {
					return err
				}
				item.From = batch.Cursor.Seq
				item.Edits = len(batch.Edits)
				item.op = batch.Op
				for _, e := range batch.Edits {
					item.Kinds = append(item.Kinds, e.Kind)
				}
			}
			item.Sent = int(req.ContentLength)
		}
		if strings.HasPrefix(item.Path, "/api/desktop/") {
			body, err := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if err != nil {
				return err
			}
			item.Received = len(body)
			resp.Body = io.NopCloser(bytes.NewReader(body))
			if resp.StatusCode == 200 {
				var out struct {
					store.DesktopPage
					Applied bool
				}
				if e := json.Unmarshal(body, &out); e != nil {
					return e
				}
				item.Changes = len(out.Changes)
				item.More = out.More
				item.To = out.Cursor.Seq
				item.Applied = out.Applied
				for _, c := range out.Changes {
					item.Kinds = append(item.Kinds, c.Kind)
				}
				if item.Path == "/api/desktop/push" && link.lose.CompareAndSwap(true, false) {
					// Key has committed. Abort this TCP response before the
					// client reads even the status line.
					item.Lost = true
					link.down.Store(true)
				}
			}
		}
		link.mu.Lock()
		link.trace = append(link.trace, item)
		link.mu.Unlock()
		if item.Lost {
			panic(http.ErrAbortHandler)
		}
		return nil
	}
	link.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if link.down.Load() {
			panic(http.ErrAbortHandler)
		}
		if r.Body != nil && r.Body != http.NoBody {
			b, err := io.ReadAll(r.Body)
			_ = r.Body.Close()
			if err != nil {
				panic(http.ErrAbortHandler)
			}
			if bytes.Contains(b, []byte(s.canary)) {
				t.Error("上传了浏览器配置标记")
				w.WriteHeader(403)
				return
			}
			if strings.HasPrefix(r.URL.Path, "/api/desktop/") {
				for _, key := range []string{"cookie", "proxy", "fingerprint", "userDataDir", "bookmarks", "extensions", "session", "csrf", "profile_dir"} {
					if bytes.Contains(b, []byte(`"`+key+`":`)) {
						t.Errorf("同步请求意外包含 %s", key)
						w.WriteHeader(403)
						return
					}
				}
			}
			r.GetBody = func() (io.ReadCloser, error) { return io.NopCloser(bytes.NewReader(b)), nil }
			r.Body, _ = r.GetBody()
		}
		proxy.ServeHTTP(w, r)
	}))
	t.Cleanup(func() {
		link.CloseClientConnections()
		link.Close()
		data, e := json.MarshalIndent(link.entries(), "", "  ")
		check(t, e)
		check(t, os.WriteFile(reportFile(t, "requests-"+name+".json"), data, 0600))
	})
	return link
}

type testDesktop struct {
	*Client
	s          *testSite
	link       *testLink
	root, name string
	api        testRequest
}

func (s *testSite) desktop(name string, emit func(string, any)) *testDesktop {
	t := s.t
	d := &testDesktop{s: s, link: s.link(name), root: t.TempDir(), name: name}
	folder := filepath.Join(d.root, "profiles", "example", "Default")
	check(t, os.MkdirAll(folder, 0700))
	check(t, os.WriteFile(filepath.Join(folder, "Cookies"), []byte(s.canary), 0600))
	d.open(emit)
	t.Cleanup(d.close)
	return d
}
func (d *testDesktop) open(emit func(string, any)) {
	if emit == nil {
		emit = func(string, any) {}
	}
	d.Client = New(d.root, d.name, d.link.URL, emit)
	d.api = d.Request
}
func (d *testDesktop) close() {
	if d.Client != nil {
		d.Close()
		d.Client = nil
	}
}
func (d *testDesktop) signIn(user string) {
	t := d.s.t
	d.api.call(t, 200, "POST", "/api/login", d.s.login(user))
	d.synced()
	need(t, d.Status().Username == user, "账号不匹配")
}
func (d *testDesktop) synced() {
	t := d.s.t
	defer func() {
		if t.Failed() {
			st := d.Status()
			t.Logf("%s 同步状态 %s 待传 %d 冲突 %d", d.name, st.State, st.Pending, st.Conflicts)
		}
	}()
	eventually(t, "等待 "+d.name+" 的待传队列清空", func() bool {
		st := d.Status()
		return st.State == "online" && !st.Initializing && st.Last != "" && st.Pending == 0 && st.Downloads == 0 && st.Conflicts == 0
	})
}
func (d *testDesktop) control(action string, x any) string {
	t := d.s.t
	out, e := d.Control(action, encodeTest(t, x))
	need(t, e == nil, "%s 失败，状态 %s", action, d.Status().State)
	return out
}
func (d *testDesktop) waitRecord(id int64, condition func(store.Record) bool) {
	t := d.s.t
	eventually(t, "等待 "+d.name+" 的记录及版本", func() bool {
		reply := d.api("GET", recordPath(id), "")
		return reply.Status == 200 && condition(decodeTest[store.Record](t, reply.Body))
	})
}
func (d *testDesktop) stopped() {
	d.link.disconnect()
	d.control("sync", testRow{})
	eventually(d.s.t, "识别网络中断", func() bool { return d.Status().State == "offline" })
}

// Only the local Playwright process receives the one-run bridge path. Emitted
// events are forwarded unmodified; the bridge never polls the business APIs
// to refresh either UI.
func desktopBrowser(t *testing.T) {
	s := newTestSite(t)
	var mu sync.Mutex
	events := []testRow{}
	d := s.desktop("browser", func(name string, data any) {
		mu.Lock()
		events = append(events, testRow{"name": name, "data": data})
		mu.Unlock()
	})
	b := s.desktop("observer", nil)
	b.signIn("alice")
	endpoint := "/" + fixtureID()
	bridge := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Method string
			Args   []string
		}
		if r.URL.Path != endpoint || r.Method != "POST" || r.Header.Get("Origin") != "" || r.Header.Get("Content-Type") != "application/json" ||
			json.NewDecoder(io.LimitReader(r.Body, 4<<20)).Decode(&req) != nil {
			w.WriteHeader(400)
			return
		}
		var result any
		var e error
		switch {
		case req.Method == "events" && len(req.Args) == 0:
			mu.Lock()
			result, events = events, []testRow{}
			mu.Unlock()
		case req.Method == "KeyDesktopStatus" && len(req.Args) == 0:
			result = d.Status()
		case req.Method == "KeyDesktopRequest" && len(req.Args) == 3:
			result = d.Request(req.Args[0], req.Args[1], req.Args[2])
		case req.Method == "KeyDesktopControl" && len(req.Args) == 2:
			result, e = d.Control(req.Args[0], req.Args[1])
		case req.Method == "KeyDesktopRunning":
			result = []int64{}
		default:
			w.WriteHeader(400)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(testRow{"result": result, "error": e != nil})
	}))
	defer bridge.Close()
	files := httptest.NewServer(http.FileServer(http.Dir(os.Getenv("ANT_DIST"))))
	defer files.Close()
	path := reportFile(t, "desktop-ui.json")
	ui := exec.Command("node", filepath.Join(os.Getenv("ANT_ROOT"), "scripts", "desktop-ui.mjs"), files.URL, bridge.URL+endpoint, filepath.Dir(path), "alice", s.url())
	ui.Env = append(os.Environ(), "TEST_LOGIN_PASSWORD="+s.password)
	out, e := ui.CombinedOutput()
	s.redaction(t, string(out))
	check(t, os.WriteFile(reportFile(t, "desktop-ui.log"), out, 0600))
	t.Log(string(out))
	check(t, e)
	report, e := os.ReadFile(path)
	check(t, e)
	s.redaction(t, string(report))
	var result struct {
		Passed          bool
		Count, Expected int
		Transfers       []struct {
			Direction string
			Ms        int
		}
		Screenshots []struct {
			Name          string
			Width, Height int
		}
	}
	check(t, json.Unmarshal(report, &result))
	need(t, result.Passed && result.Count == result.Expected && result.Count >= 33 && len(result.Transfers) == 3, "UI 结果不完整")
	for i, dir := range []string{"desktop-to-web", "web-to-desktop", "desktop-edit-to-web"} {
		transfer := result.Transfers[i]
		need(t, transfer.Direction == dir && transfer.Ms > 0 && transfer.Ms <= 3000, "单条提交到另一端界面超时或缺少时间")
		t.Logf("%s 到另一端界面可见 %d ms", dir, transfer.Ms)
	}
	for _, size := range [][2]int{{1200, 700}, {1750, 1000}, {1366, 768}} {
		count := 0
		for _, shot := range result.Screenshots {
			if shot.Width == size[0] && shot.Height == size[1] {
				info, e := os.Stat(reportFile(t, shot.Name))
				check(t, e)
				need(t, info.Size() > 1000, "截图为空")
				count++
			}
		}
		need(t, count >= 3, "尺寸 %dx%d 缺少列表、详情或批量弹窗截图", size[0], size[1])
	}
	d.synced()
	fields := decodeTest[[]store.Field](t, s.web.get(t, "/api/fields"))
	refreshField := slices.IndexFunc(fields, func(field store.Field) bool {
		return field.Role == "key_refreshed" && !field.Archived
	})
	need(t, refreshField >= 0, "缺少 key是否已刷 字段")
	refreshKey := strconv.FormatInt(fields[refreshField].ID, 10)
	eventually(t, "第二客户端收到网页和桌面修改", func() bool {
		rows := decodeTest[struct{ Items []store.Record }](t, b.api.get(t, "/api/records")).Items
		if len(rows) != 1 || rows[0].Prefix != "试用已结算" || rows[0].Fields[refreshKey] != "是" {
			return false
		}
		webRecord := s.web.read(t, rows[0].ID)
		return rows[0].Version == webRecord.Version && webRecord.Fields[refreshKey] == "是"
	})
	need(t, d.Status().Conflicts == 0, "正常编辑产生冲突")
}

const privateSample = "Trial-private-value-478293"
const draftKey = "26baa670-63a1-46a1-ba89-a62814c44563"
const draftPath = "/api/drafts/" + draftKey

func testDraft(revision int, username string) testRow {
	return testRow{"revision": revision, "form": testRow{"username": username, "password": privateSample, "totp_secret": "?raw!", "fields": testRow{"99999": "2026-12-xx"}}, "import_text": " unfinished\n\t"}
}
func assertDraft(t *testing.T, api testRequest, revision int64, username string) {
	t.Helper()
	draft := decodeTest[store.Draft](t, api.get(t, draftPath))
	need(t, draft.Revision == revision && draft.Form.Username == username && draft.Form.Password == privateSample && draft.Form.TOTPSecret == "?raw!" && draft.Form.Fields["99999"] == "2026-12-xx" && draft.ImportText == " unfinished\n\t", "草稿版本或未完成输入发生变化")
}

type testItem struct {
	ID, Kind, Entity, Action, User, Device, At string
	Base, Local, Remote, Before, After         testRow
	Fields                                     []string
}
type testItems struct {
	Total int
	Token string
	Items []testItem
}

func (d *testDesktop) items(action string, query testRow) testItems {
	return decodeTest[testItems](d.s.t, d.control(action, query))
}
func (d *testDesktop) history(kind, entity string) []testItem {
	return d.items("history", testRow{"kind": kind, "entity": entity, "limit": 100}).Items
}
func (d *testDesktop) snapshot(id string) testItem {
	return decodeTest[testItem](d.s.t, d.control("snapshot", testRow{"id": id}))
}
func desktopOffline(t *testing.T) {
	s := newTestSite(t)
	// Each record also has a history entry, so even a 500-change initial
	// page requires a continuation. Old servers can still use 128 per page.
	var lines []string
	for i := 0; i < 260; i++ {
		lines = append(lines, fmt.Sprintf("import%03d@example.test----synthetic-password----JBSWY3DPEHPK3PXP", i))
	}
	data := s.web.call(t, 201, "POST", "/api/records/import", testRow{"group_id": s.group, "text": strings.Join(lines, "\n")})
	ids := decodeTest[struct{ Created []int64 }](t, data).Created
	need(t, len(ids) == len(lines), "网站批量导入数不符")
	a := s.desktop("offline", nil)
	a.signIn("alice")
	need(t, a.api.count(t, "import") == len(ids) && a.api.read(t, ids[0]).Username == "import000@example.test" && a.api.read(t, ids[len(ids)-1]).Username == "import259@example.test", "首次分页导入不完整")
	tip := int64(0)
	pages := 0
	initial := true
	for _, entry := range a.link.entries() {
		if entry.Path == "/api/desktop/pull" && entry.Status == 200 {
			if initial {
				need(t, entry.PageSize == "500", "首次同步没有申请大页")
				initial = entry.More
			} else {
				need(t, entry.PageSize == "", "普通同步仍在申请首次同步页大小")
			}
			need(t, entry.From == tip && entry.To >= tip, "首次同步游标不连续")
			tip = entry.To
			if entry.Changes > 0 {
				pages++
			}
		}
	}
	need(t, !initial && pages >= 2 && tip > 0, "没有实际完成分页")
	a.stopped()
	grp := decodeTest[store.Group](t, a.api.call(t, 201, "POST", "/api/groups", testRow{"name": "离线分组"}))
	rec := a.api.create(t, grp.ID, "local@example.test")
	profile, e := a.Profile(rec.ID)
	check(t, e)
	need(t, profile.Email == rec.Username && profile.GroupName == grp.Name && profile.UID != "", "离线创建记录时缺少绑定标识")
	check(t, a.Bind(rec.ID, profile.UID, "profile-1"))
	need(t, a.Bind(rec.ID, fixtureID(), "other") != nil, "错误身份的绑定未被拒绝")
	rec.Prefix = "本机"
	rec = a.api.edit(t, rec)
	need(t, rec.Version == 2 && rec.CreatedBy == "alice" && a.api.count(t, "local@example.test") == 1, "离线新增、编辑和检索失败")
	path := recordPath(ids[0])
	a.api.call(t, 204, "DELETE", path, nil)
	need(t, a.api.read(t, ids[0]).DeletedAt != nil && a.api.count(t, "import000") == 0, "离线删除仍出现在列表")
	a.api.call(t, 200, "POST", path+"/restore", testRow{})
	a.api.call(t, 204, "DELETE", recordPath(ids[1]), nil)
	a.api.call(t, 200, "PUT", draftPath, testDraft(1, "unfinished@"))
	a.api.call(t, 200, "PUT", draftPath, testDraft(2, "revised@"))
	for _, v := range a.history("record_draft", draftKey) {
		need(t, v.User == "alice" && v.At != "" && v.Device != "", "本机草稿缺少操作者、时间或设备")
	}
	a.api.call(t, 409, "PUT", draftPath, testDraft(1, "late@"))
	assertDraft(t, a.api, 2, "revised@")
	need(t, len(a.history("record_draft", draftKey)) >= 2, "本地草稿没有记录每个版本")
	need(t, a.Status().Pending >= 8, "离线变更未完整进入待传队列")
	s.redaction(t, a.control("queue", testRow{}))
	need(t, s.web.count(t, "local@example.test") == 0 && s.web.read(t, ids[1]).DeletedAt == nil, "断网期间发生回写")
	remote := s.web.read(t, ids[2])
	remote.Prefix = "站点"
	s.web.edit(t, remote)
	firstRequest := len(a.link.entries())
	a.link.connect()
	a.synced()
	a.waitRecord(ids[2], func(r store.Record) bool { return r.Prefix == "站点" })
	server := s.web.read(t, rec.ID)
	need(t, server.GroupID == grp.ID && server.Prefix == rec.Prefix && server.Version == rec.Version && server.CreatedBy == rec.CreatedBy, "离线关联、身份或版本回传错误")
	need(t, s.web.read(t, ids[0]).DeletedAt == nil && s.web.read(t, ids[1]).DeletedAt != nil, "回收站与恢复未同步")
	assertDraft(t, s.web, 2, "revised@")
	links, e := a.Links()
	check(t, e)
	need(t, links[rec.ID] == "profile-1", "离线新增记录同步后丢失本机绑定")
	cursor := tip
	for _, entry := range a.link.entries()[firstRequest:] {
		if entry.Path == "/api/desktop/pull" && entry.Status == 200 {
			need(t, entry.PageSize == "", "重连增量拉取仍在申请首次同步页大小")
			need(t, entry.From == cursor && entry.Changes < len(lines), "重连未按最后一次提交的游标增量下载")
			cursor = entry.To
		}
	}
	need(t, cursor > tip, "重连没有推进游标")
	// A new device must rebuild the old revisions from the server.
	b := s.desktop("fresh", nil)
	b.signIn("alice")
	other, e := b.Links()
	check(t, e)
	need(t, len(other) == 0, "其他设备继承了本机浏览器绑定")
	assertDraft(t, b.api, 2, "revised@")
	drafts := b.history("record_draft", draftKey)
	need(t, len(drafts) >= 2, "全新设备缺少更早的草稿")
	var first string
	for _, item := range drafts {
		snapshot := b.snapshot(item.ID)
		if strings.Contains(encodeTest(t, snapshot.After), "unfinished@") {
			first = item.ID
		}
	}
	need(t, first != "", "全新设备无法打开草稿旧版本")
	b.api.call(t, 204, "DELETE", draftPath+"?revision=2", nil)
	b.api.call(t, 409, "PUT", draftPath, testDraft(3, "late@"))
	b.synced()
	eventually(t, "删除标记跨端到达", func() bool { return a.api("GET", draftPath, "").Status == 404 })
	need(t, len(a.history("record_draft", draftKey)) >= 3, "删除后丢失草稿历史")
	s.web.call(t, 409, "PUT", draftPath, testDraft(4, "late@"))
	b.control("restore", testRow{"id": first, "side": "after", "field": ""})
	b.synced()
	restored := decodeTest[[]store.DraftSummary](t, s.web.get(t, "/api/drafts"))
	need(t, len(restored) == 1 && restored[0].Username == "unfinished@" && restored[0].ID != draftKey, "恢复已删除草稿未保留独立编号或早期输入")
	eventually(t, "恢复后的新草稿回到原设备", func() bool { return a.api("GET", "/api/drafts/"+restored[0].ID, "").Status == 200 })
	a.api.call(t, 404, "GET", draftPath, nil)
	n := len(a.link.entries())
	a.control("sync", testRow{})
	eventually(t, "空闲状态的增量查询", func() bool {
		entries := a.link.entries()
		for _, e := range entries[n:] {
			if e.Path == "/api/desktop/pull" && e.Status == 200 && e.From > 0 && e.To == e.From && e.Changes == 0 {
				return true
			}
		}
		return false
	})
	a.synced()
	for _, e := range a.link.entries()[n:] {
		need(t, e.Path != "/api/desktop/push", "空闲同步触发回传循环")
	}
	t.Logf("首次分页 %d 次，游标 %d。离线新增、修改、查询、回收站、草稿、晚到写入及全新设备历史已核对", pages, tip)
}

func (d *testDesktop) conflict() testItem {
	t := d.s.t
	eventually(t, "冲突进入同步中心", func() bool { return d.Status().Conflicts > 0 })
	list := d.items("conflicts", testRow{}).Items
	need(t, len(list) > 0 && list[0].ID != "" && len(list[0].Fields) > 0, "缺少逐项冲突证据")
	return list[0]
}
func (d *testDesktop) resolve(item testItem, side string) {
	choices := testRow{}
	for _, k := range item.Fields {
		choices[k] = side
	}
	d.control("resolve", testRow{"id": item.ID, "choices": choices})
	d.synced()
}
func desktopMailboxes(t *testing.T) {
	s := newTestSite(t)
	var notes string
	for _, field := range decodeTest[[]store.Field](t, s.web.get(t, "/api/fields")) {
		if field.Role == "notes" {
			notes = fmt.Sprint(field.ID)
		}
	}
	need(t, notes != "", "未初始化备注字段")
	var ids []int64
	var lines []string
	for i := 0; i < 8; i++ {
		rec := decodeTest[store.Record](t, s.web.call(t, 201, "POST", "/api/records", testRow{
			"username": fmt.Sprintf("target%d@example.test", i), "group_id": s.group, "fields": testRow{notes: "原始备注"}}))
		ids = append(ids, rec.ID)
		lines = append(lines, fmt.Sprintf("mail%d@example.test----%s", i, privateSample))
	}
	stock := func(api testRequest, text string, added, dup int) {
		result := decodeTest[store.OutlookMailboxImportResult](t, api.call(t, 200, "POST", "/api/outlook-mailboxes", testRow{"text": text}))
		need(t, result.Added == added && result.Duplicates == dup, "邮箱入库或去重错误")
	}
	stock(s.web, strings.Join(lines[:2], "\n"), 2, 0)
	a := s.desktop("mailA", nil)
	a.signIn("alice")
	b := s.desktop("mailB", nil)
	b.signIn("alice")
	a.stopped()
	stock(a.api, strings.Join(lines[1:4], "\n"), 2, 1)
	claim := func(api testRequest, id int64, code int) {
		api.call(t, code, "POST", recordPath(id)+"/outlook-mailbox", testRow{})
	}
	claim(a.api, ids[0], 200)
	claim(a.api, ids[0], 200)
	batch := func(query testRow, assigned, used, shortage int) {
		result := decodeTest[store.OutlookMailboxBatchResult](t, a.api.call(t, 200, "POST", "/api/records/outlook-mailboxes", query))
		need(t, result.Assigned == assigned && result.AlreadyUsed == used && result.Shortage == shortage, "批量领用的已用、可用和缺货统计不一致")
	}
	batch(testRow{"ids": []int64{ids[2], ids[1], ids[0]}}, 2, 1, 0)
	batch(testRow{"group_id": s.group}, 1, 3, 4)
	claim(a.api, ids[4], 409)
	inspect := func(api testRequest) {
		result := api.stock(t)
		need(t, result.Used == 4 && result.Available == 0, "OL 库存用量错误")
		for i, id := range ids[:4] {
			rec := api.read(t, id)
			need(t, rec.OutlookMailboxUsed && rec.OutlookMailboxEmail == strings.Split(lines[i], "----")[0] && rec.Fields[notes] == "原始备注\n\n"+lines[i] && rec.Version == 2, "OL 顺序、备注追加或记录版本错误")
		}
	}
	inspect(a.api)
	need(t, s.web.stock(t).Used == 0, "断网期间库存已经向服务端回写")
	a.link.connect()
	a.synced()
	b.waitRecord(ids[3], func(r store.Record) bool { return r.OutlookMailboxUsed })
	inspect(b.api)
	inspect(s.web)
	for _, id := range ids[:4] {
		log := s.web.history(t, id)
		count := 0
		for _, h := range log {
			if h.Action == "outlook_mailbox" {
				count++
			}
		}
		need(t, count == 1, "单次领用产生多次服务端历史")
	}
	stock(s.web, strings.Join(lines[4:7], "\n"), 3, 0)
	eventually(t, "两个客户端均收到补货", func() bool { return a.api.stock(t).Available == 3 && b.api.stock(t).Available == 3 })
	a.stopped()
	claim(a.api, ids[4], 200)
	claim(b.api, ids[5], 200)
	b.synced()
	a.link.connect()
	one := a.conflict()
	need(t, one.Kind == "outlook_mailbox" && one.Local["record_id"] == float64(ids[4]) && one.Remote["record_id"] == float64(ids[5]), "同一邮箱被不同记录领用的双方证据不完整")
	need(t, s.web.read(t, ids[4]).Fields[notes] == "原始备注" && s.web.read(t, ids[5]).Fields[notes] == "原始备注\n\n"+lines[4], "冲突中的记录备注被静默覆盖")
	unrelated := s.web.create(t, s.group, "while-conflicted@example.test")
	a.waitRecord(unrelated.ID, func(r store.Record) bool { return r.Version == unrelated.Version })
	a.resolve(one, "remote")
	a.stopped()
	claim(a.api, ids[6], 200)
	claim(b.api, ids[4], 200)
	claim(b.api, ids[6], 200)
	b.synced()
	a.link.connect()
	two := a.conflict()
	evidence := encodeTest(t, []any{two.Local, two.Remote})
	need(t, strings.Contains(evidence, "mail5@example.test") && strings.Contains(evidence, "mail6@example.test"), "同一记录分配多个邮箱时未保留双方证据")
	need(t, s.web.stock(t).Used == 7 && s.web.stock(t).Available == 0, "争议库存被释放")
	unrelated.Prefix = "独立更新"
	s.web.edit(t, unrelated)
	a.waitRecord(unrelated.ID, func(r store.Record) bool { return r.Prefix == unrelated.Prefix })
	need(t, a.Status().Conflicts == 1, "无关数据更新错误消除了待处理项")
	need(t, a.api.stock(t).Available == 0, "另一端已领用且仍有争议的邮箱出现在本机可用库存")
	claim(a.api, ids[7], 409)
	need(t, a.api.read(t, ids[7]).Fields[notes] == "原始备注", "争议库存被再次分配到其他记录")
	a.resolve(two, "remote")
	for _, r := range []testRequest{a.api, b.api, s.web} {
		rec := r.read(t, ids[6])
		need(t, rec.Version == 2 && rec.Fields[notes] == "原始备注\n\n"+lines[6], "冲突处理改变了网站选择")
		need(t, r.stock(t).Used == 7 && r.stock(t).Available == 0, "两端库存不一致")
	}
	t.Log("单条、勾选、分组领用与缺货，去重、库存顺序、备注、历史和两类重复领用冲突均已核对")
}

func desktopConflicts(t *testing.T) {
	s := newTestSite(t)
	rec := s.web.create(t, s.group, "original@example.test")
	a := s.desktop("writerA", nil)
	a.signIn("alice")
	b := s.desktop("writerB", nil)
	b.signIn("alice")
	a.stopped()
	b.stopped()
	left, right := a.api.read(t, rec.ID), b.api.read(t, rec.ID)
	left.Prefix = "本机"
	right.Username = "other@example.test"
	a.api.edit(t, left)
	b.api.edit(t, right)
	a.link.connect()
	b.link.connect()
	a.synced()
	b.synced()
	merged := func(r store.Record) bool {
		return r.Prefix == left.Prefix && r.Username == right.Username && r.Version == 3 && r.CreatedBy == rec.CreatedBy
	}
	a.waitRecord(rec.ID, merged)
	b.waitRecord(rec.ID, merged)
	need(t, merged(s.web.read(t, rec.ID)), "不同字段没有自动合并")
	a.stopped()
	left, right = a.api.read(t, rec.ID), b.api.read(t, rec.ID)
	left.Prefix = "本机二"
	right.Prefix = "网站二"
	a.api.edit(t, left)
	b.api.edit(t, right)
	b.synced()
	a.link.connect()
	clash := a.conflict()
	need(t, slices.Contains(clash.Fields, "prefix") && clash.Base["prefix"] == "本机" && clash.Remote["prefix"] == right.Prefix && clash.Local["prefix"] == left.Prefix, "同字段三方值错误")
	_, e := a.Control("resolve", encodeTest(t, testRow{"id": clash.ID, "choices": testRow{}}))
	need(t, e != nil && a.Status().Conflicts == 1, "未作选择就消除了冲突")
	a.resolve(clash, "local")
	b.waitRecord(rec.ID, func(r store.Record) bool { return r.Prefix == left.Prefix && r.Version == 5 })
	need(t, s.web.read(t, rec.ID).Prefix == left.Prefix, "局部选择未同步")
	a.stopped()
	a.api.call(t, 204, "DELETE", recordPath(rec.ID), nil)
	right = b.api.read(t, rec.ID)
	right.Prefix = "删除冲突"
	b.api.edit(t, right)
	b.synced()
	a.link.connect()
	clash = a.conflict()
	need(t, slices.Contains(clash.Fields, "$") && clash.Local["deleted_at"] != nil && clash.Remote["prefix"] == right.Prefix, "删除和修改冲突缺少完整版本")
	a.resolve(clash, "remote")
	need(t, a.api.read(t, rec.ID).DeletedAt == nil && a.api.read(t, rec.ID).Prefix == right.Prefix, "网站保留选择失效")
	// Compare one older snapshot with the newest one on a freshly paired replica.
	c := s.desktop("historyReader", nil)
	c.signIn("alice")
	itemID := strconv.FormatInt(rec.ID, 10)
	var old, mid string
	for _, item := range c.history("record", itemID) {
		v := c.snapshot(item.ID)
		if v.After["username"] == rec.Username && v.After["prefix"] == "" {
			old = item.ID
		}
		if v.After["prefix"] == "本机二" {
			mid = item.ID
		}
	}
	need(t, old != "" && mid != "", "新设备缺少已有版本")
	before := s.web.read(t, rec.ID)
	c.control("restore", testRow{"id": mid, "side": "after", "field": "prefix"})
	c.synced()
	after := s.web.read(t, rec.ID)
	need(t, after.Prefix == "本机二" && after.Username == before.Username && after.Version == before.Version+1, "恢复单个字段未生成独立版本")
	c.control("restore", testRow{"id": old, "side": "after", "field": ""})
	c.synced()
	restored := s.web.read(t, rec.ID)
	need(t, restored.Username == rec.Username && restored.Prefix == "" && restored.Version == after.Version+1 && restored.CreatedBy == before.CreatedBy, "恢复完整记录没有保留身份或版本")
	a.waitRecord(rec.ID, func(r store.Record) bool { return r.Version == restored.Version && r.Username == rec.Username })
	need(t, len(c.history("desktop_event", "")) >= 4, "新设备缺少冲突或处理历史")
	t.Log("双客户端断网并发、不同字段合并、同字段冲突、删除冲突及新设备逐字段和整条恢复已核对")
}

func desktopInterrupted(t *testing.T) {
	const name = "crash-replica"
	const login = "interrupted@example.test"
	if root := os.Getenv("TEST_CRASH_ROOT"); root != "" {
		// This child exits without Close or defers. The parent owns the vault
		// and verifies both the local transaction and the subsequent replay.
		site := os.Getenv("TEST_CRASH_SITE")
		need(t, strings.HasPrefix(site, "http://127.0.0.1:") && strings.HasPrefix(root, os.TempDir()+string(filepath.Separator)), "异常退出场景必须使用临时地址和目录")
		c := New(root, name, site, nil)
		need(t, c.Status().Username == "alice", "离线自动解锁失败")
		api := testRequest(c.Request)
		group := decodeTest[[]store.Group](t, api.get(t, "/api/groups"))[0].ID
		api.create(t, group, login)
		api.call(t, 200, "PUT", draftPath, testDraft(1, "crash@"))
		need(t, c.Status().Pending == 2, "退出前未落盘两项变更")
		os.Exit(73)
	}
	s := newTestSite(t)
	a := s.desktop(name, nil)
	a.signIn("alice")
	a.stopped()
	a.close()
	child := exec.Command(os.Args[0], "-test.run=^TestDesktopIntegration$/^Interrupted$")
	child.Env = append(os.Environ(), "TEST_CRASH_ROOT="+a.root, "TEST_CRASH_SITE="+a.link.URL)
	out, e := child.CombinedOutput()
	s.redaction(t, string(out))
	need(t, e != nil && child.ProcessState != nil && child.ProcessState.ExitCode() == 73, "异常退出子进程未抵达指定中断点 %v %s", e, out)
	a.open(nil)
	need(t, a.api.count(t, login) == 1 && a.Status().Pending == 2, "异常退出后记录或待传队列丢失")
	assertDraft(t, a.api, 1, "crash@")
	a.link.lose.Store(true)
	a.link.connect()
	eventually(t, "服务端已提交，客户端未收到回应", func() bool {
		return !a.link.lose.Load() && a.link.down.Load() && a.Status().State == "offline"
	})
	need(t, s.web.count(t, login) == 1 && a.Status().Pending == 2, "响应丢失之前服务端未提交或客户端误确认")
	a.close()
	a.open(nil)
	need(t, a.Status().Pending == 2, "响应丢失后的重启没有保留待传操作")
	a.link.connect()
	a.synced()
	assertDraft(t, s.web, 1, "crash@")
	rows := decodeTest[struct{ Items []store.Record }](t, s.web.get(t, "/api/records")).Items
	need(t, len(rows) == 1 && rows[0].Username == login && rows[0].Version == 1 && len(s.web.history(t, rows[0].ID)) == 1, "重试产生了重复业务效果")
	var lost string
	replays := 0
	for _, e := range a.link.entries() {
		if e.Lost {
			need(t, e.Applied && e.op != "", "未观察到服务端确认")
			lost = e.op
			continue
		}
		if lost != "" && e.op == lost && e.Status == 200 && !e.Applied {
			replays++
		}
	}
	need(t, lost != "" && replays == 1, "未观察到相同操作标识的幂等回执")
	t.Log("子进程未关闭数据库即退出，重启保留记录、草稿和队列。网站提交后断开 TCP，再次重启后同一操作重放仅产生一条历史")
}

func (d *testDesktop) pair() *keypouch.Device {
	t := d.s.t
	device, e := keypouch.OpenDevice(d.root, d.name, d.link.URL, true)
	check(t, e)
	raw := d.s.web.call(t, 201, "POST", "/api/ant/pairings", testRow{})
	pair := decodeTest[struct {
		ID string `json:"pair_id"`
	}](t, raw)
	need(t, pair.ID != "", "缺少配对标识")
	check(t, device.Offer(context.Background(), pair.ID, "test-device"))
	d.s.web.call(t, 200, "POST", "/api/ant/pairings/"+pair.ID+"/confirm", testRow{"fingerprint": device.Fingerprint()})
	return device
}
func verifyEncrypted(t *testing.T, file string) {
	t.Helper()
	data, e := os.ReadFile(file)
	check(t, e)
	need(t, len(data) > 4096 && !bytes.HasPrefix(data, []byte("SQLite format 3")) && !bytes.Contains(data, []byte(privateSample)), "数据库或快照中出现明文")
}
func desktopSecurity(t *testing.T) {
	s := newTestSite(t)
	alice := s.desktop("secured", nil)
	paired := s.desktop("paired-only", nil)
	paired.pair()
	paired.api.call(t, 401, "GET", "/api/groups", nil)
	alice.api.call(t, 401, "GET", "/api/groups", nil)
	s.web.call(t, 403, "POST", "/api/desktop/pull", testRow{})
	alice.signIn("alice")
	alice.api.call(t, 200, "PUT", draftPath, testDraft(1, "private@"))
	alice.synced()
	bobWeb := s.session("bob")
	bobWeb.call(t, 404, "GET", draftPath, nil)
	alice.api.call(t, 204, "POST", "/api/logout", testRow{})
	alice.signIn("bob")
	alice.api.call(t, 404, "GET", draftPath, nil)
	need(t, len(alice.history("record_draft", draftKey)) == 0, "跨账号读取草稿历史")
	alice.api.call(t, 204, "POST", "/api/logout", testRow{})
	alice.signIn("alice")
	assertDraft(t, alice.api, 1, "private@")
	local := "Lock-9-" + fixtureID()
	alice.control("password", testRow{"current": "", "next": local, "minutes": 1})
	alice.control("lock", testRow{})
	need(t, alice.Status().State == "locked" && alice.Status().PasswordSet, "本机密码锁定失败")
	alice.api.call(t, 401, "GET", draftPath, nil)
	_, err := alice.Control("unlock", `{"password":"wrong"}`)
	need(t, err != nil && alice.Status().State == "locked", "错误密码被接受")
	alice.close()
	alice.open(nil)
	need(t, alice.Status().State == "locked", "重启绕过本地密码")
	alice.control("unlock", testRow{"password": local})
	alice.synced()
	assertDraft(t, alice.api, 1, "private@")
	// Advance the last-use timestamp, keeping the real idle timer and vault.
	alice.mu.Lock()
	alice.lastUse = time.Now().Add(-65 * time.Second)
	alice.mu.Unlock()
	eventually(t, "自动锁定本机加密库", func() bool { return alice.Status().State == "locked" })
	alice.control("unlock", testRow{"password": local})
	alice.synced()
	alice.control("password", testRow{"current": local, "next": "", "minutes": 0})
	alice.control("pause", testRow{})
	need(t, alice.Status().State == "paused", "暂停同步失败")
	rec := alice.api.create(t, s.group, "pending@example.test")
	need(t, alice.Status().Pending == 1 && s.web.count(t, rec.Username) == 0, "暂停时写入了服务端")
	alice.control("resume", testRow{})
	alice.synced()
	need(t, s.web.count(t, rec.Username) == 1, "同步恢复后队列未补齐")
	// Invalidate the desktop session by changing the password in a live web
	// session. This must be distinguishable from revocation or disablement.
	next := "Changed9-" + fixtureID()
	s.web.call(t, 204, "POST", "/api/me/password", testRow{"old_password": s.password, "new_password": next})
	s.password = next
	denied := func(reason string) {
		t.Helper()
		eventually(t, "联网后的授权变更", func() bool { return alice.Status().State == "auth" })
		need(t, strings.Contains(alice.Status().Error, reason), "未区分会话失效、撤销或停用 %s", alice.Status().Error)
		alice.api.call(t, 401, "GET", draftPath, nil)
		alice.close()
		alice.open(nil)
		need(t, alice.Status().State == "auth", "重启绕开了撤销后的锁定")
	}
	denied("失效")
	device := alice.pair()
	alice.signIn("alice")
	alice.stopped()
	rec.Prefix = "待授权"
	alice.api.edit(t, rec)
	s.web.call(t, 204, "DELETE", "/api/ant/devices/"+device.DesktopID(), nil)
	need(t, alice.api.read(t, rec.ID).Prefix == "待授权", "离线时意外锁定数据")
	alice.link.connect()
	denied("撤销")
	need(t, s.web.read(t, rec.ID).Prefix == "", "设备撤销后仍上传了修改")
	alice.pair()
	alice.signIn("alice")
	need(t, s.web.read(t, rec.ID).Prefix == "待授权", "重新配对和登录后丢失待传内容")
	users := decodeTest[[]store.User](t, bobWeb.get(t, "/api/users"))
	var userID int64
	for _, user := range users {
		if user.Username == "alice" {
			userID = user.ID
		}
	}
	need(t, userID > 0, "测试用户不存在")
	userPath := "/api/users/" + fmt.Sprint(userID)
	bobWeb.call(t, 200, "PATCH", userPath, testRow{"disabled": true})
	denied("停用")
	bobWeb.call(t, 200, "PATCH", userPath, testRow{"disabled": false})
	s.web = s.session("alice")
	secret := decodeTest[struct{ Secret string }](t, s.web.call(t, 200, "POST", "/api/me/totp/setup", testRow{}))
	key, e := auth.DecodeSecret(secret.Secret)
	check(t, e)
	s.web.call(t, 204, "POST", "/api/me/totp/enable", testRow{"code": auth.Code(key, auth.Step(time.Now()))})
	reply := alice.api.call(t, 401, "POST", "/api/login", s.login("alice"))
	need(t, strings.Contains(reply, "totp_required"), "已有二次验证没有生效")
	login := s.login("alice")
	login["totp"] = auth.Code(key, auth.Step(time.Now())+1)
	reply = alice.api.call(t, 200, "POST", "/api/login", login)
	s.redaction(t, reply)
	need(t, !strings.Contains(reply, secret.Secret) && !strings.Contains(reply, "km_session"), "桌面响应泄漏在线凭证")
	alice.synced()
	assertDraft(t, alice.api, 1, "private@")
	alice.close()
	files, e := filepath.Glob(filepath.Join(alice.root, "ant-browser-keypouch", "*", "account-*", "keypouch.db"))
	check(t, e)
	need(t, len(files) == 2, "各账号没有独立加密库")
	for _, file := range files {
		verifyEncrypted(t, file)
	}
	verifyEncrypted(t, filepath.Join(s.root, "data", "keymemo.db"))
	t.Log("原有配对、账号及草稿隔离、密码锁、暂停、恢复、授权变更、二次验证及加密库检查通过")
}

func desktopRecovery(t *testing.T) {
	s := newTestSite(t)
	rec := s.web.create(t, s.group, "stable@example.test")
	a := s.desktop("recovery", nil)
	a.signIn("alice")
	// This snapshot already contains both sessions and the original database
	// identity. A login error must never stand in for rollback detection.
	check(t, s.command("backup", "now").Run())
	backup := func(root, mask string) string {
		files, e := filepath.Glob(filepath.Join(root, mask))
		check(t, e)
		need(t, len(files) == 1, "预期 1 个 %s 加密快照，实际 %d", mask, len(files))
		verifyEncrypted(t, files[0])
		return files[0]
	}
	old := backup(s.root, "data/backups/keymemo-*.db")
	lost := s.web.create(t, s.group, "branch-old@example.test")
	missing := s.web.create(t, s.group, "missing@example.test")
	rec.Prefix = "需补回"
	s.web.edit(t, rec)
	s.web.call(t, 200, "POST", "/api/outlook-mailboxes", testRow{"text": "recovery@example.test----" + privateSample})
	s.web.call(t, 200, "PUT", draftPath, testDraft(1, "restore@"))
	eventually(t, "下载备份后的变更", func() bool {
		return a.api("GET", draftPath, "").Status == 200 && a.api.stock(t).Available == 1 && a.api.count(t, missing.Username) == 1
	})
	a.synced()
	a.stopped()
	s.stop()
	check(t, s.command("restore", old).Run())
	backup(s.root, "data/keymemo.db.before-restore-*")
	s.start()
	reused := s.web.create(t, s.group, "branch-new@example.test")
	need(t, reused.ID == lost.ID, "模拟回退没有实际触发数字 ID 复用")
	n := len(a.link.entries())
	a.link.connect()
	eventually(t, "回退自动暂停", func() bool { return a.Status().State == "recovery" })
	preview := a.items("recovery", testRow{})
	need(t, preview.Token != "", "缺少恢复快照")
	var choices []string
	var collision, absent, change, mail, draft, history bool
	for _, item := range preview.Items {
		if strings.HasPrefix(item.ID, "history:") {
			history = true
			choices = append(choices, item.ID)
			continue
		}
		if !strings.HasPrefix(item.ID, "local:") {
			continue
		}
		choices = append(choices, item.ID)
		switch item.Kind {
		case "record":
			switch item.Local["username"] {
			case lost.Username:
				collision = item.Remote["username"] == reused.Username
			case missing.Username:
				absent = item.Remote == nil
			case rec.Username:
				change = item.Local["prefix"] == rec.Prefix && item.Remote["prefix"] == ""
			}
		case "outlook_mailbox":
			mail = true
		case "record_draft":
			draft = true
		}
	}
	need(t, collision && absent && change && mail && draft && history, "预览缺少双方版本、缺失记录、字段、邮箱、草稿或历史")
	a.api.call(t, 409, "POST", "/api/records", testRow{"group_id": s.group, "username": "blocked@example.test"})
	// Cancel by closing the preview without a recover action, then restart.
	// A stale confirmation must not authorize the new selection.
	a.close()
	a.open(nil)
	again := a.items("recovery", testRow{})
	need(t, a.Status().State == "recovery" && again.Token == preview.Token && len(again.Items) == len(preview.Items), "取消或重启丢失了双端快照")
	_, e := a.Control("recover", encodeTest(t, testRow{"token": fixtureID(), "ids": choices}))
	need(t, e != nil, "无效的恢复确认被接受")
	for _, entry := range a.link.entries()[n:] {
		need(t, entry.Path != "/api/desktop/push" && entry.Path != "/api/desktop/checkpoint", "确认前发生写入")
	}
	need(t, s.web.read(t, reused.ID).Username == reused.Username && s.web.count(t, missing.Username) == 0 && s.web.stock(t).Available == 0, "网站在确认前发生变化")
	a.control("recover", testRow{"token": preview.Token, "ids": choices})
	backup(s.root, "data/backups/desktop-recovery-*.db")
	backup(a.root, "ant-browser-keypouch/*/account-*/backups/desktop-recovery-*.db")
	conflict := a.conflict()
	need(t, conflict.Kind == "record" && conflict.Local["username"] == lost.Username && conflict.Remote["username"] == reused.Username, "编号复用被静默合并")
	eventually(t, "补回已选择且无冲突的内容", func() bool {
		return s.web.count(t, missing.Username) == 1 && s.web.read(t, rec.ID).Prefix == rec.Prefix && s.web.stock(t).Available == 1 && s.web("GET", draftPath, "").Status == 200
	})
	need(t, s.web.read(t, reused.ID).Username == reused.Username, "恢复覆盖了不同 UID 的网站对象")
	assertDraft(t, s.web, 1, "restore@")
	a.resolve(conflict, "remote")
	added := s.web.create(t, s.group, "after-recovery@example.test")
	a.waitRecord(added.ID, func(r store.Record) bool { return r.Username == added.Username })
	a.api.create(t, s.group, "after-recovery-client@example.test")
	a.synced()
	need(t, s.web.count(t, "after-recovery-client") == 1, "确认恢复后没有继续双向同步")
	fresh := s.desktop("afterRestore", nil)
	fresh.signIn("alice")
	need(t, fresh.api.read(t, reused.ID).Username == reused.Username && fresh.api.count(t, missing.Username) == 1, "新设备无法还原确认后的结果")
	recovered := false
	for _, item := range fresh.history("desktop_event", "") {
		if item.Action == "recovered" && fresh.snapshot(item.ID).After["username"] == lost.Username {
			recovered = true
		}
	}
	need(t, recovered, "新设备无法恢复旧分支的冲突历史")
	t.Log("真实 CLI 备份和恢复旧库，数字 ID 已复用。预览、取消和重启不写站点，确认后保留两端加密备份及冲突证据，处理后双向同步恢复")
}

// Exercise the same local business API as the editors. A role stays attached
// to its field when the label changes. Sensitive values must survive sync and
// archival, but must not appear in a list, a query hit or the operation log.
func desktopConfig(t *testing.T) {
	s := newTestSite(t)
	a := s.desktop("config-editor", nil)
	b := s.desktop("config-reviewer", nil)
	a.signIn("alice")
	b.signIn("alice")
	a.stopped()
	partners := func(api testRequest) []store.ProfitPartner {
		return decodeTest[store.BusinessSettings](t, api.get(t, "/api/business")).Partners
	}
	original := partners(s.web)
	need(t, len(original) == 2 && original[0].ID != original[1].ID, "缺少固定的两位分成合伙人")
	swapped := []store.ProfitPartner{original[1], original[0]}
	fieldDefs := func(api testRequest) []store.Field {
		return decodeTest[[]store.Field](t, api.get(t, "/api/fields?archived=1"))
	}
	byRole := map[string]int64{}
	for _, f := range fieldDefs(a.api) {
		byRole[f.Role] = f.ID
	}
	addField := func(name, kind string, options ...string) store.Field {
		return decodeTest[store.Field](t, a.api.call(t, 201, "POST", "/api/fields", testRow{"name": name, "type": kind, "options": options}))
	}
	if byRole["sale"] == 0 {
		sale := addField("出售金额", "number")
		need(t, sale.Role == "sale", "新增的出售金额字段未获对应业务用途")
		byRole["sale"] = sale.ID
	}
	for _, role := range []string{"cost", "buyer", "sale", "notes", "settled", "api_profit", "api_settled"} {
		need(t, byRole[role] > 0, "缺少业务用途 %s", role)
	}
	fieldPath := func(id int64) string { return "/api/fields/" + fmt.Sprint(id) }
	note := fmt.Sprint(byRole["notes"])
	a.api.call(t, 200, "PATCH", fieldPath(byRole["notes"]), testRow{"name": "工作说明"})
	a.api.call(t, 400, "PATCH", fieldPath(byRole["settled"]), testRow{"options": []string{"是"}})
	options := addField("审核进度", "select", "准备", "复核", "复核")
	secret := addField("私有标识", "secret")
	selectID, secretID := fmt.Sprint(options.ID), fmt.Sprint(secret.ID)
	a.api.call(t, 200, "PATCH", fieldPath(secret.ID), testRow{"hidden": true})
	a.api.call(t, 400, "PATCH", fieldPath(secret.ID), testRow{"type": "text"})
	a.api.call(t, 400, "PUT", "/api/business", testRow{"partner_ids": []int64{original[0].ID, original[0].ID}})
	a.api.call(t, 200, "PUT", "/api/business", testRow{"partner_ids": []int64{swapped[0].ID, swapped[1].ID}})
	grp := decodeTest[store.Group](t, a.api.call(t, 201, "POST", "/api/groups", testRow{"name": "离线项目"}))
	groupPath := "/api/groups/" + fmt.Sprint(grp.ID)
	a.api.call(t, 200, "PATCH", groupPath, testRow{"name": "本机分组", "sort": 20})
	const memo = "保留换行\n  业务标记  "
	rec := decodeTest[store.Record](t, a.api.call(t, 201, "POST", "/api/records", testRow{
		"group_id": grp.ID, "username": "configured@example.test", "password": privateSample,
		"fields": testRow{note: memo, selectID: "准备", secretID: privateSample}}))
	a.api.call(t, 409, "DELETE", groupPath, nil)
	// Two profits of 20.5 split individually as 10.3 and 10.2 each.
	// Rounding after accumulating the two profits would give 20.5 per partner.
	for i := 0; i < 2; i++ {
		a.api.call(t, 201, "POST", "/api/records", testRow{"group_id": grp.ID,
			"username": fmt.Sprintf("deal%d@example.test", i), "fields": testRow{
				fmt.Sprint(byRole["cost"]): 100, fmt.Sprint(byRole["sale"]): 120.25,
				fmt.Sprint(byRole["buyer"]): original[0].Username, fmt.Sprint(byRole["api_profit"]): 0.2,
				fmt.Sprint(byRole["settled"]): "是", fmt.Sprint(byRole["api_settled"]): "否"}})
	}
	inspect := func(api testRequest, want []store.ProfitPartner, stage string) {
		t.Helper()
		need(t, slices.Equal(partners(api), want), "合伙人选择或顺序不一致")
		fields := map[int64]store.Field{}
		for _, f := range fieldDefs(api) {
			fields[f.ID] = f
		}
		notes := fields[byRole["notes"]]
		sensitive := fields[secret.ID]
		need(t, notes.Name == "工作说明" && notes.Role == "notes" && notes.Type == "textarea", "改名丢失备注用途")
		need(t, sensitive.Type == "secret" && sensitive.Hidden && !sensitive.Archived, "敏感字段配置不一致")
		need(t, slices.Equal(fields[options.ID].Options, []string{"准备", "复核"}), "选择项顺序或去重错误")
		groups := decodeTest[[]store.Group](t, api.get(t, "/api/groups"))
		need(t, slices.ContainsFunc(groups, func(g store.Group) bool {
			return g.ID == grp.ID && g.Name == "本机分组" && g.Sort == 20 && g.Count == 1
		}), "分组配置或数量不一致")
		need(t, slices.ContainsFunc(groups, func(g store.Group) bool { return g.Name == "已出售" && g.Count == 2 }), "出售交易没有自动归组")
		detail := api.read(t, rec.ID)
		need(t, detail.GroupID == grp.ID && detail.CreatedBy == rec.CreatedBy && detail.Fields[note] == memo && detail.Fields[selectID] == stage && detail.Fields[secretID] == privateSample, "记录所属分组、创建人、备注或自定义值不一致")
		listed := api.get(t, "/api/records?group="+fmt.Sprint(grp.ID))
		rows := decodeTest[struct{ Items []store.Record }](t, listed).Items
		need(t, len(rows) == 1 && rows[0].HasPassword && rows[0].Password == nil && rows[0].Fields[secretID] == nil, "列表展示了敏感值")
		s.redaction(t, listed)
		need(t, api.count(t, privateSample) == 0 && api.count(t, "业务标记") == 1, "全文检索泄漏敏感值或缺少备注")
		profit := decodeTest[store.ProfitStats](t, api.get(t, "/api/records/profit?buyer="+fmt.Sprint(byRole["buyer"])))
		shares := profit.ByBuyerShares[original[0].Username]
		need(t, profit.Count == 2 && profit.AccountSum == 40.6 && profit.APISum == 0.4 && profit.Sum == 41 && shares.Buyer == 20.6 && shares.Other == 20.4, "逐笔分成或结算汇总错误")
	}
	inspect(a.api, swapped, "准备")
	s.redaction(t, a.control("queue", testRow{}))
	need(t, slices.Equal(partners(s.web), original) && s.web.count(t, rec.Username) == 0, "断网时发生网站配置变更")
	a.link.connect()
	a.synced()
	eventually(t, "另一设备收到自定义字段和交易", func() bool { return b.api.count(t, "deal") == 2 })
	inspect(s.web, swapped, "准备")
	inspect(b.api, swapped, "准备")
	// Mutate from a normal website session and restore the exact older
	// snapshots on the other desktop, including just one custom field.
	updated := s.web.read(t, rec.ID)
	updated.Fields[note] = "网站备注"
	updated.Fields[selectID] = "复核"
	s.web.edit(t, updated)
	s.web.call(t, 200, "PATCH", groupPath, testRow{"name": "临时组名"})
	s.web.call(t, 200, "PATCH", fieldPath(secret.ID), testRow{"archived": true})
	eventually(t, "网站备注与归档字段到达桌面", func() bool {
		r := b.api.read(t, rec.ID)
		return r.Fields[secretID] == nil && r.Fields[note] == "网站备注" && b.api.count(t, "临时组名") == 1
	})
	restorePrior := func(kind, entity, field string) {
		t.Helper()
		versions := b.history(kind, entity)
		need(t, len(versions) >= 2, "缺少 %s 旧版本", kind)
		snap := b.snapshot(versions[0].ID)
		need(t, snap.Before != nil && snap.After != nil, "缺少 %s 修改前后值", kind)
		b.control("restore", testRow{"id": snap.ID, "side": "before", "field": field})
	}
	b.stopped()
	restorePrior("grp", fmt.Sprint(grp.ID), "")
	restorePrior("field_def", secretID, "")
	restorePrior("meta", "business_config", "")
	restorePrior("record", fmt.Sprint(rec.ID), "fields."+note)
	inspect(b.api, original, "复核")
	b.link.connect()
	b.synced()
	a.waitRecord(rec.ID, func(r store.Record) bool { return r.Version == 3 && r.Fields[note] == memo })
	inspect(a.api, original, "复核")
	inspect(s.web, original, "复核")
	t.Log("离线分组、自定义字段、敏感值、改名后用途、结算与合伙人逐笔分成一致，网站修改后可跨设备恢复分组、字段定义、业务配置和单个备注")
	desktopDraftCleanup(t, s, a, b)
}

// An explicit purge applies only to the original tombstone. Keep independent
// restores and preserve another device's pending edit until it is resolved.
func desktopDraftCleanup(t *testing.T, s *testSite, a, b *testDesktop) {
	const pending = "未合并的备注\n  原句  "
	for revision := 1; revision <= 2; revision++ {
		draft := testDraft(revision, "original@")
		if revision == 1 {
			draft = testDraft(1, "earlier@")
		}
		draft["pending_import_notes"] = pending
		a.api.call(t, 200, "PUT", draftPath, draft)
	}
	a.synced()
	eventually(t, "跨设备收到草稿版本", func() bool { return len(b.history("record_draft", draftKey)) >= 2 })
	original := a.history("record_draft", draftKey)
	need(t, len(original) >= 2, "缺少正式删除前的草稿历史")
	purge := func(id, entity string) error {
		_, e := a.Control("purgeDraft", encodeTest(t, testRow{"id": id, "entity": entity}))
		return e
	}
	need(t, purge(original[0].ID, draftKey) != nil, "仍在编辑的草稿历史被清理")
	b.stopped()
	b.api.call(t, 200, "PUT", draftPath, testDraft(3, "pending@"))
	a.stopped()
	a.api.call(t, 204, "DELETE", draftPath+"?revision=2", nil)
	pendingDelete := a.history("record_draft", draftKey)[0]
	need(t, pendingDelete.Action == "delete" && purge(pendingDelete.ID, draftKey) != nil, "未确认删除的离线草稿被清理")
	a.link.connect()
	a.synced()
	var tomb string
	eventually(t, "网站确认删除并返回墓碑", func() bool {
		for _, item := range a.history("record_draft", draftKey) {
			if item.Action == "delete" && strings.HasPrefix(item.ID, "s:") {
				tomb = item.ID
				return true
			}
		}
		return false
	})
	a.control("restore", testRow{"id": tomb, "side": "before", "field": ""})
	a.synced()
	drafts := decodeTest[[]store.DraftSummary](t, s.web.get(t, "/api/drafts"))
	need(t, len(drafts) == 1 && drafts[0].ID != draftKey, "已删除草稿没有恢复成独立副本")
	restoredPath := "/api/drafts/" + drafts[0].ID
	verifyCopy := func(api testRequest) {
		draft := decodeTest[store.Draft](t, api.get(t, restoredPath))
		need(t, draft.Revision == 1 && draft.Form.Username == "original@" && draft.Form.Password == privateSample && draft.PendingImportNotes != nil && *draft.PendingImportNotes == pending, "草稿副本丢失原始输入或待合并备注")
	}
	verifyCopy(s.web)
	need(t, purge(tomb, drafts[0].ID) != nil, "清理时未检查目标草稿编号")
	// Wait for the previous automatic synchronization to leave the critical
	// section. No successful cleanup request is retried.
	eventually(t, "清理前等待本机空闲", func() bool {
		a.mu.Lock()
		defer a.mu.Unlock()
		return !a.busy && a.status.State == "online" && a.status.Pending == 0
	})
	check(t, purge(tomb, draftKey))
	hasEvent := func(d *testDesktop, action string) bool {
		return slices.ContainsFunc(d.history("desktop_event", ""), func(item testItem) bool { return item.Action == action })
	}
	eventually(t, "清理通知写入本机", func() bool { return hasEvent(a, "purge") })
	b.link.connect()
	conflict := b.conflict()
	eventually(t, "清理通知到达有待传草稿的设备", func() bool { return hasEvent(b, "purge") })
	need(t, conflict.Kind == "record_draft" && strings.Contains(encodeTest(t, conflict.Local), "pending@") && conflict.Remote["deleted"] == 1.0, "清理覆盖了待传草稿或冲突证据")
	assertDraft(t, b.api, 3, "pending@")
	b.resolve(conflict, "remote")
	eventually(t, "清理后的冲突处理记录跨端到达", func() bool { return hasEvent(a, "resolution") })
	fresh := s.desktop("after-purge", nil)
	fresh.signIn("alice")
	for _, d := range []*testDesktop{a, b, fresh} {
		d.api.call(t, 404, "GET", draftPath, nil)
		verifyCopy(d.api)
		history := d.history("record_draft", draftKey)
		need(t, len(history) >= 3 && hasEvent(d, "purge") && hasEvent(d, "resolution"), "清理遗漏历史编号或处理记录")
		for _, version := range append(history, d.history("desktop_event", "")...) {
			snap := d.snapshot(version.ID)
			raw := encodeTest(t, snap)
			need(t, !strings.Contains(raw, "earlier@") && !strings.Contains(raw, "original@") && !strings.Contains(raw, "pending@") && !strings.Contains(raw, privateSample), "清理后旧版本或迟到的冲突记录保留了已清理内容")
			if version.Kind == "record_draft" {
				need(t, snap.After["deleted"] == 1.0 && snap.After["form"] == "{}", "草稿清理未留下空内容的删除标记")
			}
		}
		_, err := d.Control("restore", encodeTest(t, testRow{"id": original[0].ID, "side": "after", "field": ""}))
		need(t, err != nil, "已清理的版本被重新恢复")
	}
	s.web.call(t, 409, "PUT", draftPath, testDraft(4, "late@"))
	calls := 0
	for _, request := range a.link.entries() {
		if request.Path == "/api/desktop/purge" {
			need(t, request.Status == 200 && request.Edits == 1, "网站没有确认单份草稿清理")
			calls++
		}
	}
	need(t, calls == 1, "无效请求触发网站清理或有效请求未执行")
	t.Log("已删除草稿可独立恢复。手动清理保护未上传内容和未解决冲突，处理后旧版本及迟到事件在三台设备上均已脱敏")
}
