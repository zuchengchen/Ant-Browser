// Package keydesk owns the single encrypted, offline-first replica used by
// Ant's KeyPouch view. Only public session metadata crosses the Wails bridge.
package keydesk

import (
	"ant-chrome/backend/internal/keydesk/api"
	"ant-chrome/backend/internal/keydesk/store"
	"ant-chrome/backend/internal/keypouch"
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"regexp"
	"strings"
	"sync"
	"time"
)

type Status struct {
	State                 string `json:"state"`
	Pending               int    `json:"pending"`
	Conflicts             int    `json:"conflicts"`
	Scheduling            int    `json:"scheduling"`
	SchedulingNeedsReview int    `json:"schedulingNeedsReview"`
	Downloads             int    `json:"downloads"`
	Initializing          bool   `json:"initializing"`
	Imported              int64  `json:"imported"`
	Last                  string `json:"last"`
	Error                 string `json:"error"`
	Username              string `json:"username"`
	Site                  string `json:"site"`
	PasswordSet           bool   `json:"passwordSet"`
	Minutes               int    `json:"minutes"`
}
type Reply struct {
	Status int    `json:"status"`
	Body   string `json:"body"`
}

var saveError = Reply{500, `{"error":"local","message":"本地保存失败，请保留输入并检查磁盘空间"}`}
var signedOut = Reply{401, `{"error":"unauthorized","message":"请重新登录或解锁本机数据"}`}
var offline = Reply{503, `{"error":"offline","message":"此操作需要联网，请检查网站连接"}`}
var errOffline = errors.New("网站暂时无法连接，修改将保存在本机")
var errSession = errors.New("登录已失效，请联网重新验证")
var errStopped = errors.New("同步已暂停")

type session struct {
	User   store.User `json:"user"`
	CSRF   string     `json:"csrf"`
	Cookie string     `json:"cookie"`
	Device string     `json:"device"`
	UID    string     `json:"uid"`
}

func (s session) public() Reply {
	return Reply{200, encode(map[string]any{"user": s.User, "csrf": "", "ant_enabled": true})}
}

type Client struct {
	mu                      sync.Mutex
	dir, installation, site string
	emit                    func(string, any)
	ctx                     context.Context
	cancel                  context.CancelFunc
	stopStream              context.CancelFunc
	stopPull                context.CancelFunc
	openBatches             map[string]openBatch
	wake                    chan struct{}
	loginSync               chan struct{}
	http                    *http.Client
	v                       *vault
	auth                    session
	status                  Status
	lastUse                 time.Time
	warning                 bool
	busy                    bool
	dialOffline             bool
	epoch                   uint64
}

