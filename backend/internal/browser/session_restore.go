package browser

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

var sessionRestoreLegacyFiles = []string{
	"Current Session",
	"Current Tabs",
	"Last Session",
	"Last Tabs",
}

// HasStartupState reports whether Chromium has initialized the data directory
// or it already contains a session to restore. Ant can write Preferences and
// an empty Sessions directory before Chromium has run.
func HasStartupState(userDataDir string) bool {
	for _, name := range []string{"Local State", "Last Version"} {
		if _, err := os.Stat(filepath.Join(userDataDir, name)); !os.IsNotExist(err) {
			return true
		}
	}
	profiles, err := os.ReadDir(userDataDir)
	if err != nil {
		return !os.IsNotExist(err)
	}
	for _, profile := range profiles {
		if (profile.IsDir() || profile.Type()&os.ModeSymlink != 0) && hasSessionRestoreData(filepath.Join(userDataDir, profile.Name())) {
			return true
		}
	}
	return false
}

func hasSessionRestoreData(profileDir string) bool {
	for _, name := range sessionRestoreLegacyFiles {
		if _, err := os.Stat(filepath.Join(profileDir, name)); !os.IsNotExist(err) {
			return true
		}
	}
	entries, err := os.ReadDir(filepath.Join(profileDir, "Sessions"))
	if err != nil {
		return !os.IsNotExist(err)
	}
	for _, entry := range entries {
		if !entry.IsDir() && (strings.HasPrefix(entry.Name(), "Session_") || strings.HasPrefix(entry.Name(), "Tabs_")) {
			return true
		}
	}
	return false
}

// ClearSessionRestoreData 删除 Chromium 用于恢复上次标签页的会话文件，
// 保留 cookies、Local Storage 等其他用户数据不变。
func ClearSessionRestoreData(userDataDir string) error {
	rootDir := strings.TrimSpace(userDataDir)
	if rootDir == "" {
		return fmt.Errorf("user data dir is empty")
	}

	profileDir := filepath.Join(rootDir, "Default")
	if _, err := os.Stat(profileDir); os.IsNotExist(err) {
		return nil
	} else if err != nil {
		return fmt.Errorf("stat profile dir: %w", err)
	}

	sessionsDir := filepath.Join(profileDir, "Sessions")
	var errs []error

	if _, statErr := os.Stat(sessionsDir); statErr == nil {
		if err := os.RemoveAll(sessionsDir); err != nil && !os.IsNotExist(err) {
			errs = append(errs, fmt.Errorf("remove sessions dir: %w", err))
		} else if err == nil {
			if mkErr := os.MkdirAll(sessionsDir, 0o755); mkErr != nil {
				errs = append(errs, fmt.Errorf("recreate sessions dir: %w", mkErr))
			}
		}
	} else if statErr != nil && !os.IsNotExist(statErr) {
		errs = append(errs, fmt.Errorf("stat sessions dir: %w", statErr))
	}

	for _, name := range sessionRestoreLegacyFiles {
		if err := os.Remove(filepath.Join(profileDir, name)); err != nil && !os.IsNotExist(err) {
			errs = append(errs, fmt.Errorf("remove %s: %w", name, err))
		}
	}

	return errors.Join(errs...)
}
