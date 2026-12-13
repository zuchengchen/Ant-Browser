//go:build !windows

package backend

import (
	"fmt"
	"os/exec"
)

func validateBrowserProcessMemoryLimit(memoryLimitMB int) error {
	if memoryLimitMB > 0 {
		return fmt.Errorf("当前系统不支持实例内存硬限制")
	}
	return nil
}

func applyBrowserProcessMemoryLimit(_ *exec.Cmd, memoryLimitMB int) (func(), error) {
	return nil, validateBrowserProcessMemoryLimit(memoryLimitMB)
}
