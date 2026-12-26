package backend

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// Match the default used by KeyPouch for MOFA billing dates.
var mofaRecordInfoZone = time.FixedZone("Asia/Shanghai", 8*60*60)

type mofaRecordInfoAccount struct {
	mofaStockAccount
	Credentials *struct {
		Email      string          `json:"email"`
		Plan       json.RawMessage `json:"plan_type"`
		Expiry     json.RawMessage `json:"subscription_expires_at"`
		Delinquent json.RawMessage `json:"subscription_is_delinquent"`
	} `json:"credentials"`
	Extra       mofaRecordInfoFields `json:"extra"`
	ModelPolicy mofaRecordInfoFields `json:"openai_oauth_model_policy"`
}

type mofaRecordInfoPage struct {
	Items    []mofaRecordInfoAccount `json:"items"`
	Total    *int64                  `json:"total"`
	Page     int                     `json:"page"`
	PageSize int                     `json:"page_size"`
	Pages    int                     `json:"pages"`
}

func (a *App) lookupMofaRecordInfo(ctx context.Context, emails []string) (string, map[string]map[string]any, error) {
	settings, err := a.readMofaImportSettings()
	if err != nil {
		return "", nil, err
	}
	if settings.Site == "" || settings.Username == "" || settings.Password == "" {
		return "", nil, errors.New("请先在「系统设置 → 基础设置」保存 MOFA 地址、管理员用户名和密码")
	}
	client := mofaClient{site: settings.Site, http: mofaHTTPClient}
	if err := client.login(ctx, settings); err != nil {
		return "", nil, err
	}
	values, err := client.readRecordInfo(ctx, emails, time.Now(), mofaRecordInfoZone)
	if err != nil {
		return "", nil, err
	}
	current, err := a.readMofaImportSettings()
	if err != nil {
		return "", nil, err
	}
	if current != settings {
		return "", nil, errors.New("MOFA 设置在查询期间已更改，请重新更新信息")
	}
	return settings.Site, values, nil
}

func (c *mofaClient) readRecordInfo(ctx context.Context, emails []string, now time.Time, zone *time.Location) (map[string]map[string]any, error) {
	counts := make(map[string]int, len(emails))
	values := make(map[string]map[string]any, len(emails))
	for _, email := range emails {
		if email = mofaStockEmail(email); email != "" {
			counts[email] = 0
		}
	}
	if len(counts) == 0 {
		return values, nil
	}
	ctx, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	const pageSize = 100
	query := url.Values{
		"platform": {"openai"}, "type": {"oauth"}, "lite": {"true"},
		"sort_by": {"id"}, "sort_order": {"asc"}, "page_size": {strconv.Itoa(pageSize)},
	}
	var lastID, total int64
	// MOFA's search filters account names. Complete the scan to rule out other
	// OAuth accounts with the same provider email, regardless of group or status.
	for page := 1; ; page++ {
		query.Set("page", strconv.Itoa(page))
		batch, err := mofaStockGet[mofaRecordInfoPage](ctx, c, "/admin/accounts", query)
		if err != nil {
			return nil, err
		}
		if batch.Total == nil || *batch.Total < 0 || batch.Items == nil || batch.Page != page || batch.PageSize != pageSize {
			return nil, errMofaStockList
		}
		if page == 1 {
			total = *batch.Total
		}
		if *batch.Total != total || int64(batch.Pages) != 1+(total-1)/pageSize ||
			int64(len(batch.Items)) != min(pageSize, total-int64(page-1)*pageSize) {
			return nil, errMofaStockList
		}
		for _, account := range batch.Items {
			if account.ID <= lastID || account.Platform == "" || account.Type == "" {
				return nil, errMofaStockList
			}
			lastID = account.ID
			if account.Platform != "openai" || account.Type != "oauth" {
				continue
			}
			if account.Credentials == nil {
				return nil, errMofaStockList
			}
			email := mofaStockEmail(account.Credentials.Email)
			count, requested := counts[email]
			if !requested {
				continue
			}
			counts[email] = count + 1
			if count == 0 {
				values[email] = account.values(now, zone)
			} else {
				delete(values, email)
			}
		}
		if page == batch.Pages {
			break
		}
	}
	for email, count := range counts {
		if count == 0 {
			values[email] = map[string]any{"schedulable": nil}
		}
	}
	return values, nil
}

type mofaRecordInfoFields map[string]json.RawMessage

func mofaInfoText(raw json.RawMessage) string {
	if len(raw) == 0 || string(raw) == "null" {
		return ""
	}
	if raw[0] == '"' {
		var value string
		_ = json.Unmarshal(raw, &value)
		return value
	}
	return string(raw)
}

func mofaInfoObject(raw json.RawMessage) mofaRecordInfoFields {
	var fields mofaRecordInfoFields
	if json.Unmarshal(raw, &fields) != nil {
		return nil
	}
	return fields
}