func New(dir, installation, site string, emit func(string, any)) *Client {
	ctx, cancel := context.WithCancel(context.Background())
	if emit == nil {
		emit = func(string, any) {}
	}
	site, err := keypouch.NormalizeOrigin(site)
	c := &Client{dir: dir, installation: installation, site: site, emit: emit, ctx: ctx, cancel: cancel, wake: make(chan struct{}, 1), http: &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}, status: Status{Site: site, State: "signed_out"}}
	if err != nil {
		c.status.Error = "请先设置 KeyPouch 站点"
	} else if err = c.open("", false); err != nil && !errors.Is(err, os.ErrNotExist) {
		c.openError(err)
	}
	go c.loop()
	return c
}
func (c *Client) openError(err error) {
	switch {
	case errors.Is(err, keypouch.ErrDesktopPassword):
		c.status.State = "locked"
		c.status.PasswordSet = true
	case errors.Is(err, keypouch.ErrDesktopBlocked):
		c.status.State = "auth"
		c.status.Error = errSession.Error()
	default:
		c.status.State = "signed_out"
		c.status.Error = "无法打开本地加密库，原数据已保留"
	}
}
func (c *Client) open(password string, online bool) error {
	id := int64(0)
	if online {
		id = c.auth.User.ID
	}
	k, err := keypouch.OpenDesktopKeys(c.dir, c.installation, c.site, id, password)
	if err != nil {
		return err
	}
	v, err := openVault(k, c.auth.Device, c.change)
	if err != nil {
		k.Clear()
		return err
	}
	defer func() {
		if c.v != v {
			v.close()
		}
	}()
	var saved session
	if a := v.get("session"); a != "" {
		if err = json.Unmarshal([]byte(a), &saved); err != nil {
			return err
		}
	}
	if !online {
		c.auth = saved
	}
	if c.auth.User.ID != k.UserID || len(c.auth.UID) != 32 || saved.UID != "" && saved.UID != c.auth.UID || saved.Device != "" && saved.Device != c.auth.Device {
		_ = k.Block()
		return keypouch.ErrDesktopBlocked
	}
	d, err := keypouch.OpenDevice(c.dir, c.installation, c.site, false)
	if err != nil || d.DesktopID() != c.auth.Device {
		_ = k.Block()
		return keypouch.ErrDesktopBlocked
	}
	if online {
		if err = v.set("session", encode(c.auth)); err != nil {
			return err
		}
	}
	// A durable cursor may point into the middle of the first download.
	// Existing replicas already have a last successful synchronization time.
	last := v.get("last")
	initializing := last == "" || v.cursor.Database == ""
	var imported int64
	if initializing && v.cursor.Database != "" {
		// Sequence numbers can skip changes private to another account.
		if err = v.db.QueryRow("SELECT count(*) FROM desk_archive").Scan(&imported); err != nil {
			return err
		}
	}
	v.user, v.device = c.auth.User, c.auth.Device
	v.api = api.New(v.st, v.user, c.change)
	c.v = v
	c.epoch++
	c.lastUse = time.Now()
	c.warning = false
	c.status = Status{
		State: "offline", Username: v.user.Username, Site: c.site,
		PasswordSet: k.PasswordSet, Minutes: int(number(v.get("minutes"))),
		Last: last, Initializing: initializing, Imported: imported,
	}
	if initializing {
		c.status.State = "syncing"
	}
	if v.get("paused") == "1" {
		c.status.State = "paused"
	} else {
		c.startStream()
		c.signal()
	}
	if v.get("recovery") != "" {
		c.status.State = "recovery"
	}
	c.counts()
	return nil
}
func (c *Client) drop(state, msg string, block bool) {
	c.epoch++
	for _, batch := range c.openBatches {
		batch.cancel()
	}
	c.openBatches = nil
	if c.stopPull != nil {
		c.stopPull()
	}
	if c.stopStream != nil {
		c.stopStream()
		c.stopStream = nil
	}
	if c.v != nil {
		if block {
			if err := c.v.keys.Block(); err != nil {
				msg = "无法保存锁定状态，请检查本地磁盘"
			}
		}
		c.v.close()
		c.v = nil
	}
	c.auth = session{}
	c.status = Status{State: state, Site: c.site, Error: msg, PasswordSet: c.status.PasswordSet, Minutes: c.status.Minutes}
}
func (c *Client) Close() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.cancel()
	c.drop("signed_out", "", false)
}
func (c *Client) Status() Status { c.mu.Lock(); defer c.mu.Unlock(); return c.status }
func (c *Client) counts() {
	if c.v != nil {
		_ = c.v.db.QueryRow("SELECT count(DISTINCT op),(SELECT count(*) FROM desk_conflict) FROM desk_pending").Scan(&c.status.Pending, &c.status.Conflicts)
		_ = c.v.db.QueryRow(`SELECT count(*),count(CASE WHEN state<>'pending' THEN 1 END)
			FROM (SELECT state FROM desk_mofa_scheduling UNION ALL SELECT state FROM desk_mofa_info)`).
			Scan(&c.status.Scheduling, &c.status.SchedulingNeedsReview)
	}
}
func (c *Client) report() { c.counts(); c.emit("key:status", c.status) }
func (c *Client) change(kind, action string, id int64) {
	if c.status.Initializing {
		// Do not refresh profiles or publish partial lists between pages.
		return
	}
	c.emit("key:change", map[string]any{"kind": kind, "action": action, "id": id})
}
func (c *Client) signal() {
	select {
	case c.wake <- struct{}{}:
	default:
	}
}
func (c *Client) startStream() {
	if c.stopStream != nil {
		c.stopStream()
	}
	ctx, cancel := context.WithCancel(c.ctx)
	c.stopStream = cancel
	cookie := c.auth.Cookie
	go func() {
		for ctx.Err() == nil {
			r, err := http.NewRequestWithContext(ctx, "GET", c.site+"/api/events", nil)
			if err != nil {
				return
			}
			r.AddCookie(&http.Cookie{Name: "km_session", Value: cookie})
			resp, err := c.http.Do(r)
			if err == nil {
				if resp.StatusCode == 200 {
					s := bufio.NewScanner(resp.Body)
					for s.Scan() {
						if strings.HasPrefix(s.Text(), "data:") {
							c.signal()
						}
					}
				}
				resp.Body.Close()
			}
			select {
			case <-ctx.Done():
				return
			case <-time.After(2 * time.Second):
			}
		}
	}()
}

