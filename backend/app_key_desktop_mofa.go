package backend

import (
	"ant-chrome/backend/internal/keydesk"
	"ant-chrome/backend/internal/keydesk/store"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

type desktopMofaStore interface {
	MofaRecordInfoSession() (keydesk.MofaInfoSession, error)
	MofaRecordInfoTargets(context.Context, store.RecordInfoScope, int64, int64) ([]keydesk.MofaInfoTarget, error)
	SaveMofaRecordInfo(context.Context, keydesk.MofaInfoTarget, string, map[string]any) (store.RecordInfoResult, error)
}

type desktopMofaAppStore struct {
	*keydesk.Client
	app *App
}

var errDesktopMofaSiteChanged = errors.New("MOFA 后台地址已改变，请重新更新信息")

func (s desktopMofaAppStore) SaveMofaRecordInfo(ctx context.Context, target keydesk.MofaInfoTarget, site string, readings map[string]any) (store.RecordInfoResult, error) {
	// Keep the same origin through the local commit. Reading a whole group can
	// finish before the user changes settings while those observations are saved.
	s.app.mofaSiteMu.Lock()
	defer s.app.mofaSiteMu.Unlock()
	path, err := s.app.mofaSettingsPath()
	if err != nil {
		return store.RecordInfoResult{}, err
	}
	current, err := readMofaSite(path)
	if err != nil {
		return store.RecordInfoResult{}, err
	}
	if current != site {
		return store.RecordInfoResult{}, errDesktopMofaSiteChanged
	}
	return s.Client.SaveMofaRecordInfo(ctx, target, site, readings)
}

type desktopMofaLookup func(context.Context, []string) (string, map[string]map[string]any, error)
type desktopMofaTask func() (context.Context, func(), error)

type desktopMofaState struct {
	mu      sync.Mutex
	session keydesk.MofaInfoSession
	jobs    map[store.RecordInfoScope]*desktopMofaBatch
}

type desktopMofaBatch struct {
	progress desktopMofaProgress
	cancel   context.CancelFunc
}

type desktopMofaProgress struct {
	StartedAt string `json:"started_at,omitempty"`
	Running   bool   `json:"running"`
	Total     int    `json:"total"`
	Updated   int    `json:"updated"`
	Unchanged int    `json:"unchanged"`
	Skipped   int    `json:"skipped"`
	Failed    int    `json:"failed"`
}

type desktopMofaRoute struct {
	id    int64
	scope store.RecordInfoScope
}

const desktopMofaRefreshTimeout = 2 * time.Minute

func (a *App) keyDesktopMofaRequest(method, path, body string) (keydesk.Reply, bool) {
	route, matched, err := parseDesktopMofaRoute(path)
	if !matched {
		return keydesk.Reply{}, false
	}
	if err != nil {
		return desktopMofaError(err), true
	}
	if method != http.MethodPost && (route.id != 0 || method != http.MethodGet) {
		return desktopMofaFailure(http.StatusMethodNotAllowed, "method", "此操作不支持该请求方式"), true
	}
	client := desktopMofaAppStore{Client: a.keyDesktop(), app: a}
	if route.id != 0 {
		return refreshDesktopMofaRecord(route, body, client, a.beginBackgroundTask, a.lookupMofaRecordInfo), true
	}
	return a.desktopMofa.batch(method, route.scope, client, a.beginBackgroundTask, a.lookupMofaRecordInfo), true
}

func parseDesktopMofaRoute(path string) (desktopMofaRoute, bool, error) {
	var route desktopMofaRoute
	u, err := url.ParseRequestURI(path)
	if err != nil || u.IsAbs() || u.Host != "" || u.RawPath != "" {
		return route, false, nil
	}
	if u.Path != "/api/records/refresh-info" {
		part, ok := strings.CutPrefix(u.Path, "/api/records/")
		id, found := strings.CutSuffix(part, "/refresh-info")
		if !ok || !found || strings.Contains(id, "/") {
			return route, false, nil
		}
		route.id, err = strconv.ParseInt(id, 10, 64)
		if err != nil || route.id <= 0 || strconv.FormatInt(route.id, 10) != id {
			return route, true, store.ErrInvalid
		}
	}
	query, err := url.ParseQuery(u.RawQuery)
	if err == nil {
		switch {
		case route.id != 0 && len(query) == 0:
			return route, true, nil
		case len(query) == 1 && len(query["deleted"]) == 1 && query.Get("deleted") == "1":
			route.scope.Deleted = true
			return route, true, nil
		case route.id == 0 && len(query) == 1 && len(query["group"]) == 1:
			route.scope.GroupID, err = strconv.ParseInt(query.Get("group"), 10, 64)
			if err == nil && route.scope.GroupID > 0 {
				return route, true, nil
			}
		}
	}
	return route, true, store.ErrInvalid
}

func refreshDesktopMofaRecord(route desktopMofaRoute, body string, client desktopMofaStore, begin desktopMofaTask, lookup desktopMofaLookup) keydesk.Reply {
	var input struct {
		Version int64 `json:"version"`
	}
	if len(body) > 1<<20 || json.Unmarshal([]byte(body), &input) != nil || input.Version < 1 {
		return desktopMofaFailure(http.StatusBadRequest, "invalid", "缺少有效的记录版本")
	}
	parent, done, err := begin()
	if err != nil {
		return desktopMofaError(err)
	}
	defer done()
	ctx, cancel := context.WithTimeout(parent, desktopMofaRefreshTimeout)
	defer cancel()
	targets, err := client.MofaRecordInfoTargets(ctx, route.scope, route.id, input.Version)
	if err != nil {
		return desktopMofaError(err)
	}
	if len(targets) != 1 || targets[0].Email == "" {
		return desktopMofaError(store.ErrInvalid)
	}
	target := targets[0]
	site, values, err := lookup(ctx, []string{target.Email})
	if err != nil {
		return desktopMofaSourceFailure(err)
	}
	if err := ctx.Err(); err != nil {
		return desktopMofaError(err)
	}
	reading, found := values[target.Email]
	if !found || reading == nil {
		return desktopMofaFailure(http.StatusConflict, "ambiguous_account", "MOFA 有多个 GPT OAuth 账号使用此邮箱，请先核对")
	}
	result, err := client.SaveMofaRecordInfo(ctx, target, site, reading)
	if err != nil {
		return desktopMofaError(err)
	}
	return desktopMofaReply(http.StatusOK, result)
}

func (s *desktopMofaState) batch(method string, scope store.RecordInfoScope, client desktopMofaStore, begin desktopMofaTask, lookup desktopMofaLookup) keydesk.Reply {
	s.mu.Lock()
	defer s.mu.Unlock()
	session, err := client.MofaRecordInfoSession()
	if err != nil {
		return desktopMofaError(err)
	}
	if s.jobs == nil || s.session != session {
		for _, job := range s.jobs {
			if job.cancel != nil {
				job.cancel()
			}
		}
		s.jobs = make(map[store.RecordInfoScope]*desktopMofaBatch)
		s.session = session
	}
	job := s.jobs[scope]
	if method == http.MethodGet {
		if job == nil {
			return desktopMofaReply(http.StatusOK, desktopMofaProgress{})
		}
		return desktopMofaReply(http.StatusOK, job.progress)
	}
	if job != nil && job.progress.Running {
		return desktopMofaReply(http.StatusAccepted, job.progress)
	}
	parent, done, err := begin()
	if err != nil {
		return desktopMofaError(err)
	}
	ctx, cancel := context.WithCancel(parent)
	targets, err := client.MofaRecordInfoTargets(ctx, scope, 0, 0)
	if err == nil {
		var current keydesk.MofaInfoSession
		current, err = client.MofaRecordInfoSession()
		if err == nil && session != current {
			err = keydesk.ErrMofaRecordUnavailable
		}
	}
	if err != nil {
		cancel()
		done()
		return desktopMofaError(err)
	}
	job = &desktopMofaBatch{progress: desktopMofaProgress{
		StartedAt: time.Now().UTC().Format(time.RFC3339Nano), Running: len(targets) > 0, Total: len(targets),
	}}
	s.jobs[scope] = job
	if job.progress.Running {
		job.cancel = cancel
		go func() {
			defer done()
			defer cancel()
			s.runBatch(ctx, job, client, targets, lookup)
		}()
	} else {
		cancel()
		done()
	}
	return desktopMofaReply(http.StatusAccepted, job.progress)
}

func (s *desktopMofaState) runBatch(ctx context.Context, job *desktopMofaBatch, client desktopMofaStore, targets []keydesk.MofaInfoTarget, lookup desktopMofaLookup) {
	emails := make([]string, 0, len(targets))
	seen := make(map[string]bool, len(targets))
	for _, target := range targets {
		if target.Email != "" && !seen[target.Email] {
			seen[target.Email] = true
			emails = append(emails, target.Email)
		}
	}
	var site string
	var readings map[string]map[string]any
	var lookupErr error
	if len(emails) > 0 {
		site, readings, lookupErr = lookup(ctx, emails)
	}
	for _, target := range targets {
		reading := readings[target.Email]
		switch {
		case target.Email == "":
			s.updateBatch(job, store.RecordInfoResult{}, store.ErrInvalid)
		case lookupErr != nil:
			s.updateBatch(job, store.RecordInfoResult{}, lookupErr)
		case ctx.Err() != nil:
			s.updateBatch(job, store.RecordInfoResult{}, ctx.Err())
		case reading == nil:
			s.updateBatch(job, store.RecordInfoResult{}, store.ErrInvalid)
		default:
			result, err := client.SaveMofaRecordInfo(ctx, target, site, reading)
			s.updateBatch(job, result, err)
		}
	}
	s.mu.Lock()
	job.progress.Running = false
	job.cancel = nil
	s.mu.Unlock()
}

func (s *desktopMofaState) updateBatch(job *desktopMofaBatch, result store.RecordInfoResult, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	switch {
	case err == nil && len(result.Updated) > 0:
		job.progress.Updated++
	case err == nil && result.HasReadings():
		job.progress.Unchanged++
	case err == nil, errors.Is(err, store.ErrInvalid), errors.Is(err, store.ErrNotFound), errors.Is(err, store.ErrConflict), errors.Is(err, errDesktopMofaSiteChanged):
		job.progress.Skipped++
	default:
		job.progress.Failed++
	}
}

func desktopMofaError(err error) keydesk.Reply {
	switch {
	case errors.Is(err, errDesktopMofaSiteChanged):
		return desktopMofaFailure(http.StatusConflict, "source_changed", errDesktopMofaSiteChanged.Error())
	case errors.Is(err, store.ErrConflict):
		return desktopMofaFailure(http.StatusConflict, "conflict", "记录已有修改，请重新更新信息")
	case errors.Is(err, store.ErrNotFound):
		return desktopMofaFailure(http.StatusNotFound, "not_found", "记录或分组不存在")
	case errors.Is(err, store.ErrInvalid):
		return desktopMofaFailure(http.StatusBadRequest, "invalid", "请选择有效分组，或核对记录中的 GPT 账号邮箱")
	case errors.Is(err, keydesk.ErrMofaRecordUnavailable):
		return desktopMofaFailure(http.StatusServiceUnavailable, "local_unavailable", "本机账号库尚未就绪，请解锁或检查同步中心")
	case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
		return desktopMofaFailure(http.StatusServiceUnavailable, "interrupted", "本次更新已中断，请重试")
	default:
		return desktopMofaFailure(http.StatusInternalServerError, "local", "无法读取或保存本机账号，请稍后重试")
	}
}

func desktopMofaSourceFailure(err error) keydesk.Reply {
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return desktopMofaError(err)
	}
	return desktopMofaFailure(http.StatusServiceUnavailable, "source_unavailable", err.Error())
}

func desktopMofaFailure(status int, code, message string) keydesk.Reply {
	return desktopMofaReply(status, map[string]string{"error": code, "message": message})
}

func desktopMofaReply(status int, value any) keydesk.Reply {
	body, err := json.Marshal(value)
	if err != nil {
		return keydesk.Reply{Status: http.StatusInternalServerError, Body: `{"error":"local"}`}
	}
	return keydesk.Reply{Status: status, Body: string(body)}
}
