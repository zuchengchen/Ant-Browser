// Shared KeyPouch business core. Refresh with scripts/sync-keypouch-core.py.
// Package auth provides password hashing (argon2id) and RFC 6238 TOTP.
package auth

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha1"
	"crypto/subtle"
	"encoding/base32"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"

	"golang.org/x/crypto/argon2"
)

// argon2id parameters: one of OWASP's equivalent-strength configurations (m=7 MiB,
// t=5, p=1), chosen over m=19 MiB/t=2 to keep the server's peak memory low.
const (
	argonTime    = 5
	argonMemory  = 7 * 1024
	argonThreads = 1
	argonKeyLen  = 32
)

// HashPassword returns a PHC-formatted argon2id hash.
func HashPassword(pw string) (string, error) {
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return "", err
	}
	h := argon2.IDKey([]byte(pw), salt, argonTime, argonMemory, argonThreads, argonKeyLen)
	enc := base64.RawStdEncoding
	return fmt.Sprintf("$argon2id$v=%d$m=%d,t=%d,p=%d$%s$%s",
		argon2.Version, argonMemory, argonTime, argonThreads, enc.EncodeToString(salt), enc.EncodeToString(h)), nil
}

// CheckPassword reports whether pw matches the PHC hash.
func CheckPassword(hash, pw string) bool {
	parts := strings.Split(hash, "$")
	if len(parts) != 6 || parts[1] != "argon2id" {
		return false
	}
	var m, t uint32
	var p uint8
	if _, err := fmt.Sscanf(parts[3], "m=%d,t=%d,p=%d", &m, &t, &p); err != nil {
		return false
	}
	enc := base64.RawStdEncoding
	salt, err := enc.DecodeString(parts[4])
	if err != nil {
		return false
	}
	want, err := enc.DecodeString(parts[5])
	if err != nil {
		return false
	}
	got := argon2.IDKey([]byte(pw), salt, t, m, p, uint32(len(want)))
	return subtle.ConstantTimeCompare(got, want) == 1
}

// DummyCheck burns the same time as a real check so unknown usernames are not
// distinguishable by timing.
func DummyCheck(pw string) {
	argon2.IDKey([]byte(pw), make([]byte, 16), argonTime, argonMemory, argonThreads, argonKeyLen)
}

// RandomToken returns n random bytes, base64url encoded.
func RandomToken(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

var secretEncoding = base32.StdEncoding.WithPadding(base32.NoPadding)

// NewTOTPSecret returns a random 160-bit base32 secret.
func NewTOTPSecret() string {
	b := make([]byte, 20)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return secretEncoding.EncodeToString(b)
}

func normalizeSecret(s string) string {
	s = strings.ToUpper(strings.Map(func(r rune) rune {
		if r == ' ' || r == '-' || r == '\t' {
			return -1
		}
		return r
	}, s))
	return strings.TrimRight(s, "=")
}

// DecodeSecret decodes a base32 secret, tolerating spaces, lowercase and padding.
func DecodeSecret(s string) ([]byte, error) {
	s = normalizeSecret(s)
	if s == "" {
		return nil, errors.New("empty secret")
	}
	return secretEncoding.DecodeString(s)
}

// IsCompleteSecret reports whether the entire normalized Base32 value encodes a nonempty key.
func IsCompleteSecret(s string) bool {
	s = normalizeSecret(s)
	decoded, err := secretEncoding.DecodeString(s)
	// The unpadded decoder can silently discard an incomplete final group.
	return err == nil && len(decoded) > 0 && secretEncoding.EncodedLen(len(decoded)) == len(s)
}

// Code computes the 6-digit TOTP code for the given 30-second step.
func Code(key []byte, step int64) string {
	var msg [8]byte
	binary.BigEndian.PutUint64(msg[:], uint64(step))
	m := hmac.New(sha1.New, key)
	m.Write(msg[:])
	sum := m.Sum(nil)
	off := sum[len(sum)-1] & 0x0f
	v := binary.BigEndian.Uint32(sum[off:off+4]) & 0x7fffffff
	return fmt.Sprintf("%06d", v%1000000)
}

// Step returns the TOTP time step for t.
func Step(t time.Time) int64 { return t.Unix() / 30 }

// VerifyCode checks code against the current step ±1 and returns the matched step.
// Steps <= lastStep are rejected to prevent replay.
func VerifyCode(secret, code string, t time.Time, lastStep int64) (int64, bool) {
	key, err := DecodeSecret(secret)
	if err != nil || len(code) != 6 {
		return 0, false
	}
	cur := Step(t)
	for _, s := range []int64{cur - 1, cur, cur + 1} {
		if s <= lastStep {
			continue
		}
		if subtle.ConstantTimeCompare([]byte(Code(key, s)), []byte(code)) == 1 {
			return s, true
		}
	}
	return 0, false
}

// OTPAuthURL builds the otpauth:// URL for authenticator apps.
func OTPAuthURL(issuer, account, secret string) string {
	label := url.PathEscape(issuer + ":" + account)
	q := url.Values{}
	q.Set("secret", secret)
	q.Set("issuer", issuer)
	return "otpauth://totp/" + label + "?" + q.Encode()
}
