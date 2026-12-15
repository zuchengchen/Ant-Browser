//go:build desktopintegration

package keydesk

import (
	"context"
	"slices"
	"testing"
	"time"

	"ant-chrome/backend/internal/keydesk/store"
	"ant-chrome/backend/internal/keypouch"
)

func TestDesktopLoginWriteback(t *testing.T) {
	s := newTestSite(t)
	rec := decodeTest[store.Record](t, s.web.call(t, 201, "POST", "/api/records", testRow{
		"group_id": s.group, "username": "writeback@example.test", "password": privateSample, "fields": testRow{},
	}))
	d := s.desktop("login-writeback", nil)
	d.signIn("alice")
	p, err := d.Profile(rec.ID)
	check(t, err)
	const profile = "synthetic-profile"
	check(t, d.Bind(rec.ID, p.UID, profile))
	d.synced()
	previous := keypouch.LocalGPTCredential{
		Site: d.link.URL, RecordID: rec.ID, Email: rec.Username, Password: privateSample,
	}
	password := "Changed9-" + fixtureID()
	const totp = "JBSWY3DPEHPK3PXP"
	verify := func(api testRequest, version int64, wantPassword, wantTOTP string) {
		t.Helper()
		got := api.read(t, rec.ID)
		need(t, got.Version == version, "记录版本为 %d，预期 %d", got.Version, version)
		need(t, got.Password != nil && *got.Password == wantPassword, "密码与预期不一致")
		need(t, got.TOTPSecret != nil && *got.TOTPSecret == wantTOTP, "2FA 与预期不一致")
	}

	d.control("pause", testRow{})
	queued, err := d.SaveBoundLogin(context.Background(), profile, previous, password, "")
	check(t, err)
	need(t, queued != nil, "已绑定的记录未走桌面同步")
	verify(d.api, rec.Version+1, password, "")
	verify(s.web, rec.Version, privateSample, "")
	need(t, d.Status().Pending == 1, "暂停时修改密码没有产生一条待传操作")
	need(t, len(d.api.history(t, rec.ID)) == 2, "本机缺少修改密码的历史")

	d.close()
	d.open(nil)
	need(t, d.Status().State == "paused" && d.Status().Pending == 1, "重启后暂停状态或队列丢失")
	verify(d.api, rec.Version+1, password, "")
	d.control("resume", testRow{})
	d.synced()
	verify(s.web, rec.Version+1, password, "")

	previous.Password = password
	repeated, err := d.SaveBoundLogin(context.Background(), profile, previous, password, "")
	check(t, err)
	need(t, repeated != nil, "重复提交时丢失了桌面绑定")
	verify(d.api, rec.Version+1, password, "")
	need(t, d.Status().Pending == 0, "重复提交相同密码产生了待传操作")

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	receipt, err := d.SaveBoundLogin(ctx, profile, previous, "", totp)
	check(t, err)
	need(t, receipt != nil && receipt.Confirmed(ctx), "在线写入 2FA 未得到同步确认")
	d.synced()
	for _, api := range []testRequest{d.api, s.web} {
		verify(api, rec.Version+2, password, totp)
		need(t, len(api.history(t, rec.ID)) == 3, "创建、修改密码和添加 2FA 的历史条数不符")
	}
	writes := 0
	for _, request := range d.link.entries() {
		need(t, request.Path != "/api/ant/device/records/login-secrets", "登录结果绕过桌面队列写入网站")
		if request.Path == "/api/desktop/push" && request.Applied && slices.Contains(request.Kinds, "record") {
			writes++
		}
	}
	need(t, writes == 2, "网站实际应用了 %d 次记录修改，预期 2 次", writes)
}
