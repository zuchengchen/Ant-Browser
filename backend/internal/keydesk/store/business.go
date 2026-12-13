// Shared KeyPouch business core. Refresh with scripts/sync-keypouch-core.py.
package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
)

const businessKey = "business_config"

// PaymentCardNumberRole identifies the sensitive card field independently of its label.
const PaymentCardNumberRole = "payment_card_number"

// OutlookPasswordRole identifies the separate Outlook mailbox credential.
const OutlookPasswordRole = "outlook_password"

// RawInfoRole holds complete source lines, which can include mailbox tokens.
const RawInfoRole = "raw_info"

type businessConfig struct {
	Version     int              `json:"version"`
	UsersLocked bool             `json:"users_locked"`
	PartnerIDs  []int64          `json:"partner_ids"`
	FieldRoles  map[string]int64 `json:"field_roles"`
}

// FieldRole describes a stable purpose, independent of the editable field name.
type FieldRole struct {
	Key   string   `json:"key"`
	Label string   `json:"label"`
	Types []string `json:"types"`
}

var fieldRoles = append([]FieldRole{
	{"key_refreshed_amount", "已刷金额", []string{FieldNumber}},
	{"purchase_region", "购买区", []string{FieldText}},
	{"key_refreshed", "key是否已刷", []string{FieldSelect}},
	{"cost", "收购金额", []string{FieldNumber}},
	{"sale", "出售金额", []string{FieldNumber}},
	{"buyer", "收购人", []string{FieldText}},
	{"purchase_date", "收购时间", []string{FieldDate}},
	{"expiry_date", "到期时间", []string{FieldDate}},
	{"sale_date", "出售日期", []string{FieldDate}},
	{"settled", "账号盈利已结算", []string{FieldSelect}},
	{"api_profit", "API 盈利", []string{FieldNumber}},
	{"api_settled", "API 盈利已结算", []string{FieldSelect}},
	{"subscription", "订阅", []string{FieldSelect}},
	{PaymentCardNumberRole, "支付卡号", []string{FieldSecret}},
	{"email_code_url", "邮箱接码", []string{FieldText}},
	{OutlookPasswordRole, "Outlook密码", []string{FieldSecret}},
	{RawInfoRole, "原始信息", []string{FieldSecret}},
	{"notes", "备注", []string{FieldTextarea}},
	{"official_key", "官key", []string{FieldNumber}},
	{"official_api_key", "API", []string{FieldSecret}},
	{"quota", "额度", []string{FieldNumber}},
	{"purchase_channel", "收购渠道", []string{FieldText, FieldSelect}},
	{"purchase_seller", "卖家", []string{FieldText, FieldTextarea, FieldSelect, FieldNumber, FieldSecret}},
	{"sale_channel", "出售渠道", []string{FieldText, FieldSelect}},
	{"sale_buyer", "买家", []string{FieldText, FieldTextarea, FieldSelect, FieldNumber, FieldSecret}},
	{"intelligence", "智商情况", []string{FieldSelect}},
	{"reset_cards", "重置卡", []string{FieldNumber}},
	{"points", "积分", []string{FieldNumber}},
}, billingFieldRoles...)

type ProfitPartner struct {
	ID       int64  `json:"id"`
	Username string `json:"username"`
	Disabled bool   `json:"disabled"`
}

type BusinessSettings struct {
	Partners []ProfitPartner `json:"partners"`
	Roles    []FieldRole     `json:"roles"`
}

func (s *Store) UserCreationAllowed(ctx context.Context) (bool, error) {
	c, err := readBusiness(ctx, s.db)
	return !c.UsersLocked, err
}

func readBusiness(ctx context.Context, q queryer) (businessConfig, error) {
	c := businessConfig{PartnerIDs: []int64{}, FieldRoles: map[string]int64{}}
	var value string
	if err := q.QueryRowContext(ctx, `SELECT value FROM meta WHERE key = ?`, businessKey).Scan(&value); errors.Is(err, sql.ErrNoRows) {
		return c, nil
	} else if err != nil {
		return c, err
	}
	err := json.Unmarshal([]byte(value), &c)
	if c.PartnerIDs == nil {
		c.PartnerIDs = []int64{}
	}
	if c.FieldRoles == nil {
		c.FieldRoles = map[string]int64{}
	}
	return c, err
}

