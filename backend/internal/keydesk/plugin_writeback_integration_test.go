//go:build desktopintegration

package keydesk

import (
	"context"
	"testing"

	"ant-chrome/backend/internal/keydesk/store"
	"ant-chrome/backend/internal/keypouch"
)

// Exercise the real desktop journal, HTTP protocol, and a newly built KeyPouch
// after losing both the network and the in-memory plugin grant.
func desktopPluginWriteback(t *testing.T) {
	s := newTestSite(t)
	ctx := context.Background()
	const profile, to = "plugin-fixture", "new@example.test"
	record := decodeTest[store.Record](t, s.web.call(t, 201, "POST", "/api/records", testRow{
		"group_id": s.group, "username": "old@example.test", "password": privateSample, "fields": testRow{},
	}))
	sibling := s.web.create(t, s.group, to)
	d := s.desktop("plugin-offline", nil)
	d.signIn("alice")
	p, err := d.Profile(record.ID)
	check(t, err)
	check(t, d.Bind(p.ID, p.UID, profile))
	d.synced()
	d.stopped()
	receipt, err := d.SaveBoundRebind(ctx, p.Site, p.ID, profile, p.Email, to)
	check(t, err)
	need(t, receipt != nil, "本机换绑没有回执")
	updated, err := d.Profile(record.ID)
	check(t, err)
	need(t, updated.Email == to && updated.UID == p.UID && updated.Password == privateSample, "换绑后本机记录或绑定不符")
	delivered := keypouch.LocalGPTCredential{Site: p.Site, RecordID: p.ID, Email: to, Password: privateSample}
	report := func(status string) {
		t.Helper()
		grant, e := d.GPTLoginGrant(ctx, profile, delivered)
		check(t, e)
		need(t, grant != nil, "未获得本机验证授权")
		attempt, e := grant.Begin(ctx, delivered)
		check(t, e)
		_, e = grant.Finish(ctx, delivered, attempt, to, status)
		check(t, e)
		_, e = grant.Finish(ctx, delivered, attempt, to, status)
		need(t, e != nil, "同一登录结果被重复接受")
	}
	report("success")
	verify := func(api testRequest) {
		t.Helper()
		r := api.read(t, record.ID)
		need(t, r.Username == to && r.LoginStatus == "success" && r.Version == record.Version+2 && !r.LoggedIn && !r.Refunded, "换绑和登录结果不一致，版本 %d", r.Version)
		need(t, r.Password != nil && *r.Password == privateSample && !r.SchedulableKnown, "密码或调度被改写")
	}
	verify(d.api)
	need(t, d.Status().Pending == 2 && s.web.read(t, record.ID).Username == p.Email, "离线写入未独立排队")
	d.close()
	d.open(nil)
	eventually(t, "离线重启后读取本机账号库", func() bool { return d.Status().State == "offline" })
	verify(d.api)
	need(t, d.Status().Pending == 2, "离线重启后队列丢失")
	d.link.connect()
	d.synced()
	verify(d.api)
	verify(s.web)
	need(t, s.web.read(t, sibling.ID).Version == sibling.Version, "同邮箱的另一条记录被改写")
	d.stopped()
	report("rejected")
	current := s.web.read(t, record.ID)
	password := "new-" + fixtureID()
	current.Password = &password
	s.web.edit(t, current)
	d.link.connect()
	conflict := d.conflict()
	need(t, conflict.ID != "" && s.web.read(t, record.ID).LoginStatus == "unverified", "旧凭据结果覆盖了新记录")
	d.resolve(conflict, "remote")
	d.synced()
	d.waitRecord(record.ID, func(r store.Record) bool {
		return r.LoginStatus == "unverified" && r.Password != nil && *r.Password == password
	})
	var applied, denied int
	for _, entry := range d.link.entries() {
		if entry.Path == "/api/desktop/push" {
			if entry.Applied && len(entry.Kinds) == 1 && entry.Kinds[0] == "record" {
				applied++
			}
			if entry.Status == 409 {
				denied++
			}
		}
	}
	need(t, applied == 2 && denied == 1, "实际记录写入 %d 次，冲突 %d 次", applied, denied)
	t.Log("已核对本机换绑、登录状态、掉线重启、同邮箱记录隔离、联网回读和旧凭据冲突")

	d.stopped()
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	t.Setenv("APPDATA", t.TempDir())
	oldCache := delivered
	oldCache.Password = "legacy-" + fixtureID()
	oldCache.LoginSecretsPending = true
	check(t, keypouch.SaveLocalGPTCredential(d.installation, profile, oldCache))
	review := d.items("conflicts", testRow{}).Items
	need(t, len(review) == 1 && review[0].Local["password"] == oldCache.Password && review[0].Remote["password"] == password,
		"旧凭据和较新正式版本未同时提供核对")
	d.control("resolve", testRow{"id": review[0].ID, "choices": testRow{"password": "local"}})
	beforeCount := len(s.web.history(t, record.ID))
	need(t, d.Status().Pending == 1 && *s.web.read(t, record.ID).Password == password,
		"核对结果未先提交本机或直接写入网站")
	d.close()
	d.open(nil)
	d.waitRecord(record.ID, func(r store.Record) bool {
		return r.Password != nil && *r.Password == oldCache.Password
	})
	var reviewed bool
	for _, entry := range d.history("record", review[0].Entity) {
		if entry.Action == "legacy_login" {
			item := decodeTest[snapshot](t, d.control("snapshot", testRow{"id": entry.ID}))
			reviewed = item.Before["password"] == password && item.Cached["password"] == oldCache.Password && item.After["password"] == oldCache.Password
		}
	}
	need(t, reviewed, "重启后未保留旧凭据的加密处理历史")
	d.link.connect()
	d.synced()
	needsPassword := s.web.read(t, record.ID).Password
	need(t, needsPassword != nil && *needsPassword == oldCache.Password && len(s.web.history(t, record.ID)) == beforeCount+1,
		"选定凭据未同步或历史出现重复")
	t.Log("已核对旧凭据选择、离线重启、加密处理历史和联网后单次记录修改")
}
