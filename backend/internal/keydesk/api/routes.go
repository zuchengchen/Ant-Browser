// Shared KeyPouch business core. Refresh with scripts/sync-keypouch-core.py.
package api

import (
	"ant-chrome/backend/internal/keydesk/store"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
)

func (s *Server) routes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/users", s.authed(s.listUsers))
	mux.HandleFunc("GET /api/groups", s.authed(s.listGroups))
	mux.HandleFunc("POST /api/groups", s.authed(s.createGroup))
	mux.HandleFunc("PATCH /api/groups/{id}", s.authed(s.patchGroup))
	mux.HandleFunc("DELETE /api/groups/{id}", s.authed(s.deleteGroup))
	mux.HandleFunc("GET /api/fields", s.authed(s.listFields))
	mux.HandleFunc("POST /api/fields", s.authed(s.createField))
	mux.HandleFunc("PATCH /api/fields/{id}", s.authed(s.patchField))
	mux.HandleFunc("GET /api/business", s.authed(s.getBusiness))
	mux.HandleFunc("PUT /api/business", s.authed(s.updateBusiness))
	mux.HandleFunc("GET /api/records", s.authed(s.listRecords))
	mux.HandleFunc("POST /api/records", s.authed(s.createRecord))
	mux.HandleFunc("POST /api/records/import", s.authed(s.importRecords))
	mux.HandleFunc("POST /api/records/check-email", s.authed(s.checkRecordEmail))
	mux.HandleFunc("GET /api/records/profit", s.authed(s.recordsProfit))
	mux.HandleFunc("POST /api/records/move", s.authed(s.moveRecords))
	mux.HandleFunc("GET /api/records/{id}", s.authed(s.getRecord))
	mux.HandleFunc("PUT /api/records/{id}", s.authed(s.updateRecord))
	mux.HandleFunc("PATCH /api/records/{id}/logged-in", s.authed(s.setRecordLoggedIn))
	mux.HandleFunc("PATCH /api/records/{id}/refunded", s.authed(s.setRecordRefunded))
	mux.HandleFunc("POST /api/records/{id}/settled-prefix", s.authed(s.appendSettledPrefix))
	mux.HandleFunc("DELETE /api/records/{id}", s.authed(s.deleteRecord))
	mux.HandleFunc("POST /api/records/{id}/restore", s.authed(s.restoreRecord))
	mux.HandleFunc("GET /api/records/{id}/history", s.authed(s.recordHistory))
	mux.HandleFunc("GET /api/drafts", s.authed(s.listDrafts))
	mux.HandleFunc("GET /api/drafts/{id}", s.authed(s.getDraft))
	mux.HandleFunc("PUT /api/drafts/{id}", s.authed(s.putDraft))
	mux.HandleFunc("DELETE /api/drafts/{id}", s.authed(s.deleteDraft))
	s.outlookMailboxRoutes(mux)
}
func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, status int, code, msg string) {
	writeJSON(w, status, map[string]any{"error": code, "message": msg})
}

// fail maps store errors to API responses.
func (s *Server) fail(w http.ResponseWriter, err error) {
	var ce *store.ConflictError
	var draftConflict *store.DraftConflictError
	var duplicateEmail *store.DuplicateEmailError
	switch {
	case errors.As(err, &draftConflict):
		writeJSON(w, http.StatusConflict, map[string]any{"error": "draft_conflict", "message": "已有更新的草稿版本，请保留并重新恢复", "current": draftConflict.Current})
	case errors.Is(err, store.ErrDraftDeleted):
		writeErr(w, http.StatusConflict, "draft_deleted", "草稿已删除，请使用新的草稿编号")
	case errors.As(err, &ce):
		writeJSON(w, http.StatusConflict, map[string]any{"error": "conflict", "message": "此记录已被他人修改", "current": ce.Current})
	case errors.As(err, &duplicateEmail):
		writeJSON(w, http.StatusConflict, map[string]any{"error": "duplicate_email", "message": "邮箱重复", "groups": duplicateEmail.Groups})
	case errors.Is(err, store.ErrAPIKeyChanged):
		writeErr(w, http.StatusConflict, "api_key_changed", err.Error())
	case errors.Is(err, store.ErrNotFound):
		writeErr(w, http.StatusNotFound, "not_found", "不存在")
	case errors.Is(err, store.ErrUsernameTaken):
		writeErr(w, http.StatusConflict, "username_taken", "用户名已存在")
	case errors.Is(err, store.ErrLastActiveUser):
		writeErr(w, http.StatusConflict, "last_active_user", "不能禁用最后一个可用账号")
	case errors.Is(err, store.ErrUserCreationDisabled):
		writeErr(w, http.StatusForbidden, "user_creation_disabled", err.Error())
	case errors.Is(err, store.ErrGroupNotEmpty):
		writeErr(w, http.StatusConflict, "group_not_empty", "分组中还有未删除的记录，请先移走")
	case errors.Is(err, store.ErrGroupNameTaken):
		writeErr(w, http.StatusConflict, "group_name_taken", "分组名已存在")
	case errors.Is(err, store.ErrInvalid):
		msg := strings.TrimPrefix(err.Error(), store.ErrInvalid.Error()+": ")
		if msg == store.ErrInvalid.Error() {
			msg = "输入无效"
		}
		writeErr(w, http.StatusBadRequest, "invalid", msg)
	default:
		s.Log.Error("request failed", "err", err)
		writeErr(w, http.StatusInternalServerError, "internal", "服务器内部错误")
	}
}

