package browser

import (
	"bytes"
	"encoding/json"
	"image"
	"image/draw"
	"image/png"
	"io/fs"
	"path"
	"testing"
)

func TestBuiltinExtensionIcons(t *testing.T) {
	owners := make(map[string]string)
	for _, spec := range builtinExtensionSpecs {
		t.Run(spec.Dir, func(t *testing.T) {
			dir := path.Join(builtinExtensionAssetRoot, spec.Dir)
			data, err := builtinExtensionFS.ReadFile(path.Join(dir, "manifest.json"))
			if err != nil {
				t.Fatal(err)
			}
			var manifest struct {
				Icons  map[int]string `json:"icons"`
				Action *struct {
					DefaultIcon map[int]string `json:"default_icon"`
				} `json:"action"`
			}
			if err := json.Unmarshal(data, &manifest); err != nil {
				t.Fatal(err)
			}
			check := func(field string, icons map[int]string, required ...int) {
				t.Helper()
				for _, size := range required {
					if size == 16 && spec.ID == MofaImportExtensionID {
						continue // MOFA uses its 32px icon at both toolbar scales.
					}
					if icons[size] == "" {
						t.Errorf("%s is missing a %dpx icon", field, size)
					}
				}
				for size, file := range icons {
					pixels := builtinIconPixels(t, path.Join(dir, file), size)
					if owner, ok := owners[pixels]; ok && owner != spec.Dir {
						t.Errorf("%s[%d] duplicates the icon of %s", field, size, owner)
						continue
					}
					owners[pixels] = spec.Dir
				}
			}
			check("icons", manifest.Icons, 16, 32, 48)

			// Chromium can keep the old envelope cached at icon-32.png even after
			// the toolbar updates. Use the 48px manifest asset for page favicons.
			pages, err := fs.Glob(builtinExtensionFS, path.Join(dir, "*.html"))
			if err != nil {
				t.Fatal(err)
			}
			link := []byte(`<link rel="icon" href="` + manifest.Icons[48] + `"`)
			for _, page := range pages {
				html, err := builtinExtensionFS.ReadFile(page)
				if err != nil {
					t.Fatal(err)
				}
				if !bytes.Contains(html, link) {
					t.Errorf("%s must use the extension's 48px favicon", page)
				}
			}
			if manifest.Action != nil {
				check("action.default_icon", manifest.Action.DefaultIcon, 16, 32)
			}
		})
	}
}

// Compare rendered pixels regardless of PNG encoding or metadata.
func builtinIconPixels(t *testing.T, file string, size int) string {
	t.Helper()
	data, err := builtinExtensionFS.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	icon, err := png.Decode(bytes.NewReader(data))
	if err != nil {
		t.Fatalf("%s: %v", file, err)
	}
	if got := icon.Bounds().Size(); got != image.Pt(size, size) {
		t.Fatalf("%s has size %v, want %dx%d", file, got, size, size)
	}
	rgba := image.NewRGBA(icon.Bounds())
	draw.Draw(rgba, rgba.Bounds(), icon, image.Point{}, draw.Src)
	return string(rgba.Pix)
}

func TestSyncBuiltinExtensionIcons(t *testing.T) {
	manager := newIsolationManager(t)
	dao := manager.ExtensionDAO
	if err := manager.SyncBuiltinExtensions(); err != nil {
		t.Fatal(err)
	}
	for _, spec := range builtinExtensionSpecs {
		ext, err := dao.Get(spec.ID)
		if err != nil {
			t.Fatal(err)
		}
		manifest, err := parseExtensionManifest([]byte(ext.ManifestJSON))
		if err != nil {
			t.Fatal(err)
		}
		if want := readExtensionIconDataURLFromDir(ext.InstallDir, manifest); want == "" || ext.IconDataURL != want {
			t.Errorf("%s catalog icon does not match the installed extension", spec.Dir)
		}
	}

	// Simulate an old catalog with the current Outlook package but no icon.
	outlook, err := dao.Get(OutlookLoginExtensionID)
	if err != nil {
		t.Fatal(err)
	}
	want := outlook.IconDataURL
	outlook.IconDataURL = ""
	if err := dao.Upsert(outlook); err != nil {
		t.Fatal(err)
	}
	if err := dao.SetEnabled(outlook.ExtensionID, false); err != nil {
		t.Fatal(err)
	}
	if err := dao.SetDefaultInstall(outlook.ExtensionID, false); err != nil {
		t.Fatal(err)
	}
	if err := manager.SyncBuiltinExtensions(); err != nil {
		t.Fatal(err)
	}
	updated, err := dao.Get(outlook.ExtensionID)
	if err != nil {
		t.Fatal(err)
	}
	if updated.IconDataURL != want || updated.Enabled || updated.DefaultInstall {
		t.Fatal("same-version sync must restore the icon and preserve install settings")
	}
}
