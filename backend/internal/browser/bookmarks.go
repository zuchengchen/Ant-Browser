package browser

import (
	"ant-chrome/backend/internal/config"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

const (
	ChatGPTBookmarkURL       = "https://chatgpt.com/"
	OutlookBookmarkURL       = "https://outlook.live.com/mail/?prompt=select_account"
	legacyOutlookBookmarkURL = "https://outlook.live.com/mail"
)

func UpgradeOutlookBookmarkURL(rawURL string) string {
	if strings.EqualFold(strings.TrimSuffix(strings.TrimSpace(rawURL), "/"), legacyOutlookBookmarkURL) {
		return OutlookBookmarkURL
	}
	return rawURL
}

// chromiumEpoch 是 Chrome FILETIME 的起始时间（1601-01-01 UTC）
var chromiumEpoch = time.Date(1601, 1, 1, 0, 0, 0, 0, time.UTC)

func toChromiumTime(t time.Time) string {
	return fmt.Sprintf("%d", t.Sub(chromiumEpoch).Microseconds())
}

// EnsureDefaultBookmarks 将默认书签合并到书签栏（已存在的 URL 不重复添加）
func EnsureDefaultBookmarks(userDataDir string, bookmarks []config.BrowserBookmark) error {
	if len(bookmarks) == 0 {
		return nil
	}

	profileDir := filepath.Join(userDataDir, "Default")
	if err := os.MkdirAll(profileDir, 0755); err != nil {
		return fmt.Errorf("创建 profile 目录失败: %w", err)
	}

	bookmarksPath := filepath.Join(profileDir, "Bookmarks")

	var root map[string]interface{}
	now := toChromiumTime(time.Now())
	data, err := os.ReadFile(bookmarksPath)
	if os.IsNotExist(err) {
		root = newEmptyBookmarkRoot(now)
	} else if err != nil {
		return err
	} else if err := json.Unmarshal(data, &root); err != nil {
		return fmt.Errorf("解析书签失败: %w", err)
	} else if root == nil {
		return fmt.Errorf("书签文件缺少根对象")
	}

	upgraded := replaceBookmarkURLs(root, now, func(node map[string]interface{}) bool {
		oldURL, _ := node["url"].(string)
		newURL := UpgradeOutlookBookmarkURL(oldURL)
		if newURL == oldURL {
			return false
		}
		node["url"] = newURL
		return true
	})

	// 取出 bookmark_bar children，按整个书签树收集已有 URL 集合
	barChildren := extractBarChildren(root)
	existingURLs := collectRootURLs(root)

	// 计算当前最大 id，用于分配新 id
	maxID := findMaxID(root)

	// 合并不存在的默认书签，保留已有书签的相对顺序。
	added := false
	for i, b := range bookmarks {
		if b.Name == "" || b.URL == "" {
			continue
		}
		b.URL = UpgradeOutlookBookmarkURL(b.URL)
		key := bookmarkMergeURL(b.URL)
		if existingURLs[key] {
			continue
		}
		insertAt := len(barChildren)
		if key == OutlookBookmarkURL && i > 0 && bookmarks[i-1].Name != "" && bookmarkMergeURL(bookmarks[i-1].URL) == ChatGPTBookmarkURL {
			if chatGPTIndex := slices.IndexFunc(barChildren, func(item any) bool {
				node, _ := item.(map[string]interface{})
				url, _ := node["url"].(string)
				return node["type"] == "url" && bookmarkMergeURL(url) == ChatGPTBookmarkURL
			}); chatGPTIndex >= 0 {
				insertAt = chatGPTIndex + 1
			}
		}

		maxID++
		var node any = map[string]interface{}{
			"date_added":     now,
			"date_last_used": "0",
			"guid":           bookmarkGUID(b.URL),
			"id":             fmt.Sprintf("%d", maxID),
			"meta_info":      map[string]string{"power_bookmark_meta": ""},
			"name":           b.Name,
			"type":           "url",
			"url":            b.URL,
		}
		barChildren = slices.Insert(barChildren, insertAt, node)
		existingURLs[key] = true
		added = true
	}

	if !added && !upgraded {
		return nil
	}

	if added {
		roots := root["roots"].(map[string]interface{})
		bar := roots["bookmark_bar"].(map[string]interface{})
		bar["children"] = barChildren
		bar["date_modified"] = now
	}
	return writeBookmarks(bookmarksPath, root)
}

func bookmarkMergeURL(rawURL string) string {
	switch strings.TrimSuffix(NormalizeBookmarkURL(rawURL), "/") {
	case strings.TrimSuffix(ChatGPTBookmarkURL, "/"):
		return ChatGPTBookmarkURL
	case OutlookBookmarkURL:
		return OutlookBookmarkURL
	default:
		return rawURL
	}
}

// ReplaceBookmarkURL 将已有书签中的 oldURL 更新为 newURL，用于修复运行时动态书签地址。
func ReplaceBookmarkURL(userDataDir string, oldURL string, newURL string) (bool, error) {
	oldURL = strings.TrimSpace(oldURL)
	newURL = strings.TrimSpace(newURL)
	if oldURL == "" || newURL == "" || strings.EqualFold(oldURL, newURL) {
		return false, nil
	}
	bookmarksPath := filepath.Join(userDataDir, "Default", "Bookmarks")
	data, err := os.ReadFile(bookmarksPath)
	if err != nil {
		if os.IsNotExist(err) {
			return false, nil
		}
		return false, err
	}
	var root map[string]interface{}
	if err := json.Unmarshal(data, &root); err != nil {
		return false, fmt.Errorf("解析书签失败: %w", err)
	}
	if !replaceBookmarkURLs(root, toChromiumTime(time.Now()), func(node map[string]interface{}) bool {
		urlValue, _ := node["url"].(string)
		if !strings.EqualFold(strings.TrimSpace(urlValue), oldURL) {
			return false
		}
		node["url"] = newURL
		node["guid"] = bookmarkGUID(newURL)
		return true
	}) {
		return false, nil
	}
	return true, writeBookmarks(bookmarksPath, root)
}

func replaceBookmarkURLs(root map[string]interface{}, now string, replace func(map[string]interface{}) bool) bool {
	roots, ok := root["roots"].(map[string]interface{})
	if !ok {
		return false
	}
	changed := false
	for _, item := range roots {
		folder, ok := item.(map[string]interface{})
		if !ok {
			continue
		}
		if children, ok := folder["children"].([]interface{}); ok {
			if replaceBookmarkURLInNodes(children, now, replace) {
				folder["date_modified"] = now
				changed = true
			}
		}
	}
	return changed
}

func replaceBookmarkURLInNodes(nodes []interface{}, now string, replace func(map[string]interface{}) bool) bool {
	changed := false
	for _, item := range nodes {
		node, ok := item.(map[string]interface{})
		if !ok {
			continue
		}
		if node["type"] == "url" {
			if replace(node) {
				changed = true
			}
			continue
		}
		if node["type"] == "folder" {
			if children, ok := node["children"].([]interface{}); ok {
				if replaceBookmarkURLInNodes(children, now, replace) {
					node["date_modified"] = now
					changed = true
				}
			}
		}
	}
	return changed
}

func writeBookmarks(bookmarksPath string, root map[string]interface{}) error {
	data, err := json.MarshalIndent(root, "", "   ")
	if err != nil {
		return fmt.Errorf("序列化书签失败: %w", err)
	}
	mode := os.FileMode(0644)
	if info, err := os.Stat(bookmarksPath); err == nil {
		mode = info.Mode().Perm()
	} else if !os.IsNotExist(err) {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(bookmarksPath), ".Bookmarks-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	defer tmp.Close()
	if err := tmp.Chmod(mode); err != nil {
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), bookmarksPath)
}

// newEmptyBookmarkRoot 构建一个空的书签根结构
func newEmptyBookmarkRoot(now string) map[string]interface{} {
	return map[string]interface{}{
		"checksum": "",
		"version":  1,
		"roots": map[string]interface{}{
			"bookmark_bar": map[string]interface{}{
				"children":       []interface{}{},
				"date_added":     now,
				"date_last_used": "0",
				"date_modified":  now,
				"guid":           "0bc5d13f-2cba-5d74-951f-3f233fe6c908",
				"id":             "1",
				"name":           "书签栏",
				"type":           "folder",
			},
			"other": map[string]interface{}{
				"children":       []interface{}{},
				"date_added":     now,
				"date_last_used": "0",
				"date_modified":  "0",
				"guid":           "82b081ec-3dd3-529c-8475-ab6c344590dd",
				"id":             "2",
				"name":           "其他书签",
				"type":           "folder",
			},
			"synced": map[string]interface{}{
				"children":       []interface{}{},
				"date_added":     now,
				"date_last_used": "0",
				"date_modified":  "0",
				"guid":           "4cf2e351-0e85-532b-bb37-df045d8f8d0f",
				"id":             "3",
				"name":           "移动设备书签",
				"type":           "folder",
			},
		},
	}
}

// extractBarChildren 从根结构中提取书签栏 children
func extractBarChildren(root map[string]interface{}) []interface{} {
	var children []interface{}

	roots, ok := root["roots"].(map[string]interface{})
	if !ok {
		root["roots"] = map[string]interface{}{
			"bookmark_bar": map[string]interface{}{
				"children": []interface{}{},
				"type":     "folder",
				"name":     "书签栏",
			},
		}
		return children
	}

	bar, ok := roots["bookmark_bar"].(map[string]interface{})
	if !ok {
		roots["bookmark_bar"] = map[string]interface{}{
			"children": []interface{}{},
			"type":     "folder",
			"name":     "书签栏",
		}
		root["roots"] = roots
		return children
	}

	if c, ok := bar["children"].([]interface{}); ok {
		children = c
	}
	return children
}

func collectRootURLs(root map[string]interface{}) map[string]bool {
	existing := map[string]bool{}
	roots, ok := root["roots"].(map[string]interface{})
	if !ok {
		return existing
	}
	for _, item := range roots {
		folder, ok := item.(map[string]interface{})
		if !ok {
			continue
		}
		if children, ok := folder["children"].([]interface{}); ok {
			collectURLs(children, existing)
		}
	}
	return existing
}

// collectURLs 递归收集所有书签 URL
func collectURLs(nodes []interface{}, out map[string]bool) {
	for _, n := range nodes {
		node, ok := n.(map[string]interface{})
		if !ok {
			continue
		}
		if node["type"] == "url" {
			if u, ok := node["url"].(string); ok {
				out[bookmarkMergeURL(u)] = true
			}
		} else if node["type"] == "folder" {
			if sub, ok := node["children"].([]interface{}); ok {
				collectURLs(sub, out)
			}
		}
	}
}

// findMaxID 遍历整个书签树找到最大数字 id
func findMaxID(root map[string]interface{}) int {
	max := 0
	roots, ok := root["roots"].(map[string]interface{})
	if !ok {
		return max
	}
	for _, v := range roots {
		if folder, ok := v.(map[string]interface{}); ok {
			scanMaxID(folder, &max)
		}
	}
	return max
}

func scanMaxID(node map[string]interface{}, max *int) {
	if idStr, ok := node["id"].(string); ok {
		var n int
		fmt.Sscanf(idStr, "%d", &n)
		if n > *max {
			*max = n
		}
	}
	if children, ok := node["children"].([]interface{}); ok {
		for _, c := range children {
			if child, ok := c.(map[string]interface{}); ok {
				scanMaxID(child, max)
			}
		}
	}
}

// bookmarkGUID 根据 URL 生成稳定伪 GUID
func bookmarkGUID(url string) string {
	h := uint64(14695981039346656037)
	for _, c := range url {
		h ^= uint64(c)
		h *= 1099511628211
	}
	return fmt.Sprintf("%08x-%04x-%04x-%04x-%012x",
		h&0xffffffff, (h>>32)&0xffff,
		(h>>48)&0x0fff|0x4000,
		(h>>16)&0x3fff|0x8000,
		h&0xffffffffffff,
	)
}
