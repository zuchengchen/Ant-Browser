//go:build linux && cgo

package backend

import (
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"time"
)

type browserWorkspace struct {
	socket string
	name   string
}

const (
	browserWorkspaceScanInterval = 200 * time.Millisecond
	browserWorkspaceSettleTime   = 2 * time.Second
	browserWorkspaceStartupLimit = 20 * time.Second
)

func captureBrowserWorkspace() browserWorkspace {
	socket := browserWorkspaceLinuxSocket()
	return browserWorkspace{socket: socket, name: focusedBrowserI3Workspace(socket)}
}

func (w browserWorkspace) active() bool {
	return w.socket != "" && w.name != "" && !strings.HasPrefix(w.name, "__") && !strings.ContainsRune(w.name, 0)
}

func (w browserWorkspace) isFocused() bool {
	return w.active() && focusedBrowserI3Workspace(w.socket) == w.name
}

func focusedBrowserI3Workspace(socket string) string {
	if socket == "" {
		return ""
	}
	response, err := profileWindowMarkerI3Request(socket, 1, "") // IPC_GET_WORKSPACES
	if err != nil {
		return ""
	}
	var workspaces []struct {
		Name    string `json:"name"`
		Focused bool   `json:"focused"`
	}
	if json.Unmarshal(response, &workspaces) != nil {
		return ""
	}
	for _, workspace := range workspaces {
		if workspace.Focused {
			return workspace.Name
		}
	}
	return ""
}

func (w browserWorkspace) placeWindows(target profileWindowMarkerTarget) bool {
	if !w.active() {
		return false
	}
	if target.pid > 0 {
		matched, placed := w.placeProcessWindows(uint32(target.pid))
		if matched > 0 {
			return matched == placed
		}
	}
	if target.userDataDir == "" {
		return false
	}
	var matched, placed int
	for pid := range profileWindowMarkerLinuxProcessIDs(target) {
		if pid == uint32(target.pid) {
			continue
		}
		pidMatched, pidPlaced := w.placeProcessWindows(pid)
		matched += pidMatched
		placed += pidPlaced
	}
	return matched > 0 && matched == placed
}

var browserStartupWorkspacePlacements sync.Map // browser PID to *browserStartupWorkspace

type browserStartupWorkspace struct {
	mu            sync.Mutex
	target        browserWorkspace
	placed        map[uint32]struct{}
	lastPlacement time.Time
}

func (startup *browserStartupWorkspace) recordPlacement(windows []uint32) {
	for _, window := range windows {
		if _, exists := startup.placed[window]; !exists {
			startup.placed[window] = struct{}{}
			startup.lastPlacement = time.Now()
		}
	}
}

func (w browserWorkspace) placeProcessWindows(pid uint32) (matched, placed int) {
	tracker, tracking := browserStartupWorkspacePlacements.Load(pid)
	var startup *browserStartupWorkspace
	if tracking {
		startup = tracker.(*browserStartupWorkspace)
		startup.mu.Lock()
		defer startup.mu.Unlock()
		// Reopening during session restore redirects later startup windows too.
		if w != startup.target {
			startup.target = w
			clear(startup.placed)
			startup.lastPlacement = time.Time{}
		}
	}
	windows := browserWorkspaceLinuxWindows(w.socket, map[uint32]struct{}{pid: {}})
	done := w.placeMatchedWindows(windows)
	if startup != nil {
		startup.recordPlacement(done)
	}
	return len(windows), len(done)
}

func (w browserWorkspace) trackStartupWindows(pid int, done <-chan struct{}) {
	if !w.active() || pid <= 0 {
		return
	}
	processID := uint32(pid)
	startup := &browserStartupWorkspace{target: w, placed: make(map[uint32]struct{})}
	browserStartupWorkspacePlacements.Store(processID, startup)
	go func() {
		defer browserStartupWorkspacePlacements.CompareAndDelete(processID, startup)
		ticker := time.NewTicker(browserWorkspaceScanInterval)
		defer ticker.Stop()
		deadline := time.NewTimer(browserWorkspaceStartupLimit)
		defer deadline.Stop()
		processIDs := map[uint32]struct{}{processID: {}}
		for {
			select {
			case <-done:
				return
			case <-deadline.C:
				return
			default:
			}
			startup.mu.Lock()
			var pending []uint32
			for _, window := range browserWorkspaceLinuxWindows(startup.target.socket, processIDs) {
				if _, exists := startup.placed[window]; !exists {
					pending = append(pending, window)
				}
			}
			startup.recordPlacement(startup.target.placeMatchedWindows(pending))
			settled := len(pending) == 0 && !startup.lastPlacement.IsZero() && time.Since(startup.lastPlacement) >= browserWorkspaceSettleTime
			startup.mu.Unlock()
			if settled {
				return
			}
			select {
			case <-done:
				return
			case <-deadline.C:
				return
			case <-ticker.C:
			}
		}
	}()
}

type browserI3WorkspaceWindow struct {
	container uint64
	workspace string
}

func (node profileWindowMarkerI3Node) findWorkspaceWindows(windows map[uint32]browserI3WorkspaceWindow, workspace string) {
	if node.Type == "workspace" {
		workspace = node.Name
	}
	if _, found := windows[node.Window]; found {
		windows[node.Window] = browserI3WorkspaceWindow{container: node.ID, workspace: workspace}
	}
	for _, child := range node.Nodes {
		child.findWorkspaceWindows(windows, workspace)
	}
	for _, child := range node.FloatingNodes {
		child.findWorkspaceWindows(windows, workspace)
	}
}

func (w browserWorkspace) i3Windows(ids []uint32) map[uint32]browserI3WorkspaceWindow {
	response, err := profileWindowMarkerI3Request(w.socket, 4, "") // IPC_GET_TREE
	if err != nil {
		return nil
	}
	var tree profileWindowMarkerI3Node
	if json.Unmarshal(response, &tree) != nil {
		return nil
	}
	windows := make(map[uint32]browserI3WorkspaceWindow, len(ids))
	for _, id := range ids {
		windows[id] = browserI3WorkspaceWindow{}
	}
	tree.findWorkspaceWindows(windows, "")
	return windows
}

var browserI3WorkspaceNameEscaper = strings.NewReplacer(`\`, `\\`, `"`, `\"`)

func (w browserWorkspace) placeMatchedWindows(ids []uint32) []uint32 {
	if len(ids) == 0 {
		return nil
	}
	var placed, moved []uint32
	var commands []string
	windows := w.i3Windows(ids)
	for _, id := range ids {
		window := windows[id]
		if window.workspace == w.name {
			placed = append(placed, id)
			continue
		}
		if window.container == 0 || window.workspace == "" {
			continue
		}
		commands = append(commands, fmt.Sprintf(`[id="%d" con_id="%d"] move --no-auto-back-and-forth container to workspace "%s"`,
			id, window.container, browserI3WorkspaceNameEscaper.Replace(w.name)))
		moved = append(moved, id)
	}
	if len(commands) == 0 {
		return placed
	}
	if _, err := profileWindowMarkerI3Request(w.socket, 0, strings.Join(commands, "; ")); err != nil { // IPC_COMMAND
		return placed
	}
	// i3 can acknowledge a move command even when it leaves the window in
	// place. Read the resulting workspace before considering a window placed.
	for id, window := range w.i3Windows(moved) {
		if window.workspace == w.name {
			placed = append(placed, id)
		}
	}
	return placed
}
