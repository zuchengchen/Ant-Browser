// Package api dispatches the offline subset of KeyPouch's API in-process.
// No port, HTTP session or network access is exposed by this dispatcher.
package api

import (
	"ant-chrome/backend/internal/keydesk/store"
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
)

type Server struct {
	Store   *store.Store
	Log     *slog.Logger
	User    store.User
	mux     *http.ServeMux
	Publish func(string, string, int64)
}

func New(st *store.Store, u store.User, notify func(string, string, int64)) *Server {
	s := &Server{Store: st, Log: slog.New(slog.NewTextHandler(io.Discard, nil)), User: u, mux: http.NewServeMux(), Publish: notify}
	s.routes(s.mux)
	return s
}

type caller struct{}

func (s *Server) authed(f http.HandlerFunc) http.HandlerFunc { return f }
func sessionFrom(r *http.Request) *Server                    { return r.Context().Value(caller{}).(*Server) }
func (s *Server) publish(_ *http.Request, kind, action string, id int64) {
	if s.Publish != nil {
		s.Publish(kind, action, id)
	}
}
func (s *Server) Request(method, path, body string) (int, string) {
	return s.RequestContext(context.Background(), method, path, body)
}

func (s *Server) RequestContext(ctx context.Context, method, path, body string) (int, string) {
	r, err := http.NewRequestWithContext(context.WithValue(ctx, caller{}, s), method, path, strings.NewReader(body))
	if err != nil {
		return 400, "{}"
	}
	w := httptest.NewRecorder()
	s.mux.ServeHTTP(w, r)
	return w.Code, w.Body.String()
}
