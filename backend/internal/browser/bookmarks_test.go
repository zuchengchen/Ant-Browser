package browser

import (
	"ant-chrome/backend/internal/config"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestEnsureDefaultBookmarksInsertsOutlookAfterExistingChatGPT(t *testing.T) {
	userDataDir := t.TempDir()
	profileDir := filepath.Join(userDataDir, "Default")
	if err := os.MkdirAll(profileDir, 0755); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(profileDir, "Bookmarks")
	original := []byte(`{
		"roots": {
			"bookmark_bar": {"children": [
				{"id":"4","type":"url","name":"First","url":"https://example.test/start"},
				{"id":"5","type":"url","name":"My ChatGPT","url":"https://CHATGPT.com"},
				{"id":"6","type":"folder","name":"Custom folder","children":[
					{"id":"7","type":"url","name":"Inside","url":"https://example.test/inside"}
				]},
				{"id":"8","type":"url","name":"Last","url":"https://example.test/end"}
			]},
			"other": {"children": [
				{"id":"9","type":"url","name":"Elsewhere","url":"https://example.test/other"}
			]}
		}
	}`)
	if err := os.WriteFile(path, original, 0644); err != nil {
		t.Fatal(err)
	}
	defaults := []config.BrowserBookmark{
		{Name: "ChatGPT", URL: ChatGPTBookmarkURL},
		{Name: "Outlook", URL: OutlookBookmarkURL},
	}
	if err := EnsureDefaultBookmarks(userDataDir, defaults); err != nil {
		t.Fatal(err)
	}
	updated, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var before, after map[string]interface{}
	if err := json.Unmarshal(original, &before); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(updated, &after); err != nil {
		t.Fatal(err)
	}
	children := extractBarChildren(after)
	if len(children) != 5 {
		t.Fatalf("bookmark bar has %d nodes, want 5", len(children))
	}
	outlook, ok := children[2].(map[string]interface{})
	if !ok || outlook["name"] != "Outlook" || outlook["url"] != OutlookBookmarkURL {
		t.Fatalf("bookmark after ChatGPT = %#v, want Outlook", children[2])
	}
	remaining := []interface{}{children[0], children[1], children[3], children[4]}
	if !reflect.DeepEqual(remaining, extractBarChildren(before)) {
		t.Fatalf("existing bookmark bar changed: %#v", remaining)
	}
	if !reflect.DeepEqual(before["roots"].(map[string]interface{})["other"], after["roots"].(map[string]interface{})["other"]) {
		t.Fatal("other bookmarks changed")
	}

	// A user may move Outlook or use its URL without a trailing slash.
	outlook["url"] = strings.TrimSuffix(OutlookBookmarkURL, "/")
	roots := after["roots"].(map[string]interface{})
	roots["bookmark_bar"].(map[string]interface{})["children"] = append(remaining, outlook)
	reordered, err := json.Marshal(after)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, reordered, 0644); err != nil {
		t.Fatal(err)
	}
	if err := EnsureDefaultBookmarks(userDataDir, defaults); err != nil {
		t.Fatal(err)
	}
	final, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(final) != string(reordered) {
		t.Fatal("merging defaults again changed the user's bookmark order or duplicated Outlook")
	}
}

func TestReplaceBookmarkURLUpdatesExistingBookmark(t *testing.T) {
	userDataDir := t.TempDir()
	oldURL := "ant://fingerprint-check"
	newURL := "file:///tmp/fingerprint-check/index.html?profileId=profile-123"

	if err := EnsureDefaultBookmarks(userDataDir, []config.BrowserBookmark{{Name: "指纹检测", URL: oldURL}}); err != nil {
		t.Fatalf("EnsureDefaultBookmarks error = %v", err)
	}
	changed, err := ReplaceBookmarkURL(userDataDir, oldURL, newURL)
	if err != nil {
		t.Fatalf("ReplaceBookmarkURL error = %v", err)
	}
	if !changed {
		t.Fatalf("changed = false, want true")
	}

	data, err := os.ReadFile(filepath.Join(userDataDir, "Default", "Bookmarks"))
	if err != nil {
		t.Fatalf("read bookmarks error = %v", err)
	}
	content := string(data)
	if strings.Contains(content, oldURL) {
		t.Fatalf("bookmarks still contains old URL: %s", content)
	}
	if !strings.Contains(content, newURL) {
		t.Fatalf("bookmarks missing new URL: %s", content)
	}
}
