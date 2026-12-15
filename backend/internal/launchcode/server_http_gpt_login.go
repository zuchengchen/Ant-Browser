package launchcode

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"regexp"
	"strconv"
)

// This is a private callback for the extension. It shares the existing
// loopback listener but does not receive an API key or any login credentials.
const gptLoginPath = "/gpt-login/receipt"

var extensionOrigin = regexp.MustCompile(`^chrome-extension://[a-p]{32}$`)

type GPTLoginReply struct {
	Attempt    string `json:"attempt,omitempty"`
	LocalSaved bool   `json:"localSaved,omitempty"`
	Supported  bool   `json:"supported,omitempty"`
}

type gptLoginSession struct {
	profile, origin string
	apply           func(context.Context, string, string, string, string) (GPTLoginReply, error)
}

// GrantGPTLogin runs only after Ant has verified the profile and the precise
// extension document receiving storage.session. The grant is never persisted.
func (s *LaunchServer) GrantGPTLogin(profile, origin string, apply func(context.Context, string, string, string, string) (GPTLoginReply, error)) map[string]any {
	if profile == "" || !extensionOrigin.MatchString(origin) || apply == nil {
		return nil
	}
	var b [32]byte
	if _, err := rand.Read(b[:]); err != nil {
		return nil
	}
	grant := hex.EncodeToString(b[:])
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.gptLogins == nil {
		s.gptLogins = map[string]gptLoginSession{}
	}
	s.revokeGPTLoginLocked(profile)
	s.gptLogins[grant] = gptLoginSession{profile, origin, apply}
	return map[string]any{"grant": grant, "port": s.port}
}

func (s *LaunchServer) revokeGPTLoginLocked(profile string) {
	for token, g := range s.gptLogins {
		if g.profile == profile {
			delete(s.gptLogins, token)
		}
	}
}

func (s *LaunchServer) RevokeGPTLogin(profile string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.revokeGPTLoginLocked(profile)
}

func (s *LaunchServer) GPTLoginCurrent(profile, grant string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	g, ok := s.gptLogins[grant]
	return ok && g.profile == profile
}

func (s *LaunchServer) handleGPTLogin(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	peer, _, err := net.SplitHostPort(r.RemoteAddr)
	origins := r.Header.Values("Origin")
	if err != nil || peer != "127.0.0.1" || r.Host != "127.0.0.1:"+strconv.Itoa(s.Port()) ||
		r.RequestURI != gptLoginPath || len(origins) != 1 || !extensionOrigin.MatchString(origins[0]) {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	if r.Method != http.MethodPost || r.Header.Get("Content-Type") != "application/json" {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	var body struct{ Grant, Attempt, Email, Result string }
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 2048))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&body) != nil || decoder.Decode(new(json.RawMessage)) != io.EOF ||
		len(body.Grant) != 64 || body.Email == "" || (body.Attempt == "") != (body.Result == "") {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	s.mu.Lock()
	g, ok := s.gptLogins[body.Grant]
	s.mu.Unlock()
	if !ok || g.origin != origins[0] {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	reply, err := g.apply(r.Context(), body.Grant, body.Attempt, body.Email, body.Result)
	if err != nil {
		w.WriteHeader(http.StatusConflict)
		return
	}
	writeJSON(w, http.StatusOK, reply)
}