func decode(w http.ResponseWriter, r *http.Request, v any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
	dec := json.NewDecoder(r.Body)
	if err := dec.Decode(v); err != nil {
		writeErr(w, http.StatusBadRequest, "bad_request", "请求格式错误")
		return false
	}
	return true
}

func pathID(w http.ResponseWriter, r *http.Request) (int64, bool) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id <= 0 {
		writeErr(w, http.StatusNotFound, "not_found", "不存在")
		return 0, false
	}
	return id, true
}

func (s *Server) listUsers(w http.ResponseWriter, r *http.Request) {
	us, err := s.Store.ListUsers(r.Context())
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, us)
}

func (s *Server) listGroups(w http.ResponseWriter, r *http.Request) {
	gs, err := s.Store.ListGroups(r.Context())
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, gs)
}

func (s *Server) createGroup(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Name string `json:"name"`
	}
	if !decode(w, r, &in) {
		return
	}
	g, err := s.Store.CreateGroup(r.Context(), in.Name)
	if err != nil {
		s.fail(w, err)
		return
	}
	s.publish(r, "group", "create", g.ID)
	writeJSON(w, http.StatusCreated, g)
}

func (s *Server) patchGroup(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	var in struct {
		Name *string `json:"name"`
		Sort *int64  `json:"sort"`
	}
	if !decode(w, r, &in) {
		return
	}
	g, err := s.Store.UpdateGroup(r.Context(), id, in.Name, in.Sort)
	if err != nil {
		s.fail(w, err)
		return
	}
	s.publish(r, "group", "update", id)
	writeJSON(w, http.StatusOK, g)
}

func (s *Server) deleteGroup(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	if err := s.Store.DeleteGroup(r.Context(), sessionFrom(r).User.ID, id); err != nil {
		s.fail(w, err)
		return
	}

	s.publish(r, "group", "delete", id)
	w.WriteHeader(http.StatusNoContent)
}

// ---- fields ----

func (s *Server) listFields(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, s.Store.ListFields(r.URL.Query().Get("archived") == "1"))
}

func (s *Server) createField(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Name    string   `json:"name"`
		Type    string   `json:"type"`
		Options []string `json:"options"`
	}
	if !decode(w, r, &in) {
		return
	}
	f, err := s.Store.CreateField(r.Context(), in.Name, in.Type, in.Options)
	if err != nil {
		s.fail(w, err)
		return
	}
	s.publish(r, "field", "create", f.ID)
	writeJSON(w, http.StatusCreated, f)
}

func (s *Server) patchField(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	var in struct {
		store.FieldPatch
		Type *string `json:"type"`
	}
	if !decode(w, r, &in) {
		return
	}
	if in.Type != nil {
		writeErr(w, http.StatusBadRequest, "type_immutable", "字段类型创建后不能修改")
		return
	}
	f, err := s.Store.UpdateField(r.Context(), id, in.FieldPatch)
	if err != nil {
		s.fail(w, err)
		return
	}
	s.publish(r, "field", "update", id)
	writeJSON(w, http.StatusOK, f)
}

func (s *Server) getBusiness(w http.ResponseWriter, r *http.Request) {
	settings, err := s.Store.GetBusinessSettings(r.Context())
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, settings)
}

