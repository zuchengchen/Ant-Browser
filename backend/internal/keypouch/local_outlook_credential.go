package keypouch

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/mail"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"
)

// LocalOutlookCredential is the last signed Outlook credential saved for a
// KeyPouch record and its Ant profile.
type LocalOutlookCredential struct {
	Site         string `json:"site"`
	RecordID     int64  `json:"record_id"`
	RecordEmail  string `json:"record_email"`
	Email        string `json:"email"`
	Password     string `json:"password"`
	EmailCodeURL string `json:"email_code_url,omitempty"`
}

func (c LocalOutlookCredential) Validate() error {
	site, err := NormalizeOrigin(c.Site)
	if err != nil || site != c.Site || c.RecordID <= 0 || !validOutlookEmail(c.RecordEmail) || !validOutlookEmail(c.Email) {
		return errors.New("Outlook 登录凭据的站点、记录或邮箱无效")
	}
	if strings.TrimSpace(c.Password) == "" || !utf8.ValidString(c.Password) {
		return errors.New("Outlook 登录凭据的密码无效")
	}
	if !validEmailCodeURL(c.EmailCodeURL) {
		return errors.New("Outlook 登录凭据的接码网址无效")
	}
	return nil
}

func validEmailCodeURL(value string) bool {
	if value == "" {
		return true
	}
	if len(value) > 2048 || strings.ContainsAny(value, "\r\n\t ") || !utf8.ValidString(value) {
		return false
	}
	u, err := url.Parse(value)
	return err == nil && u.Host != "" && u.User == nil && (u.Scheme == "http" || u.Scheme == "https")
}

func validOutlookEmail(value string) bool {
	if len(value) > 254 || strings.ContainsAny(value, "\r\n\t ") {
		return false
	}
	address, err := mail.ParseAddress(value)
	return err == nil && address.Name == "" && address.Address == value
}

const localOutlookCredentialAAD = "ant-outlook-credential-v1\x00"

func outlookCredentialPath(installation, profileID string) (string, error) {
	if installation == "" || profileID == "" || strings.TrimSpace(profileID) != profileID {
		return "", errors.New("Outlook 登录凭据缺少安装或实例标识")
	}
	path, err := credentialPath(installation, profileID)
	if err != nil {
		return "", err
	}
	return filepath.Join(filepath.Dir(path), "outlook-"+filepath.Base(path)), nil
}

func readLocalOutlookCredential(path, profileID string) (*LocalOutlookCredential, error) {
	blob, err := ReadProtectedCredentialFile(path)
	if err != nil || blob == nil {
		return nil, err
	}
	plain, err := OpenProtectedCredential(path, localOutlookCredentialAAD+profileID, blob)
	if err != nil {
		return nil, fmt.Errorf("无法读取 Outlook 本机凭据：%w", err)
	}
	var credential LocalOutlookCredential
	if err := json.Unmarshal(plain, &credential); err != nil {
		return nil, errors.New("Outlook 本机凭据格式错误")
	}
	if err := credential.Validate(); err != nil {
		return nil, err
	}
	return &credential, nil
}

func ReadLocalOutlookCredential(installation, profileID string) (*LocalOutlookCredential, error) {
	path, err := outlookCredentialPath(installation, profileID)
	if err != nil {
		return nil, err
	}
	return readLocalOutlookCredential(path, profileID)
}

func SaveLocalOutlookCredential(installation, profileID string, credential LocalOutlookCredential) error {
	if err := credential.Validate(); err != nil {
		return err
	}
	path, err := outlookCredentialPath(installation, profileID)
	if err != nil {
		return err
	}
	localCredentialMu.Lock()
	defer localCredentialMu.Unlock()
	old, err := readLocalOutlookCredential(path, profileID)
	if err != nil {
		return err
	}
	if old != nil {
		if old.Site != credential.Site || old.RecordID != credential.RecordID {
			return errors.New("实例已保存其他 KeyPouch 记录的 Outlook 凭据")
		}
		if *old == credential {
			return nil
		}
	}
	plain, err := json.Marshal(credential)
	if err != nil {
		return err
	}
	return WriteProtectedCredential(path, localOutlookCredentialAAD+profileID, plain, old != nil)
}

func RemoveLocalOutlookCredential(installation, profileID string) error {
	path, err := outlookCredentialPath(installation, profileID)
	if err != nil {
		return err
	}
	localCredentialMu.Lock()
	defer localCredentialMu.Unlock()
	err = os.Remove(path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("删除 Outlook 本机凭据失败：%w", err)
	}
	return nil
}
