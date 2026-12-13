//go:build windows

package keypouch

import "ant-chrome/internal/singleinstance"

func DesktopFocus(pid int) bool { return singleinstance.FocusExistingWindow(pid) }
