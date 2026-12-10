package backend

import (
	"fmt"
	"net"
	"net/url"
	"strings"
	"unicode"
)

type browserPasswordAccessible struct{ Bus, Path string }
type browserPasswordAccessibleReader interface {
	Role(browserPasswordAccessible) (uint32, error)
	Name(browserPasswordAccessible) (string, error)
	State(browserPasswordAccessible) ([]uint32, error)
	Children(browserPasswordAccessible) ([]browserPasswordAccessible, error)
	Actions(browserPasswordAccessible) ([]string, error)
}
type browserPasswordAccessibleButton struct {
	Ref, Dialog  browserPasswordAccessible
	Title, Label string
	Action       int32
}

func browserPasswordDialogRole(role uint32) bool {
	switch role {
	case 2, 16, 23, 36, 39, 64, 69, 99, 101, 102:
		return true
	}
	return false
}

func browserPasswordDialogLabels(title string) []string {
	switch title {
	case "Save password?", "Save Password?", "Save password", "Save this password?", "Save this password":
		return []string{"Save", "Save password", "Save Password"}
	case "Update password?", "Update Password?", "Update password", "Update this password?", "Update this password":
		return []string{"Update password", "Update Password", "Update"}
	case "要保存密码吗？", "要保存此密码吗？", "是否保存密码？", "保存密码？":
		return []string{"保存", "保存密码"}
	case "要更新密码吗？", "要更新此密码吗？", "是否更新密码？", "更新密码？":
		return []string{"更新密码", "更新"}
	case "要儲存密碼嗎？", "要儲存此密碼嗎？", "是否儲存密碼？", "儲存密碼？":
		return []string{"儲存", "儲存密碼"}
	case "要更新密碼嗎？", "要更新此密碼嗎？", "是否更新密碼？", "更新密碼？":
		return []string{"更新密碼", "更新"}
	}
	for _, pattern := range []struct {
		prefix, suffix string
		labels         []string
	}{
		{"Save password for ", "?", []string{"Save"}}, {"Update password for ", "?", []string{"Update password", "Update Password", "Update"}},
		{"要保存 ", " 的密码吗？", []string{"保存"}}, {"要更新 ", " 的密码吗？", []string{"更新密码", "更新"}},
		{"要儲存 ", " 的密碼嗎？", []string{"儲存"}}, {"要更新 ", " 的密碼嗎？", []string{"更新密碼", "更新"}},
	} {
		if strings.HasPrefix(title, pattern.prefix) && strings.HasSuffix(title, pattern.suffix) {
			origin := strings.TrimSuffix(strings.TrimPrefix(title, pattern.prefix), pattern.suffix)
			if browserPasswordNativeOrigin(origin) {
				return pattern.labels
			}
		}
	}
	return nil
}

func browserPasswordNativeOrigin(origin string) bool {
	if origin == "" || len(origin) > 512 || strings.ContainsAny(origin, "\r\n\t /\\<>@?#") || strings.ContainsFunc(origin, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) }) {
		return false
	}
	parsed, err := url.Parse("https://" + origin)
	if err != nil || parsed.User != nil || parsed.Host == "" || parsed.Host != origin {
		return false
	}
	host := parsed.Hostname()
	if net.ParseIP(host) != nil {
		return true
	}
	if len(host) > 253 || strings.ContainsAny(host, "[]:") {
		return false
	}
	for _, label := range strings.Split(host, ".") {
		if label == "" || len(label) > 63 || strings.HasPrefix(label, "-") || strings.HasSuffix(label, "-") {
			return false
		}
		for _, r := range label {
			if r != '-' && !((r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r > 127) {
				return false
			}
		}
	}
	return true
}

func browserPasswordAXState(states []uint32, index uint) bool {
	return int(index/32) < len(states) && states[index/32]&(uint32(1)<<(index%32)) != 0
}
func browserPasswordAXVisible(states []uint32) bool {
	return browserPasswordAXState(states, 25) && browserPasswordAXState(states, 30) && !browserPasswordAXState(states, 6)
}