func (account mofaRecordInfoAccount) values(now time.Time, zone *time.Location) map[string]any {
	values := make(map[string]any)
	if _, valid := mofaStockExpiry(account.TempUnschedulableUntil); account.Status != "" && (valid || account.Status != "active") {
		if account.schedulingBlocked(now) {
			values["schedulable"] = nil
		} else if account.Schedulable != nil {
			values["schedulable"] = *account.Schedulable
		}
	}
	plan := mofaInfoPlan(mofaInfoText(account.Credentials.Plan))
	if plan != "" {
		values["subscription"] = plan
	}
	if date := mofaInfoExpiry(mofaInfoText(account.Credentials.Expiry), mofaInfoText(account.Credentials.Delinquent), zone); date != "" && plan != "Free" {
		values["expiry_date"] = date
	}
	extra := account.Extra
	if quota, ok := mofaInfoQuota(extra, now); ok {
		values["quota"] = quota
	}
	ownerChanged := mofaInfoText(extra["codex_reset_credit_owner_changed_at_us"])
	if points, ok := mofaInfoPoints(mofaInfoObject(extra["codex_credits_snapshot"]), ownerChanged); ok {
		values["points"] = points
	}
	if cards, ok := mofaInfoCards(mofaInfoObject(extra["codex_reset_credit_snapshot"]), ownerChanged, now); ok {
		values["reset_cards"] = cards
	}
	// MOFA keeps raw Astra probe history private and exposes its latest
	// definitive observation through the account's OAuth model policy.
	if at, err := time.Parse(time.RFC3339Nano, mofaInfoText(account.ModelPolicy["sampled_at"])); err == nil && !at.IsZero() && !at.After(now) {
		switch mofaInfoText(account.ModelPolicy["verdict"]) {
		case "healthy":
			values["intelligence"] = "不降智"
		case "degraded":
			values["intelligence"] = "降智"
		}
	}
	return values
}

func mofaInfoPlan(plan string) string {
	key := strings.ToLower(strings.Join(strings.Fields(plan), ""))
	switch strings.NewReplacer("-", "", "_", "").Replace(key) {
	case "free":
		return "Free"
	case "plus":
		return "Plus"
	case "prolite", "pro100":
		return "Pro100"
	case "pro", "chatgptpro", "pro200":
		return "Pro200"
	case "promax", "pro500":
		return "Pro500"
	}
	return ""
}

func mofaInfoExpiry(value, delinquent string, zone *time.Location) string {
	date, err := time.Parse(time.RFC3339, value)
	if err == nil {
		date = date.In(zone)
	} else if date, err = time.ParseInLocation(time.DateOnly, value, zone); err != nil {
		return ""
	}
	if delinquent == "true" {
		last := time.Date(date.Year(), date.Month(), 0, 0, 0, 0, 0, zone)
		date = time.Date(last.Year(), last.Month(), min(date.Day(), last.Day()), 0, 0, 0, 0, zone)
	}
	return date.Format(time.DateOnly)
}

func mofaInfoQuota(extra mofaRecordInfoFields, now time.Time) (float64, bool) {
	used, err := strconv.ParseFloat(mofaInfoText(extra["codex_7d_used_percent"]), 64)
	if err != nil || math.IsNaN(used) || used < 0 || used > 100 {
		return 0, false
	}
	reset, err := time.Parse(time.RFC3339, mofaInfoText(extra["codex_7d_reset_at"]))
	if err != nil {
		seconds, _ := strconv.ParseInt(mofaInfoText(extra["codex_7d_reset_after_seconds"]), 10, 32)
		if at, err := time.Parse(time.RFC3339, mofaInfoText(extra["codex_usage_updated_at"])); err == nil && seconds > 0 {
			reset = at.Add(time.Duration(seconds) * time.Second)
		}
	}
	if !reset.IsZero() && !reset.After(now) {
		used = 0
	}
	return math.Round((100-used)*1e6) / 1e6, true
}

func mofaInfoCurrentOwner(fields mofaRecordInfoFields, changed string) bool {
	if changed == "" {
		return true
	}
	owner, err := strconv.ParseInt(changed, 10, 64)
	if err != nil || owner < 0 {
		return false
	}
	if owner == 0 {
		return true
	}
	if raw := mofaInfoText(fields["query_started_at_us"]); raw != "" {
		query, err := strconv.ParseInt(raw, 10, 64)
		return err == nil && query >= owner
	}
	at, err := strconv.ParseInt(mofaInfoText(fields["fetched_at"]), 10, 64)
	return err == nil && !time.Unix(at, 0).Before(time.UnixMicro(owner))
}

func mofaInfoPoints(snapshot mofaRecordInfoFields, ownerChanged string) (float64, bool) {
	credits := mofaInfoObject(snapshot["credits"])
	if !mofaInfoCurrentOwner(snapshot, ownerChanged) || string(credits["unlimited"]) != "false" {
		return 0, false
	}
	switch string(credits["has_credits"]) {
	case "false":
		return 0, true
	case "true":
		balance, err := strconv.ParseFloat(strings.TrimSpace(mofaInfoText(credits["balance"])), 64)
		if err == nil && balance >= 0 && balance <= 1<<53-1 {
			return balance / 10000, true
		}
	}
	return 0, false
}

func mofaInfoCards(snapshot mofaRecordInfoFields, ownerChanged string, now time.Time) (float64, bool) {
	var count *int
	if json.Unmarshal(snapshot["available_count"], &count) != nil || count == nil || *count < 0 || !mofaInfoCurrentOwner(snapshot, ownerChanged) {
		return 0, false
	}
	var cards []struct {
		Expiry json.RawMessage `json:"expires_at"`
	}
	_ = json.Unmarshal(snapshot["credits"], &cards)
	available, unknown := 0, 0
	for _, card := range cards {
		if len(card.Expiry) == 0 || card.Expiry[0] != '"' {
			continue
		}
		expiry := mofaInfoText(card.Expiry)
		at, err := time.Parse(time.RFC3339, expiry)
		if err != nil && strings.TrimSpace(expiry) != "" {
			unknown++
		} else if at.After(now) {
			available++
		}
	}
	if *count <= available || (available > 0 && unknown == 0) {
		return float64(min(*count, available)), true
	}
	return 0, false
}