func (s *Server) updateBusiness(w http.ResponseWriter, r *http.Request) {
	var in struct {
		PartnerIDs []int64 `json:"partner_ids"`
	}
	if !decode(w, r, &in) {
		return
	}
	settings, err := s.Store.SetProfitPartners(r.Context(), sessionFrom(r).User.ID, in.PartnerIDs)
	if err != nil {
		s.fail(w, err)
		return
	}
	s.publish(r, "business", "update", 0)
	writeJSON(w, http.StatusOK, settings)
}

// ---- records ----

func listQuery(r *http.Request) (store.ListQuery, error) {
	q := r.URL.Query()
	lq := store.ListQuery{
		Q:       q.Get("q"),
		Deleted: q.Get("deleted") == "1",
		Sort:    q.Get("sort"),
		Desc:    q.Get("order") != "asc",
	}
	lq.Filters = map[string]string{}
	for _, key := range []string{"subscription", "expiry_from", "expiry_to", "cards_min", "cards_max", "purchase_region", "key_refreshed"} {
		lq.Filters[key] = q.Get(key)
	}
	lq.GroupID, _ = strconv.ParseInt(q.Get("group"), 10, 64)
	if creator := q.Get("created_by"); creator != "" {
		var err error
		lq.CreatorID, err = strconv.ParseInt(creator, 10, 64)
		if err != nil || lq.CreatorID <= 0 {
			return lq, fmt.Errorf("%w: 记录人无效", store.ErrInvalid)
		}
	}
	lq.Offset, _ = strconv.Atoi(q.Get("offset"))
	lq.Limit, _ = strconv.Atoi(q.Get("limit"))
	return lq, nil
}

func (s *Server) listRecords(w http.ResponseWriter, r *http.Request) {
	query, err := listQuery(r)
	if err != nil {
		s.fail(w, err)
		return
	}
	query.IncludeDeleted = r.URL.Query().Get("include_deleted") == "1"
	total, items, err := s.Store.ListRecords(r.Context(), query)
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"total": total, "items": items})
}

func (s *Server) recordsProfit(w http.ResponseWriter, r *http.Request) {
	query, err := listQuery(r)
	if err != nil {
		s.fail(w, err)
		return
	}
	params := r.URL.Query()
	sale, _ := strconv.ParseInt(params.Get("sale"), 10, 64)
	cost, _ := strconv.ParseInt(params.Get("cost"), 10, 64)
	if (params.Has("sale") || params.Has("cost")) && (sale <= 0 || cost <= 0) {
		s.fail(w, fmt.Errorf("%w: 统计字段无效", store.ErrInvalid))
		return
	}
	buyer, _ := strconv.ParseInt(params.Get("buyer"), 10, 64)
	st, err := s.Store.ProfitSum(r.Context(), query, sale, cost, buyer)
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, st)
}

func (s *Server) moveRecords(w http.ResponseWriter, r *http.Request) {
	var in store.RecordMoveInput
	if !decode(w, r, &in) {
		return
	}
	moved, err := s.Store.MoveRecords(r.Context(), sessionFrom(r).User.ID, in)
	if err != nil {
		s.fail(w, err)
		return
	}
	action := "update"
	if in.Deleted != nil {
		action = "restore"
		if *in.Deleted {
			action = "delete"
		}
	}
	for _, id := range moved {
		s.publish(r, "record", action, id)
	}
	writeJSON(w, http.StatusOK, map[string]any{"moved": moved})
}

func (s *Server) getRecord(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	rec, err := s.Store.GetRecord(r.Context(), id, true)
	if err != nil {
		s.fail(w, err)
		return
	}
	s.writeRecord(w, r, http.StatusOK, rec)
}

func (s *Server) writeRecord(w http.ResponseWriter, r *http.Request, status int, rec store.Record) {
	if err := s.loadRecordDetails(r.Context(), &rec); err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, status, rec)
}

func (s *Server) loadRecordDetails(ctx context.Context, rec *store.Record) error {
	if err := s.Store.LoadTotpInvalid(ctx, rec); err != nil {
		return err
	}
	if err := s.Store.LoadAPITest(ctx, rec); err != nil {
		return err
	}
	return s.Store.LoadOutlookMailboxUsage(ctx, rec)
}

func (s *Server) createRecord(w http.ResponseWriter, r *http.Request) {
	var in store.RecordInput
	if !decode(w, r, &in) {
		return
	}
	rec, err := s.Store.CreateRecord(r.Context(), sessionFrom(r).User.ID, in)
	if err != nil {
		s.fail(w, err)
		return
	}
	s.publish(r, "record", "create", rec.ID)
	s.writeRecord(w, r, http.StatusCreated, rec)
}