func browserPasswordActivateAction(actions []string) (int32, bool) {
	for _, want := range []string{"press", "click", "activate", "open"} {
		for index, action := range actions {
			if action == want {
				return int32(index), true
			}
		}
	}
	return 0, false
}
func browserPasswordAXPruned(role uint32) bool {
	switch role {
	case 0, 40, 60, 61, 78, 79, 82, 92, 93, 94, 95, 96:
		return true
	}
	return false
}

// Only native dialog/button names are read. Document, embedded, password and
// text subtrees are never entered.
func inspectBrowserPasswordAccessible(reader browserPasswordAccessibleReader, root browserPasswordAccessible) ([]browserPasswordAccessibleButton, error) {
	type entry struct {
		ref, dialog browserPasswordAccessible
		title       string
		labels      []string
		depth       int
	}
	queue := []entry{{ref: root}}
	seen := make(map[browserPasswordAccessible]bool)
	byDialog := make(map[browserPasswordAccessible][]browserPasswordAccessibleButton)
	for len(queue) > 0 {
		item := queue[len(queue)-1]
		queue = queue[:len(queue)-1]
		if seen[item.ref] || item.ref.Bus != root.Bus || item.ref.Path == "" || item.ref.Path == "/org/a11y/atspi/null" {
			continue
		}
		if len(seen) >= 12000 || item.depth > 60 {
			continue
		}
		seen[item.ref] = true
		role, err := reader.Role(item.ref)
		if err != nil {
			return nil, err
		}
		if browserPasswordAXPruned(role) {
			continue
		}
		if browserPasswordDialogRole(role) {
			title, err := reader.Name(item.ref)
			if err != nil {
				return nil, err
			}
			if labels := browserPasswordDialogLabels(title); len(labels) > 0 {
				states, err := reader.State(item.ref)
				if err != nil {
					return nil, err
				}
				if browserPasswordAXVisible(states) {
					item.dialog, item.title, item.labels = item.ref, title, labels
				}
			}
		}
		if role == 43 && item.dialog.Path != "" {
			label, err := reader.Name(item.ref)
			if err != nil {
				return nil, err
			}
			accepted := false
			for _, expected := range item.labels {
				if label == expected {
					accepted = true
				}
			}
			if !accepted {
				continue
			}
			states, err := reader.State(item.ref)
			if err != nil {
				return nil, err
			}
			if !browserPasswordAXVisible(states) || !browserPasswordAXState(states, 8) || !browserPasswordAXState(states, 24) {
				continue
			}
			actions, err := reader.Actions(item.ref)
			if err != nil {
				return nil, err
			}
			if len(actions) > 16 {
				return nil, fmt.Errorf("native action limit exceeded")
			}
			if index, ok := browserPasswordActivateAction(actions); ok {
				byDialog[item.dialog] = append(byDialog[item.dialog], browserPasswordAccessibleButton{Ref: item.ref, Dialog: item.dialog, Title: item.title, Label: label, Action: index})
			}
			continue
		}
		children, err := reader.Children(item.ref)
		if err != nil {
			return nil, err
		}
		var first, rest []entry
		for _, child := range children {
			next := entry{ref: child, dialog: item.dialog, title: item.title, labels: item.labels, depth: item.depth + 1}
			childRole, err := reader.Role(child)
			if err != nil {
				return nil, err
			}
			if childRole == 2 || childRole == 16 || childRole == 101 || childRole == 102 {
				name, err := reader.Name(child)
				if err != nil {
					return nil, err
				}
				if len(browserPasswordDialogLabels(name)) > 0 {
					first = append(first, next)
					continue
				}
			}
			rest = append(rest, next)
		}
		queue = append(queue, rest...)
		queue = append(queue, first...)
	}
	var buttons []browserPasswordAccessibleButton
	for _, candidates := range byDialog {
		if len(candidates) == 1 {
			buttons = append(buttons, candidates[0])
		}
	}
	return buttons, nil
}
