//go:build !linux || !cgo

package backend

type browserWorkspace struct{ name string }

func captureBrowserWorkspace() browserWorkspace { return browserWorkspace{} }

func (browserWorkspace) active() bool { return false }

func (browserWorkspace) isFocused() bool { return false }

func (browserWorkspace) placeWindows(profileWindowMarkerTarget) bool { return false }

func (browserWorkspace) trackStartupWindows(int, <-chan struct{}) {}
