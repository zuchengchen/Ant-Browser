package backend

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"ant-chrome/backend/internal/keypouch"
)

type localGPTCredential = keypouch.LocalGPTCredential

func (a *App) readLocalGPTCredential(profileID string) (*localGPTCredential, error) {
	return keypouch.ReadLocalGPTCredential(a.appRoot, profileID)
}

func (a *App) saveLocalGPTCredential(profileID string, c localGPTCredential) error {
	if err := keypouch.SaveLocalGPTCredential(a.appRoot, profileID, c); err != nil {
		return err
	}
	if c.RecordID > 0 {
		a.emitRuntimeEvent("key:local-login-changed")
	}
	return nil
}

// BrowserProfileHasLocalGPTCredential exposes only whether the clone option applies.
func (a *App) BrowserProfileHasLocalGPTCredential(profileID string) (bool, error) {
	c, err := a.readLocalGPTCredential(profileID)
	return c != nil, err
}

// A custom browser data or core directory can encompass the OS configuration
// tree. Check traversal roots, vault directories, and symlinks before archiving
// them. Ordinary files in unrelated directories require no lookup.
func isLocalCredentialArchiveEntry(sourceRoot, path string, entry fs.DirEntry) (bool, error) {
	base := filepath.Base(path)
	for _, marker := range []string{gptSessionMarker, outlookSessionMarker} {
		if base == marker || strings.HasPrefix(base, marker+"-") {
			return true, nil
		}
	}
	if entry != nil && sourceRoot != path && entry.Type()&os.ModeSymlink == 0 &&
		(!entry.IsDir() || !strings.EqualFold(entry.Name(), keypouch.LocalGPTVaultName) && !strings.EqualFold(entry.Name(), mofaSettingsDirectoryName)) {
		return false, nil
	}
	for _, directory := range []func() (string, error){keypouch.LocalGPTVaultDirectory, mofaSettingsDirectory} {
		root, err := directory()
		if err != nil {
			return false, err
		}
		root, err = filepath.EvalSymlinks(root)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return false, err
		}
		if inside, err := localCredentialPathInDirectory(root, path); inside || err != nil {
			return inside, err
		}
	}
	return false, nil
}

func localCredentialPathInDirectory(root, path string) (bool, error) {
	absolute, err := filepath.Abs(path)
	if err != nil {
		return false, err
	}
	target, err := filepath.EvalSymlinks(absolute)
	if err != nil {
		return false, err
	}
	if !strings.EqualFold(filepath.VolumeName(target), filepath.VolumeName(root)) {
		return false, nil
	}
	relative, err := filepath.Rel(root, target)
	if err != nil {
		return false, err
	}
	return relative != ".." && !strings.HasPrefix(relative, ".."+string(os.PathSeparator)), nil
}
