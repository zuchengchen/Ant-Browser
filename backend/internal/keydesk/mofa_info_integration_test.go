//go:build desktopintegration

package keydesk

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strconv"
	"sync/atomic"
	"testing"

	"ant-chrome/backend/internal/keydesk/store"
)

func desktopMofaRecordInfo(t *testing.T) {
	var lookups atomic.Int32
	mofa := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lookups.Add(1)
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer mofa.Close()
	s := newTestSiteWithMofaOrigin(t, mofa.URL)
	const email = "mofa-record@example.test"
	rec := decodeTest[store.Record](t, s.web.call(t, 201, "POST", "/api/records", testRow{
		"group_id": s.group, "username": email, "password": privateSample, "fields": testRow{},
	}))
	fields := decodeTest[[]store.Field](t, s.web.get(t, "/api/fields"))
	var quota string
	for _, field := range fields {
		if field.Role == "quota" && !field.Archived {
			quota = strconv.FormatInt(field.ID, 10)
		}
	}
	need(t, quota != "", "MOFA 联调缺少额度字段")
	// The observation endpoint must work even when Key cannot read MOFA itself.
	refresh := recordPath(rec.ID) + "/refresh-info"
	reply := s.web.call(t, http.StatusServiceUnavailable, "POST", refresh, testRow{"version": rec.Version})
	need(t, decodeTest[struct{ Error string }](t, reply).Error == "source_disabled", "Key 的 MOFA 读源仍然可用")
	a := s.desktop("mofa-reader", nil)
	a.signIn("alice")
	ctx := context.Background()
	observe := func(version int64, flag any, value float64) {
		t.Helper()
		targets, err := a.MofaRecordInfoTargets(ctx, store.RecordInfoScope{}, rec.ID, version)
		check(t, err)
		need(t, len(targets) == 1 && targets[0].Email == email, "未能从本机库绑定 MOFA 读数目标")
		result, err := a.SaveMofaRecordInfo(ctx, targets[0], mofa.URL, testRow{"schedulable": flag, "quota": value})
		check(t, err)
		need(t, len(result.Updated) == 2 && a.Status().Pending == 0, "MOFA 读数未通过独立队列在本机保存")
	}
	matches := func(r store.Record, version int64, enabled bool, amount float64) bool {
		return r.Version == version && r.SchedulableKnown == enabled && r.Schedulable == enabled && r.Fields[quota] == amount &&
			r.Username == email && r.Password != nil && *r.Password == privateSample
	}
	observe(rec.Version, true, 63.25)
	eventually(t, "网站收到首次 MOFA 读数", func() bool {
		return matches(s.web.read(t, rec.ID), rec.Version+1, true, 63.25)
	})
	a.waitRecord(rec.ID, func(r store.Record) bool { return matches(r, rec.Version+1, true, 63.25) })
	a.stopped()
	observe(rec.Version+1, nil, 89.5)
	need(t, a.Status().Scheduling == 1 && s.web.read(t, rec.ID).Schedulable, "离线读数未排队或已提前写入 Key")
	a.close()
	a.open(nil)
	eventually(t, "离线重启后保留 MOFA 读数和队列", func() bool {
		status := a.Status()
		return status.State == "offline" && status.Scheduling == 1 && status.Pending == 0
	})
	need(t, matches(a.api.read(t, rec.ID), rec.Version+1, false, 89.5), "离线重启丢失未知调度或新额度")
	need(t, matches(s.web.read(t, rec.ID), rec.Version+1, true, 63.25), "离线重启修改了 Key 的账号记录")
	a.link.connect()
	eventually(t, "已有网页会话收到离线保存的读数", func() bool {
		return matches(s.web.read(t, rec.ID), rec.Version+2, false, 89.5)
	})
	a.waitRecord(rec.ID, func(r store.Record) bool { return matches(r, rec.Version+2, false, 89.5) })
	need(t, a.Status().Scheduling == 0 && a.Status().SchedulingNeedsReview == 0, "Key 已收录读数但未清理已确认本机队列")
	b := s.desktop("mofa-observer", nil)
	b.signIn("bob")
	b.waitRecord(rec.ID, func(r store.Record) bool { return matches(r, rec.Version+2, false, 89.5) })
	observations := 0
	for _, request := range a.link.entries() {
		switch request.Path {
		case "/api/desktop/mofa-observation":
			if request.Status == http.StatusOK {
				observations++
			}
		case refresh, recordPath(rec.ID) + "/refresh-scheduling":
			t.Fatal("Ant 要求 Key 重新查询 MOFA")
		}
	}
	history := s.web.history(t, rec.ID)
	need(t, observations == 2 && lookups.Load() == 0 && len(history) == 3 && history[0].Action == "sub2api_sync", "读数上传、查询或历史次数不正确")
}
