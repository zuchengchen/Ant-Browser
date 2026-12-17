//go:build !linux || !cgo

package backend

func layoutMinimizedTaskWindow(_ profileWindowMarkerTarget) {}

func backgroundTaskRequiresExistingWindow() bool { return false }
