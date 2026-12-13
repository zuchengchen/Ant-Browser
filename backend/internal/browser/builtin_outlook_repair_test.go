package browser

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

var outlookRepairCases = []struct {
	dir, id, script string
	verify          func(string) error
}{
	{"chatgpt-rebind", ChatGPTRebindExtensionID, "pages.js", VerifyChatGPTRebindFiles},
	{"outlook-login", OutlookLoginExtensionID, "login.js", VerifyOutlookLoginFiles},
}

func TestSyncRepairsOutlookExtensionsAtInstalledVersion(t *testing.T) {
	for _, ext := range outlookRepairCases {
		for _, tc := range []struct {
			damage                  string
			enabled, defaultInstall bool
		}{
			{"stale script", true, true},
			{"missing script", true, false},
			{"leftover.js", false, true},
			{"site.json", false, false},
		} {
			t.Run(ext.dir+"/"+tc.damage, func(t *testing.T) {
				m := newIsolationManager(t)
				syncExtensions := func() {
					t.Helper()
					if err := m.SyncBuiltinExtensions(); err != nil {
						t.Fatal(err)
					}
				}
				syncExtensions()
				installed, err := m.ExtensionDAO.Get(ext.id)
				if err != nil {
					t.Fatal(err)
				}
				dir := installed.InstallDir
				if err := ext.verify(dir); err != nil {
					t.Fatalf("initial install failed verification: %v", err)
				}
				if err := m.ExtensionDAO.SetDefaultInstall(ext.id, tc.defaultInstall); err != nil {
					t.Fatal(err)
				}
				if err := m.ExtensionDAO.SetEnabled(ext.id, tc.enabled); err != nil {
					t.Fatal(err)
				}

				// Leave manifest.json untouched, as in a same-version update.
				script := filepath.Join(dir, ext.script)
				switch tc.damage {
				case "stale script":
					data, err := os.ReadFile(script)
					if err != nil {
						t.Fatal(err)
					}
					clear(data) // Keep the original length to exercise byte comparison.
					if err := os.WriteFile(script, data, 0o600); err != nil {
						t.Fatal(err)
					}
				case "missing script":
					if err := os.Remove(script); err != nil {
						t.Fatal(err)
					}
				default:
					if err := os.WriteFile(filepath.Join(dir, tc.damage), []byte("{}"), 0o600); err != nil {
						t.Fatal(err)
					}
				}
				if ext.verify(dir) == nil {
					t.Fatal("credential verification accepted a damaged extension")
				}
				syncExtensions()
				if err := ext.verify(dir); err != nil {
					t.Fatalf("repaired extension failed credential verification: %v", err)
				}
				repaired, err := m.ExtensionDAO.Get(ext.id)
				if err != nil {
					t.Fatal(err)
				}
				if repaired.Enabled != tc.enabled || repaired.DefaultInstall != tc.defaultInstall || repaired.Version != installed.Version {
					t.Fatalf("unexpected settings after repair: enabled=%t default=%t version=%s", repaired.Enabled, repaired.DefaultInstall, repaired.Version)
				}

				// A subsequent start should leave the verified files alone.
				stamp := time.Unix(1_000_000_000, 0)
				if err := os.Chtimes(script, stamp, stamp); err != nil {
					t.Fatal(err)
				}
				syncExtensions()
				info, err := os.Stat(script)
				if err != nil {
					t.Fatal(err)
				}
				if !info.ModTime().Equal(stamp) {
					t.Fatalf("healthy %s was rewritten", ext.script)
				}
			})
		}
	}
}

func TestSyncPreservesManualOutlookExtensionsWithBuiltinID(t *testing.T) {
	for _, ext := range outlookRepairCases {
		t.Run(ext.dir, func(t *testing.T) {
			m := newIsolationManager(t)
			if err := m.SyncBuiltinExtensions(); err != nil {
				t.Fatal(err)
			}
			source := t.TempDir()
			if err := writeBuiltinExtensionFiles("builtinassets/"+ext.dir, source); err != nil {
				t.Fatal(err)
			}
			const custom = "// user-installed copy"
			if err := os.WriteFile(filepath.Join(source, ext.script), []byte(custom), 0o600); err != nil {
				t.Fatal(err)
			}
			manual, err := m.InstallExtensionDirectory(source, nil)
			if err != nil || manual.ExtensionID != ext.id {
				t.Fatalf("manual install got ID %q, error %v", manual.ExtensionID, err)
			}
			if err := m.SyncBuiltinExtensions(); err != nil {
				t.Fatal(err)
			}
			after, err := m.ExtensionDAO.Get(manual.ExtensionID)
			if err != nil || after.SourceURL != source {
				t.Fatalf("manual source after sync = %q, error %v", after.SourceURL, err)
			}
			if data, err := os.ReadFile(filepath.Join(after.InstallDir, ext.script)); err != nil || string(data) != custom {
				t.Fatalf("manual script was replaced, error %v", err)
			}
			if ext.verify(after.InstallDir) == nil {
				t.Fatal("credential verification trusted a modified manual installation")
			}
		})
	}
}
