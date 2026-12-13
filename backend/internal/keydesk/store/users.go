// Shared KeyPouch business core. Refresh with scripts/sync-keypouch-core.py.
package store

import (
	"context"
	"errors"
	"strings"
	"time"
)

// Sentinel errors mapped to API error codes by the server.
var (
	ErrNotFound             = errors.New("not_found")
	ErrUsernameTaken        = errors.New("username_taken")
	ErrLastActiveUser       = errors.New("last_active_user")
	ErrGroupNotEmpty        = errors.New("group_not_empty")
	ErrGroupNameTaken       = errors.New("group_name_taken")
	ErrConflict             = errors.New("conflict")
	ErrInvalid              = errors.New("invalid")
	ErrUserCreationDisabled = errors.New("新增账号已关闭，仅可管理现有账号")
)

// SessionTTL is the sliding session lifetime.
const SessionTTL = 7 * 24 * time.Hour

// User is the public view of an account.
type User struct {
	ID          int64  `json:"id"`
	Username    string `json:"username"`
	TOTPEnabled bool   `json:"totp_enabled"`
	Disabled    bool   `json:"disabled"`
	CreatedAt   string `json:"created_at"`
	// MustChangePassword is set when someone else chose the password; until the user
	// changes it, the session may only change the password or log out.
	MustChangePassword bool `json:"must_change_password"`
}

// UserAuth carries the secret parts needed to authenticate.
type UserAuth struct {
	User
	PwHash       string
	TOTPSecret   string
	TOTPPending  string
	TOTPLastStep int64
}

const userCols = `id, username, totp_enabled, disabled, created_at, must_change_pw`

func scanUser(sc interface{ Scan(...any) error }) (User, error) {
	var u User
	err := sc.Scan(&u.ID, &u.Username, &u.TOTPEnabled, &u.Disabled, &u.CreatedAt, &u.MustChangePassword)
	return u, err
}

func isUnique(err error) bool {
	return err != nil && strings.Contains(err.Error(), "UNIQUE constraint failed")
}

func (s *Store) ListUsers(ctx context.Context) ([]User, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+userCols+` FROM users ORDER BY id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []User{}
	for rows.Next() {
		u, err := scanUser(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, u)
	}
	return out, rows.Err()
}
