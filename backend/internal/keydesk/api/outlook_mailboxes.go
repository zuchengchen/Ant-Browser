// Shared KeyPouch business core. Refresh with scripts/sync-keypouch-core.py.
package api

import (
	"errors"
	"net/http"
	"strconv"

	"ant-chrome/backend/internal/keydesk/store"
)

func (s *Server) outlookMailboxRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/outlook-mailboxes", s.authed(s.listOutlookMailboxes))
	mux.HandleFunc("POST /api/outlook-mailboxes", s.authed(s.importOutlookMailboxes))
	mux.HandleFunc("POST /api/records/{id}/outlook-mailbox", s.authed(s.useOutlookMailbox))
	mux.HandleFunc("POST /api/records/outlook-mailboxes", s.authed(s.useOutlookMailboxes))
}

func (s *Server) listOutlookMailboxes(w http.ResponseWriter, r *http.Request) {
	offset, _ := strconv.Atoi(r.URL.Query().Get("offset"))
	stock, err := s.Store.ListOutlookMailboxes(r.Context(), offset)
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, stock)
}

func (s *Server) importOutlookMailboxes(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Text string `json:"text"`
	}
	if !decode(w, r, &in) {
		return
	}
	result, err := s.Store.ImportOutlookMailboxes(r.Context(), in.Text)
	if err != nil {
		s.fail(w, err)
		return
	}
	if result.Added > 0 {
		s.publish(r, "outlook_mailbox", "import", 0)
	}
	writeJSON(w, http.StatusOK, result)
}

func (s *Server) useOutlookMailbox(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	updated, added, err := s.Store.UseOutlookMailbox(r.Context(), sessionFrom(r).User.ID, id)
	if errors.Is(err, store.ErrOutlookMailboxEmpty) {
		writeErr(w, http.StatusConflict, "outlook_mailbox_empty", "OL 邮箱库没有可用邮箱，请先入库")
		return
	}
	if err != nil {
		s.fail(w, err)
		return
	}
	if added {
		s.publish(r, "record", "outlook_mailbox", id)
	}
	s.writeRecord(w, r, http.StatusOK, updated)
}

func (s *Server) useOutlookMailboxes(w http.ResponseWriter, r *http.Request) {
	var in store.OutlookMailboxBatchInput
	if !decode(w, r, &in) {
		return
	}
	result, err := s.Store.UseOutlookMailboxes(r.Context(), sessionFrom(r).User.ID, in)
	if err != nil {
		s.fail(w, err)
		return
	}
	if result.Assigned > 0 {
		s.publish(r, "record", "outlook_mailbox", 0)
	}
	writeJSON(w, http.StatusOK, result)
}
