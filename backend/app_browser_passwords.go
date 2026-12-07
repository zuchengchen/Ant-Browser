package backend

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"

	_ "modernc.org/sqlite"
)

// ensureBrowserPasswordManagerDefaults runs before a new browser process starts.
// Copies have their own user-data directory, so they receive the same defaults.
// Offer-to-save and automatic sign-in stay on for every managed instance.
func ensureBrowserPasswordManagerDefaults(userDataDir string) error {
	if err := updateBrowserPreferences(filepath.Join(userDataDir, "Default"), func(prefs map[string]json.RawMessage) (bool, error) {
		changed := false
		for _, key := range []string{"credentials_enable_service", "credentials_enable_autosignin"} {
			if string(prefs[key]) != "true" {
				prefs[key] = json.RawMessage("true")
				changed = true
			}
		}
		return changed, nil
	}); err != nil {
		return err
	}
	_ = clearBrowserPasswordNeverSave(userDataDir)
	return nil
}

func clearBrowserPasswordNeverSave(userDataDir string) error {
	profileDir := filepath.Join(userDataDir, "Default")
	var joined error
	for _, name := range []string{"Login Data", "Login Data For Account"} {
		if err := clearBrowserPasswordNeverSaveFile(filepath.Join(profileDir, name)); err != nil {
			joined = errors.Join(joined, err)
		}
	}
	return joined
}

func clearBrowserPasswordNeverSaveFile(path string) error {
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return nil
	}
	db, err := sql.Open("sqlite", path)
	if err != nil {
		return err
	}
	defer db.Close()
	var table string
	err = db.QueryRow(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'logins'`).Scan(&table)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	_, err = db.Exec(`UPDATE logins SET blacklisted_by_user = 0 WHERE blacklisted_by_user != 0`)
	return err
}

// Call only while Chromium is stopped. Preserve unrelated preference values
// as raw JSON (including large integers) and replace the file atomically.
func updateBrowserPreferences(profileDir string, update func(map[string]json.RawMessage) (bool, error)) error {
	prefsPath := filepath.Join(profileDir, "Preferences")
	prefs := map[string]json.RawMessage{}
	mode := os.FileMode(0o600)
	data, err := os.ReadFile(prefsPath)
	if err == nil {
		if err := json.Unmarshal(data, &prefs); err != nil {
			return fmt.Errorf("解析浏览器偏好失败: %w", err)
		}
		if prefs == nil {
			return fmt.Errorf("浏览器偏好必须是 JSON 对象")
		}
		info, err := os.Stat(prefsPath)
		if err != nil {
			return err
		}
		mode = info.Mode().Perm()
	} else if !os.IsNotExist(err) {
		return err
	}

	changed, err := update(prefs)
	if err != nil || !changed {
		return err
	}
	if err := os.MkdirAll(profileDir, 0o755); err != nil {
		return err
	}
	temporary, err := os.CreateTemp(profileDir, ".browser-preferences-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(temporary.Name())
	defer temporary.Close()
	if err := temporary.Chmod(mode); err != nil {
		return err
	}
	encoder := json.NewEncoder(temporary)
	encoder.SetIndent("", "  ")
	if err := encoder.Encode(prefs); err != nil {
		return err
	}
	if err := temporary.Sync(); err != nil {
		return err
	}
	if err := temporary.Close(); err != nil {
		return err
	}
	return os.Rename(temporary.Name(), prefsPath)
}
