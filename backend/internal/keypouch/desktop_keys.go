package keypouch

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"

	"golang.org/x/crypto/argon2"
)

var (
	ErrDesktopPassword = errors.New("请输入正确的本地解锁密码")
	ErrDesktopBlocked  = errors.New("请联网重新登录 KeyPouch")
	errDesktopKeyData  = errors.New("KeyPouch 本地密钥损坏或缺失，已保留原有数据")
	desktopKeyMu       sync.Mutex
)

// DesktopKeys is held in the backend until the local database is closed.
type DesktopKeys struct {
	UserID      int64  `json:"-"`
	Dir         string `json:"-"`
	DBPath      string `json:"-"`
	Key         []byte `json:"-"`
	PasswordSet bool   `json:"-"`

	path    string
	binding string
}

type desktopSite struct {
	dir, binding string
}

// The private directory and the outer encryption key follow Ant's existing
// per-installation credential protection, including DPAPI on Windows.
func desktopKeySite(configDir, installation, site string, create bool) (desktopSite, error) {
	origin, err := NormalizeOrigin(site)
	if err != nil {
		return desktopSite{}, err
	}
	if !filepath.IsAbs(configDir) || installation == "" {
		return desktopSite{}, errors.New("缺少本机配置目录或安装标识")
	}
	id := sha256.Sum256([]byte(installation + "\x00" + strings.ToLower(origin)))
	scope := hex.EncodeToString(id[:])
	root := filepath.Join(configDir, "ant-browser-keypouch")
	if err := privateCredentialDir(root, create); err != nil {
		return desktopSite{}, err
	}
	dir := filepath.Join(root, scope)
	if err := privateCredentialDir(dir, create); err != nil {
		return desktopSite{}, err
	}
	return desktopSite{dir, "ant-desktop-v1\x00" + scope + "\x00"}, nil
}

func readDesktopSecret(path, binding string) ([]byte, error) {
	blob, err := readCredentialFile(path)
	if err != nil {
		return nil, err
	}
	plain, err := OpenProtectedCredential(path, binding, blob)
	if err != nil {
		// A missing *wrapping* key is not an uninitialized account.
		return nil, errDesktopKeyData
	}
	return plain, nil
}

// The shared writer syncs the temporary file before publishing by link/rename.
// Flush its directory too before accepting a password change or a revocation.
func saveDesktopSecret(path, binding string, data []byte, replace bool) error {
	if err := WriteProtectedCredential(path, binding, data, replace); err != nil {
		return err
	}
	if runtime.GOOS == "windows" {
		return nil
	}
	dir, err := os.Open(filepath.Dir(path))
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}

// DesktopLastUser only returns a local hint. It confers no online authority.
func DesktopLastUser(configDir, installation, site string) (int64, error) {
	desktopKeyMu.Lock()
	defer desktopKeyMu.Unlock()
	s, err := desktopKeySite(configDir, installation, site, false)
	if err != nil {
		return 0, err
	}
	return s.lastUser()
}

func (s desktopSite) lastUser() (int64, error) {
	data, err := readDesktopSecret(filepath.Join(s.dir, "last.cred"), s.binding+"last")
	if err != nil {
		return 0, err
	}
	id, err := strconv.ParseInt(string(data), 10, 64)
	if err != nil || id <= 0 {
		return 0, errDesktopKeyData
	}
	return id, nil
}

// The outer authenticated envelope carries the revocation flag. In password
// mode it only contains ciphertext, so revoking access never needs the password.
type desktopKeyEnvelope struct {
	Blocked bool   `json:"blocked"`
	Salt    []byte `json:"salt,omitempty"`
	Data    []byte `json:"data"`
}

func (k *DesktopKeys) envelope() (*desktopKeyEnvelope, error) {
	data, err := readDesktopSecret(k.path, k.binding)
	if err != nil {
		return nil, err
	}
	defer clear(data)
	var env desktopKeyEnvelope
	if json.Unmarshal(data, &env) != nil {
		return nil, errDesktopKeyData
	}
	return &env, nil
}

func (k *DesktopKeys) save(env *desktopKeyEnvelope, replace bool) error {
	data, err := json.Marshal(env)
	if err != nil {
		return err
	}
	defer clear(data)
	return saveDesktopSecret(k.path, k.binding, data, replace)
}

