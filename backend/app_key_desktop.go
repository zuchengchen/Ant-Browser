package backend

import (
	"context"
	"encoding/json"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"ant-chrome/backend/internal/keydesk"
	"github.com/wailsapp/wails/v2/pkg/runtime"
)

type keyDesktopState struct {
	mu         sync.Mutex
	client     *keydesk.Client
	site       string
	refreshing atomic.Bool
	dirty      atomic.Bool
}

func (a *App) closeKeyDesktop() {
	a.desktop.mu.Lock()
	defer a.desktop.mu.Unlock()
	if a.desktop.client != nil {
		a.desktop.client.Close()
		a.desktop.client = nil
	}
}
func (a *App) keyDesktop() *keydesk.Client {
	a.desktop.mu.Lock()
	defer a.desktop.mu.Unlock()
	site := a.keyPouchSite()
	if a.desktop.client == nil || a.desktop.site != site {
		if a.desktop.client != nil {
			a.desktop.client.Close()
		}
		dir, _ := os.UserConfigDir()
		a.desktop.site = site
		a.desktop.client = keydesk.New(dir, a.appRoot, site, a.desktopEvent)
	}
	return a.desktop.client
}
func (a *App) desktopEvent(event string, value any) {
	if a.ctx != nil && a.ctx.Err() == nil {
		runtime.EventsEmit(a.ctx, event, value)
	}
	if event != "key:change" {
		return
	}
	change, ok := value.(map[string]any)
	if !ok || change["kind"] != "record" && change["kind"] != "group" {
		return
	}
	a.desktop.dirty.Store(true)
	a.scheduleKeyRefresh()
}
func (a *App) scheduleKeyRefresh() {
	if !a.desktop.refreshing.CompareAndSwap(false, true) {
		return
	}
	// Coalesce a bulk import. Never call back into the replica while its
	// transaction or the existing paired-device action lock is held.
	if err := a.startBackgroundTask(func(ctx context.Context) {
		defer func() {
			a.desktop.refreshing.Store(false)
			if a.desktop.dirty.Load() && ctx.Err() == nil {
				a.scheduleKeyRefresh()
			}
		}()
		select {
		case <-ctx.Done():
			return
		case <-time.After(250 * time.Millisecond):
		}
		a.desktop.dirty.Store(false)
		links, err := a.desktopLinks()
		if err != nil {
			return
		}
		for id := range links {
			if ctx.Err() != nil {
				return
			}
			_ = a.refreshDesktopProfile(id)
		}
	}); err != nil {
		a.desktop.refreshing.Store(false)
	}
}
func (a *App) KeyDesktopStatus() keydesk.Status { return a.keyDesktop().Status() }
func (a *App) KeyDesktopRequest(method, path, body string) keydesk.Reply {
	if method == "GET" && path == "/api/version" {
		b, _ := json.Marshal(map[string]string{"version": a.version})
		return keydesk.Reply{Status: 200, Body: string(b)}
	}
	if reply, handled := a.keyDesktopMofaRequest(method, path, body); handled {
		return reply
	}
	return a.keyDesktop().Request(method, path, body)
}
func (a *App) KeyDesktopControl(action, payload string) (string, error) {
	return a.keyDesktop().Control(action, payload)
}
func (a *App) desktopProfile(id int64) (desktopProfileRecord, error) {
	p, err := a.keyDesktop().Profile(id)
	return desktopProfileRecord(p), err
}
func (a *App) desktopBind(id int64, uid, profile string) error {
	return a.keyDesktop().Bind(id, uid, profile)
}
func (a *App) desktopLinks() (map[int64]string, error) { return a.keyDesktop().Links() }
