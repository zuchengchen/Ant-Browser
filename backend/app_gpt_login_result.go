package backend

import (
	"context"
	"strings"

	"ant-chrome/backend/internal/launchcode"
)

// The caller holds the browser manager lock. The callback never accepts a
// record ID, profile or credentials from the network. Only the verified
// handoff can install a grant in the extension's in-memory session.
func (a *App) issueGPTLoginLocked(ctx context.Context, profile string, port int, origin string, delivered localGPTCredential) any {
	server := a.launchServer
	if server == nil {
		return nil
	}
	server.RevokeGPTLogin(profile)
	bound, err := a.keyDesktop().GPTLoginGrant(ctx, profile, delivered)
	if err != nil {
		return map[string]bool{"unavailable": true}
	}
	if bound == nil {
		return nil
	}
	return server.GrantGPTLogin(profile, origin, func(ctx context.Context, token, attempt, email, result string) (launchcode.GPTLoginReply, error) {
		var reply launchcode.GPTLoginReply
		m := a.browserMgr
		m.Mutex.Lock()
		defer m.Mutex.Unlock()
		p := m.Profiles[profile]
		if p == nil || p.DeletedAt != "" || !p.Running || p.DebugPort != port || !a.uniqueGPTProfileDirLocked(p) ||
			!server.GPTLoginCurrent(profile, token) {
			return reply, errGPTCredentialTarget
		}
		current, err := a.readLocalGPTCredential(profile)
		if err != nil || current == nil || !strings.EqualFold(current.Email, email) {
			return reply, errGPTCredentialTarget
		}
		if attempt == "" {
			reply.Attempt, err = bound.Begin(ctx, *current)
		} else {
			reply.Supported, err = bound.Finish(ctx, *current, attempt, email, result)
			reply.LocalSaved = err == nil
		}
		return reply, err
	})
}