func desktopPasswordCipher(password string, salt []byte) (cipher.AEAD, error) {
	// Fixed parameters for the v1 envelope. Never accept KDF costs from disk.
	key := argon2.IDKey([]byte(password), salt, 2, 64*1024, 2, 32)
	defer clear(key)
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

func (k *DesktopKeys) wrap(password string, replace bool) error {
	env := &desktopKeyEnvelope{Data: k.Key}
	if password != "" {
		env.Salt = make([]byte, 16)
		if _, err := rand.Read(env.Salt); err != nil {
			return err
		}
		box, err := desktopPasswordCipher(password, env.Salt)
		if err != nil {
			return err
		}
		nonce := make([]byte, box.NonceSize())
		if _, err = rand.Read(nonce); err != nil {
			return err
		}
		env.Data = box.Seal(nonce, nonce, k.Key, []byte(k.binding))
	}
	if err := k.save(env, replace); err != nil {
		return err
	}
	k.PasswordSet = password != ""
	return nil
}

func (e *desktopKeyEnvelope) unwrap(binding, password string) ([]byte, error) {
	if len(e.Salt) == 0 {
		if len(e.Data) != 32 {
			return nil, errDesktopKeyData
		}
		if password != "" {
			return nil, ErrDesktopPassword
		}
		return e.Data, nil
	}
	if len(e.Salt) != 16 {
		return nil, errDesktopKeyData
	}
	if password == "" {
		return nil, ErrDesktopPassword
	}
	box, err := desktopPasswordCipher(password, e.Salt)
	if err != nil {
		return nil, err
	}
	n := box.NonceSize()
	if len(e.Data) != n+32+box.Overhead() {
		return nil, errDesktopKeyData
	}
	key, err := box.Open(nil, e.Data[:n], e.Data[n:], []byte(binding))
	if err != nil {
		return nil, ErrDesktopPassword
	}
	return key, nil
}

// OpenDesktopKeys uses userID zero for offline startup. A positive ID must come
// from a successful online login, never directly from the webview. Password is
// the optional local password; never pass the website password here.
func OpenDesktopKeys(configDir, installation, site string, userID int64, password string) (*DesktopKeys, error) {
	desktopKeyMu.Lock()
	defer desktopKeyMu.Unlock()
	if userID < 0 {
		return nil, errors.New("本地账户标识无效")
	}
	online := userID > 0
	s, err := desktopKeySite(configDir, installation, site, online)
	if err != nil {
		return nil, err
	}
	last, err := s.lastUser()
	if err != nil && !(online && errors.Is(err, os.ErrNotExist)) {
		return nil, err
	}
	if !online {
		userID = last
	}
	id := strconv.FormatInt(userID, 10)
	account := "account-" + id
	k := &DesktopKeys{
		UserID:  userID,
		Dir:     filepath.Join(s.dir, account),
		path:    filepath.Join(s.dir, account+".cred"),
		binding: s.binding + account,
	}
	k.DBPath = filepath.Join(k.Dir, "keypouch.db")
	if err := privateCredentialDir(k.Dir, online); err != nil {
		return nil, errDesktopKeyData
	}
	// SQLCipher creates these files itself. Never follow an existing link
	// to a file outside the private account directory.
	for _, suffix := range []string{"", "-wal", "-shm", "-journal"} {
		info, err := os.Lstat(k.DBPath + suffix)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil || !info.Mode().IsRegular() {
			return nil, errDesktopKeyData
		}
	}
	env, err := k.envelope()
	switch {
	case errors.Is(err, os.ErrNotExist):
		// Never generate a replacement key over an existing database, WAL,
		// backup, or other evidence of a previous desktop session.
		entries, err := os.ReadDir(k.Dir)
		if !online || last == userID || err != nil || len(entries) != 0 {
			return nil, errDesktopKeyData
		}
		k.Key = make([]byte, 32)
		if _, err := rand.Read(k.Key); err != nil {
			return nil, err
		}
		if err := k.wrap(password, false); err != nil {
			clear(k.Key)
			return nil, err
		}
	case err != nil:
		return nil, err
	default:
		if env.Blocked && !online {
			return nil, ErrDesktopBlocked
		}
		k.Key, err = env.unwrap(k.binding, password)
		if err != nil {
			return nil, err
		}
		k.PasswordSet = len(env.Salt) != 0
		if env.Blocked {
			env.Blocked = false
			if err := k.save(env, true); err != nil {
				clear(k.Key)
				return nil, err
			}
		}
	}
	if online && last != userID {
		if err := saveDesktopSecret(filepath.Join(s.dir, "last.cred"), s.binding+"last", []byte(id), last != 0); err != nil {
			clear(k.Key)
			return nil, err
		}
	}
	return k, nil
}

// SetPassword atomically rewraps the current database key. An empty next
// password opts back into automatic unlocking for this OS user.
func (k *DesktopKeys) SetPassword(current, next string) error {
	desktopKeyMu.Lock()
	defer desktopKeyMu.Unlock()
	env, err := k.envelope()
	if err != nil {
		return err
	}
	if env.Blocked || len(k.Key) != 32 {
		return ErrDesktopBlocked
	}
	key, err := env.unwrap(k.binding, current)
	if err != nil {
		return err
	}
	defer clear(key)
	if subtle.ConstantTimeCompare(key, k.Key) != 1 {
		return errDesktopKeyData
	}
	return k.wrap(next, true)
}

// Block persists revocation across restarts without destroying offline edits.
// The caller must close the database and clear its in-memory key as well.
func (k *DesktopKeys) Block() error {
	desktopKeyMu.Lock()
	defer desktopKeyMu.Unlock()
	env, err := k.envelope()
	if err != nil {
		return err
	}
	defer clear(env.Data)
	env.Blocked = true
	return k.save(env, true)
}

// Clear releases this handle's copy after the SQLCipher connection closes.
func (k *DesktopKeys) Clear() {
	desktopKeyMu.Lock()
	defer desktopKeyMu.Unlock()
	clear(k.Key)
	k.Key = nil
}
