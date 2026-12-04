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
	if !ok || outlook["name"] != "Outlook" || outlook["url"] != "https://outlook.live.com/mail" {
		t.Fatalf("bookmark after ChatGPT = %#v, want Outlook", children[2])
	}
	remaining := []interface{}{children[0], children[1], children[3], children[4]}
	if !reflect.DeepEqual(remaining, extractBarChildren(before)) {
		t.Fatalf("existing bookmark bar changed: %#v", remaining)
	}
	if !reflect.DeepEqual(before["roots"].(map[string]interface{})["other"], after["roots"].(map[string]interface{})["other"]) {
		t.Fatal("other bookmarks changed")
	}

	// A user may rename Outlook and move an older URL into a folder.
	outlook["name"] = "My Outlook"
	outlook["url"] = "https://outlook.live.com/mail/?prompt=select_account"
	roots := after["roots"].(map[string]interface{})
	roots["bookmark_bar"].(map[string]interface{})["children"] = remaining
	other := roots["other"].(map[string]interface{})
	mailBookmarks := []interface{}{
		outlook,
		map[string]interface{}{"id": "12", "type": "url", "name": "Inbox link", "url": "https://outlook.live.com/mail/0/inbox"},
		map[string]interface{}{"id": "13", "type": "url", "name": "Custom sign-in", "url": "https://outlook.live.com/mail/?prompt=login"},
		map[string]interface{}{"id": "14", "type": "url", "name": "Custom query", "url": "https://outlook.live.com/mail/?prompt=select_account&lang=en"},
	}
	other["children"] = append(other["children"].([]interface{}), map[string]interface{}{
		"id": "11", "type": "folder", "name": "Mail", "children": mailBookmarks,
	})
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
	if err := json.Unmarshal(final, &after); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(extractBarChildren(after), remaining) {
		t.Fatal("merging defaults changed the bookmark bar or duplicated Outlook")
	}
	finalOther := after["roots"].(map[string]interface{})["other"].(map[string]interface{})
	finalFolder := finalOther["children"].([]interface{})[1].(map[string]interface{})
	outlook["url"] = "https://outlook.live.com/mail"
	if !reflect.DeepEqual(finalFolder["children"], mailBookmarks) {
		t.Fatalf("mail folder bookmarks = %#v, want %#v", finalFolder["children"], mailBookmarks)
	}
	if err := EnsureDefaultBookmarks(userDataDir, defaults); err != nil {
		t.Fatal(err)
	}
	again, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(again) != string(final) {
		t.Fatal("repeating the Outlook migration changed the bookmarks again")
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
