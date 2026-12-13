//go:build !windows

package keypouch

// Native macOS and Linux focus is handled by openKeyPouchWindow.
func DesktopFocus(int) bool { return false }