func (s *Server) importRecords(w http.ResponseWriter, r *http.Request) {
	var in store.RecordImportInput
	if !decode(w, r, &in) {
		return
	}
	result, err := s.Store.ImportRecords(r.Context(), sessionFrom(r).User.ID, in)
	if err != nil {
		s.fail(w, err)
		return
	}
	if len(result.Created) == 0 {
		writeJSON(w, http.StatusOK, result)
		return
	}
	s.publish(r, "record", "import", 0)
	writeJSON(w, http.StatusCreated, result)
}

func (s *Server) checkRecordEmail(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Username  string `json:"username"`
		ExcludeID int64  `json:"exclude_id"`
	}
	if !decode(w, r, &in) {
		return
	}
	groups, err := s.Store.DuplicateEmailGroups(r.Context(), in.Username, in.ExcludeID)
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"groups": groups})
}

func (s *Server) updateRecord(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	var in struct {
		store.RecordInput
		Version int64 `json:"version"`
		Force   bool  `json:"force"`
	}
	if !decode(w, r, &in) {
		return
	}
	rec, err := s.Store.UpdateRecord(r.Context(), sessionFrom(r).User.ID, id, in.Version, in.RecordInput, in.Force)
	if err != nil {
		var conflict *store.ConflictError
		if errors.As(err, &conflict) {
			if readErr := s.loadRecordDetails(r.Context(), &conflict.Current); readErr != nil {
				s.fail(w, readErr)
				return
			}
		}
		s.fail(w, err)
		return
	}
	s.publish(r, "record", "update", id)
	s.writeRecord(w, r, http.StatusOK, rec)
}

func (s *Server) appendSettledPrefix(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	rec, changed, err := s.Store.AppendSettledPrefix(r.Context(), sessionFrom(r).User.ID, id)
	if err != nil {
		s.fail(w, err)
		return
	}
	if changed {
		s.publish(r, "record", "update", id)
	}
	s.writeRecord(w, r, http.StatusOK, rec)
}

func (s *Server) setRecordLoggedIn(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	var in struct {
		Version  int64 `json:"version"`
		LoggedIn *bool `json:"logged_in"`
	}
	if decode(w, r, &in) {
		s.updateRecordFlag(w, r, id, in.Version, in.LoggedIn, "已登录", s.Store.SetRecordLoggedIn)
	}
}

func (s *Server) setRecordRefunded(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	var in struct {
		Version  int64 `json:"version"`
		Refunded *bool `json:"refunded"`
	}
	if decode(w, r, &in) {
		s.updateRecordFlag(w, r, id, in.Version, in.Refunded, "已退款", s.Store.SetRecordRefunded)
	}
}

func (s *Server) updateRecordFlag(w http.ResponseWriter, r *http.Request, id, version int64, value *bool, label string,
	save func(context.Context, int64, int64, int64, bool) (store.Record, bool, error)) {
	if version < 1 || value == nil {
		writeErr(w, http.StatusBadRequest, "invalid", "请提供记录版本和"+label+"选项")
		return
	}
	rec, changed, err := save(r.Context(), sessionFrom(r).User.ID, id, version, *value)
	if errors.Is(err, store.ErrConflict) {
		writeErr(w, http.StatusConflict, "conflict", "记录已有修改，请按最新记录重新选择")
		return
	}
	if err != nil {
		s.fail(w, err)
		return
	}
	if changed {
		s.publish(r, "record", "update", id)
	}
	writeJSON(w, http.StatusOK, rec)
}

func (s *Server) deleteRecord(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	if err := s.Store.DeleteRecord(r.Context(), sessionFrom(r).User.ID, id); err != nil {
		s.fail(w, err)
		return
	}
	s.publish(r, "record", "delete", id)
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) restoreRecord(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	rec, err := s.Store.RestoreRecord(r.Context(), sessionFrom(r).User.ID, id)
	if err != nil {
		s.fail(w, err)
		return
	}
	s.publish(r, "record", "restore", id)
	s.writeRecord(w, r, http.StatusOK, rec)
}

func (s *Server) recordHistory(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	if _, err := s.Store.GetRecord(r.Context(), id, false); err != nil {
		s.fail(w, err)
		return
	}
	h, err := s.Store.History(r.Context(), id)
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, h)
}