func saveBusiness(ctx context.Context, q queryer, c businessConfig) error {
	b, err := json.Marshal(c)
	if err != nil {
		return err
	}
	_, err = q.ExecContext(ctx, `INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, businessKey, string(b))
	return err
}

func isSettlementRole(role string) bool { return role == "settled" || role == "api_settled" }

func matchingRole(name, typ string, options []string) string {
	if name == "盈利已结算" {
		name = "账号盈利已结算"
	}
	for _, r := range fieldRoles {
		// Generic labels such as 日期 can belong to unrelated fields. Billing roles are bound explicitly.
		if IsBillingRole(r.Key) {
			continue
		}
		if r.Label == name && contains(r.Types, typ) && (!isSettlementRole(r.Key) || contains(options, "是") && contains(options, "否")) {
			return r.Key
		}
	}
	return ""
}

// initBusiness binds the old names once, preserving all existing record values.
func (s *Store) initBusiness(ctx context.Context) error {
	var schema int
	if err := s.db.QueryRowContext(ctx, "PRAGMA user_version").Scan(&schema); err != nil {
		return err
	}
	if schema < 4 {
		return nil
	}
	s.wmu.Lock()
	defer s.wmu.Unlock()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	c, err := readBusiness(ctx, tx)
	if err != nil || c.Version > 0 {
		return err
	}
	rows, err := tx.QueryContext(ctx, `SELECT id, name, type, options FROM field_def WHERE archived = 0 ORDER BY sort, id`)
	if err != nil {
		return err
	}
	for rows.Next() {
		var id int64
		var name, typ, rawOptions string
		if err := rows.Scan(&id, &name, &typ, &rawOptions); err != nil {
			rows.Close()
			return err
		}
		var options []string
		if err := json.Unmarshal([]byte(rawOptions), &options); err != nil {
			rows.Close()
			return err
		}
		if role := matchingRole(name, typ, options); role != "" && c.FieldRoles[role] == 0 {
			c.FieldRoles[role] = id
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	users, err := tx.QueryContext(ctx, `SELECT id FROM users WHERE disabled = 0 ORDER BY id LIMIT 3`)
	if err != nil {
		return err
	}
	var ids []int64
	for users.Next() {
		var id int64
		if err := users.Scan(&id); err != nil {
			users.Close()
			return err
		}
		ids = append(ids, id)
	}
	users.Close()
	if err := users.Err(); err != nil {
		return err
	}
	if len(ids) == 2 {
		c.PartnerIDs = ids
	}
	var userCount int
	if err := tx.QueryRowContext(ctx, `SELECT count(*) FROM users`).Scan(&userCount); err != nil {
		return err
	}
	c.UsersLocked = userCount > 0
	c.Version = 1
	if err := saveBusiness(ctx, tx, c); err != nil {
		return err
	}
	return tx.Commit()
}

// seedPartners initializes a fresh installation once its first two accounts exist.
func seedPartners(ctx context.Context, q queryer) error {
	c, err := readBusiness(ctx, q)
	if err != nil || c.Version == 0 || len(c.PartnerIDs) != 0 {
		return err
	}
	var count int
	var first, second int64
	if err := q.QueryRowContext(ctx, `SELECT count(*), coalesce(min(id), 0), coalesce(max(id), 0) FROM users`).Scan(&count, &first, &second); err != nil {
		return err
	}
	if count != 2 {
		return nil
	}
	c.PartnerIDs = []int64{first, second}
	c.UsersLocked = true
	return saveBusiness(ctx, q, c)
}

func (s *Store) GetBusinessSettings(ctx context.Context) (BusinessSettings, error) {
	out := BusinessSettings{Partners: []ProfitPartner{}, Roles: fieldRoles}
	c, err := readBusiness(ctx, s.db)
	if err != nil {
		return out, err
	}
	for _, id := range c.PartnerIDs {
		var p ProfitPartner
		if err := s.db.QueryRowContext(ctx, `SELECT id, username, disabled FROM users WHERE id = ?`, id).Scan(&p.ID, &p.Username, &p.Disabled); err != nil {
			return out, err
		}
		out.Partners = append(out.Partners, p)
	}
	return out, nil
}

func (s *Store) SetProfitPartners(ctx context.Context, actorID int64, ids []int64) (BusinessSettings, error) {
	if len(ids) != 2 || ids[0] <= 0 || ids[1] <= 0 || ids[0] == ids[1] {
		return BusinessSettings{}, invalid("请选择两位不同的合伙人")
	}
	s.wmu.Lock()
	defer s.wmu.Unlock()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return BusinessSettings{}, err
	}
	defer tx.Rollback()
	for _, id := range ids {
		var n int
		if err := tx.QueryRowContext(ctx, `SELECT count(*) FROM users WHERE id = ?`, id).Scan(&n); err != nil {
			return BusinessSettings{}, err
		}
		if n != 1 {
			return BusinessSettings{}, invalid("合伙人账号不存在")
		}
	}
	c, err := readBusiness(ctx, tx)
	if err != nil {
		return BusinessSettings{}, err
	}
	old := c.PartnerIDs
	c.PartnerIDs = append([]int64{}, ids...)
	if err := saveBusiness(ctx, tx, c); err != nil {
		return BusinessSettings{}, err
	}
	if len(old) != 2 || old[0] != ids[0] || old[1] != ids[1] {
		if err := addHistory(ctx, tx, nil, actorID, "settings", []Change{{Field: "profit_partners", Label: "分成合伙人", Old: old, New: ids}}); err != nil {
			return BusinessSettings{}, err
		}
	}
	if err := tx.Commit(); err != nil {
		return BusinessSettings{}, err
	}
	return s.GetBusinessSettings(ctx)
}

func bindFieldRole(ctx context.Context, q queryer, id int64, key string) error {
	c, err := readBusiness(ctx, q)
	if err != nil {
		return err
	}
	if key != "" {
		var role *FieldRole
		for i := range fieldRoles {
			if fieldRoles[i].Key == key {
				role = &fieldRoles[i]
				break
			}
		}
		if role == nil {
			return invalid("字段用途无效")
		}
		if other := c.FieldRoles[key]; other != 0 && other != id {
			return invalid("该用途已绑定到其他字段，请先解除原字段的绑定")
		}
		var typ, rawOptions string
		var archived bool
		if err := q.QueryRowContext(ctx, `SELECT type, options, archived FROM field_def WHERE id = ?`, id).Scan(&typ, &rawOptions, &archived); err != nil {
			return err
		}
		if archived || !contains(role.Types, typ) {
			return invalid("字段类型或归档状态不适合此用途")
		}
		var options []string
		if err := json.Unmarshal([]byte(rawOptions), &options); err != nil {
			return err
		}
		if isSettlementRole(key) && (!contains(options, "是") || !contains(options, "否")) {
			return invalid("盈利结算用途必须保留「是」「否」选项")
		}
	}
	for role, fieldID := range c.FieldRoles {
		if fieldID == id {
			delete(c.FieldRoles, role)
		}
	}
	if key != "" {
		c.FieldRoles[key] = id
	}
	return saveBusiness(ctx, q, c)
}
