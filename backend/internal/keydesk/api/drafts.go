// Shared KeyPouch business core. Refresh with scripts/sync-keypouch-core.py.
package api

import (
	"encoding/json"
	"io"
	"net/http"
	"strconv"

	"ant-chrome/backend/internal/keydesk/store"
)

func (s *Server) listDrafts(w http.ResponseWriter, r *http.Request) {
	var recordID *int64
	if value, supplied := r.URL.Query()["record_id"]; supplied {
		var id int64
		var err error
		if len(value) != 1 || value[0] == "" {
			writeErr(w, http.StatusBadRequest, "invalid", "草稿记录编号无效")
			return
		}
		if value[0] != "null" {
			id, err = strconv.ParseInt(value[0], 10, 64)
			if err != nil || id <= 0 {
				writeErr(w, http.StatusBadRequest, "invalid", "草稿记录编号无效")
				return
			}
		}
		recordID = &id
	}
	drafts, err := s.Store.ListDrafts(r.Context(), sessionFrom(r).User.ID, recordID)
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, drafts)
}

func (s *Server) getDraft(w http.ResponseWriter, r *http.Request) {
	draft, err := s.Store.GetDraft(r.Context(), sessionFrom(r).User.ID, r.PathValue("id"))
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, draft)
}

func (s *Server) putDraft(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, store.MaxDraftBytes)
	decoder := json.NewDecoder(r.Body)
	var in store.DraftInput
	if err := decoder.Decode(&in); err != nil {
		writeErr(w, http.StatusBadRequest, "bad_request", "草稿请求格式错误或内容超过 1 MiB")
		return
	}
	var trailing any
	if err := decoder.Decode(&trailing); err != io.EOF {
		writeErr(w, http.StatusBadRequest, "bad_request", "草稿请求格式错误或内容超过 1 MiB")
		return
	}
	draft, err := s.Store.PutDraft(r.Context(), sessionFrom(r).User.ID, r.PathValue("id"), in)
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, draft)
}

func (s *Server) deleteDraft(w http.ResponseWriter, r *http.Request) {
	var revision *int64
	if values, supplied := r.URL.Query()["revision"]; supplied {
		if len(values) != 1 {
			writeErr(w, http.StatusBadRequest, "invalid", "草稿版本无效")
			return
		}
		value, err := strconv.ParseInt(values[0], 10, 64)
		if err != nil || value <= 0 {
			writeErr(w, http.StatusBadRequest, "invalid", "草稿版本无效")
			return
		}
		revision = &value
	}
	if err := s.Store.DeleteDraft(r.Context(), sessionFrom(r).User.ID, r.PathValue("id"), revision); err != nil {
		s.fail(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