// Release the lock for normal network I/O. A reply belonging to a previous
// vault (logout, lock, switch, pause) can never be applied to the current one.
func (c *Client) request(ctx context.Context, method, route, body string, a session, unlock bool) (Reply, http.Header, error) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	r, err := http.NewRequestWithContext(ctx, method, c.site+route, strings.NewReader(body))
	if err != nil {
		return offline, nil, errOffline
	}
	r.Header.Set("Content-Type", "application/json")
	if route == "/api/desktop/pull" && unlock {
		if c.status.Initializing {
			// Old servers ignore this hint and keep their default page size.
			r.Header.Set("X-Key-Page-Size", "500")
		}
		c.stopPull = cancel
		defer func() { c.stopPull = nil }()
	}
	if route == "/api/login" {
		r.Header.Set("X-Key-Desktop", a.Device)
	} else {
		r.Header.Set("X-CSRF-Token", a.CSRF)
		r.AddCookie(&http.Cookie{Name: "km_session", Value: a.Cookie})
	}
	epoch := c.epoch
	if unlock {
		c.mu.Unlock()
	}
	resp, err := c.http.Do(r)
	var data []byte
	if err == nil {
		data, err = io.ReadAll(io.LimitReader(resp.Body, (32<<20)+1))
		resp.Body.Close()
	}
	if unlock {
		c.mu.Lock()
	}
	if c.ctx.Err() != nil || epoch != c.epoch {
		return offline, nil, errStopped
	}
	if err != nil || len(data) > 32<<20 {
		return offline, nil, desktopConnectionError(err)
	}
	return Reply{resp.StatusCode, string(data)}, resp.Header, nil
}
func (c *Client) deny(h http.Header) {
	msg := errSession.Error()
	switch h.Get("X-Key-Denial") {
	case "disabled":
		msg = "账号已停用，本机数据已锁定"
	case "revoked":
		msg = "设备授权已撤销，本机数据已锁定"
	}
	c.drop("auth", msg, true)
}
func (c *Client) login(body string) Reply {
	d, err := keypouch.OpenDevice(c.dir, c.installation, c.site, true)
	if err != nil {
		return saveError
	}
	s := session{Device: d.DesktopID()}
	r, h, err := c.request(c.ctx, "POST", "/api/login", body, s, true)
	if err != nil || r.Status != 200 {
		return r
	}
	if json.Unmarshal([]byte(r.Body), &s) != nil || s.User.ID <= 0 || s.CSRF == "" {
		return offline
	}
	for _, cookie := range (&http.Response{Header: h}).Cookies() {
		if cookie.Name == "km_session" {
			s.Cookie = cookie.Value
		}
	}
	s.UID = h.Get("X-Key-User")
	if s.Cookie == "" || len(s.UID) != 32 {
		return Reply{409, `{"error":"incompatible","message":"请先升级 KeyPouch 服务端并开启 Ant 支持"}`}
	}
	c.drop("signed_out", "", false)
	c.auth = s
	defer c.report()
	if s.User.MustChangePassword {
		return s.public()
	}
	if err = c.open("", true); err != nil {
		c.openError(err)
		if !errors.Is(err, keypouch.ErrDesktopPassword) {
			c.auth = session{}
			return saveError
		}
		return s.public()
	}
	// open signalled the background loop. Never hold the login RPC open
	// for an entire download. Business data stays gated until the last page.
	return s.public()
}

