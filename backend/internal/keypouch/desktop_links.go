package keypouch

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
)

// DesktopLinks shares *only* the user's local, explicitly approved profile
// associations with native opens. Opening offline must never create a network
// signing key or implicitly pair the machine with a site.
func DesktopLinks(installation, site string) (*ProfileLinks, error) {
	configDir, err := os.UserConfigDir()
	if err != nil {
		return nil, err
	}
	origin, err := NormalizeOrigin(site)
	if err != nil || origin != site || installation == "" {
		return nil, errors.New("KeyPouch 站点或本机安装标识无效")
	}
	h := sha256.Sum256([]byte(installation + "\x00" + site))
	dir := filepath.Join(configDir, "Ant Browser", "KeyPouch", hex.EncodeToString(h[:16]))
	if err := privateCredentialDir(dir, true); err != nil {
		return nil, err
	}
	return (&Device{stateDir: dir}).LoadProfileLinks()
}