var onlinePath = regexp.MustCompile(`^/api/(me/(password|totp/(setup|enable|disable))|users/[0-9]+(/password)?|ant/(devices|pairings)(/[a-zA-Z0-9_-]+(/(confirm|open-records))?)?|records/([0-9]+/)?(ant-instance-opens|api-test|gpt-plugin-grants|schedulable)|export|status)$`)

func (c *Client) Request(method, route, body string) Reply {
	c.mu.Lock()
	defer c.mu.Unlock()
	u, err := url.ParseRequestURI(route)
	if err != nil || u.IsAbs() || u.Host != "" || !strings.HasPrefix(u.Path, "/api/") || path.Clean(u.Path) != u.Path || u.RawPath != "" || len(body) > 32<<20 || !strings.Contains(" GET POST PATCH PUT DELETE ", " "+method+" ") {
		return Reply{400, "{}"}
	}
	if c.ctx.Err() != nil {
		return signedOut
	}
	if method == "POST" && route == "/api/login" {
		if c.site == "" {
			return Reply{400, `{"error":"site","message":"请先在设置中填写有效的 KeyPouch 站点地址"}`}
		}
		return c.login(body)
	}
	if method == "GET" && route == "/api/version" {
		return Reply{200, `{"version":""}`}
	}
	if c.v == nil && !c.auth.User.MustChangePassword {
		return signedOut
	}
	if method != "GET" {
		c.lastUse = time.Now()
		c.warning = false
	}
	if route == "/api/session" && method == "GET" {
		return c.auth.public()
	}
	if route == "/api/logout" && method == "POST" {
		a := c.auth
		c.drop("signed_out", "", true)
		c.report()
		_, _, _ = c.request(c.ctx, method, route, body, a, true)
		return Reply{204, ""}
	}
	if c.auth.User.MustChangePassword && route != "/api/me/password" {
		return signedOut
	}
	if c.status.Initializing {
		return Reply{503, `{"error":"initializing","message":"首次同步尚未完成，请在同步中心查看进度"}`}
	}
	if c.status.State == "recovery" && method != "GET" {
		return Reply{409, `{"error":"recovery","message":"请先到同步中心核对网站恢复范围"}`}
	}
	if onlinePath.MatchString(u.Path) {
		// Older webviews may still request a website login or a new plugin
		// authorization. Only viewing and revoking legacy grants is supported.
		if strings.HasSuffix(u.Path, "/gpt-plugin-grants") && method != "GET" && method != "DELETE" {
			return Reply{405, `{"error":"local_only","message":"登录 GPT 仅使用 Ant 本机账号，无需网站授权"}`}
		}
		if method == "POST" && strings.HasSuffix(u.Path, "/ant-instance-opens") {
			var request struct {
				LoginGPT bool `json:"login_gpt"`
			}
			if json.Unmarshal([]byte(body), &request) != nil || request.LoginGPT {
				return Reply{400, `{"error":"local_only","message":"请从 Ant 本机账号列表打开实例并登录 GPT"}`}
			}
		}
		if c.status.State == "paused" {
			return offline
		}
		r, h, e := c.request(c.ctx, method, route, body, c.auth, true)
		if e != nil {
			return offline
		}
		if r.Status == 401 {
			c.deny(h)
			c.report()
			return signedOut
		}
		if r.Status < 300 && method != "GET" {
			if c.auth.User.MustChangePassword {
				c.auth.User.MustChangePassword = false
				if e = c.open("", true); e != nil {
					c.openError(e)
				}
				c.report()
			}
			c.signal()
		}
		return r
	}
	if c.v == nil || c.v.cursor.Database == "" {
		return offline
	}
	r := c.v.local(method, route, body)
	if r.queued {
		c.report()
		c.signal()
	}
	return r.Reply
}
