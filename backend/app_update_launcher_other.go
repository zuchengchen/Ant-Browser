//go:build !windows

package backend

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
)

func (a *App) launchUpdateWaiter(pending UpdatePendingInfo) error {
	dir := a.updateDataPath("updates")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	scriptPath := filepath.Join(dir, fmt.Sprintf("wait-install-%d.sh", os.Getpid()))
	opener := "xdg-open"
	if runtime.GOOS == "darwin" {
		opener = "open"
	}
	command, err := exec.LookPath(opener)
	if err != nil {
		return fmt.Errorf("找不到打开更新包的系统程序 %s，请手动安装: %w", opener, err)
	}
	script := `#!/bin/sh
trap 'rm -f "$0"' 0
waits=0
while kill -0 "$1" 2>/dev/null; do
    [ "$waits" -ge 3600 ] && exit 1
    sleep 0.5
    waits=$((waits + 1))
done
"$2" "$3"
`
	if err := os.WriteFile(scriptPath, []byte(script), 0o600); err != nil {
		return err
	}
	cmd := exec.Command("nohup", "sh", scriptPath, fmt.Sprint(pending.PID), command, pending.InstallerPath)
	if err := cmd.Start(); err != nil {
		_ = os.Remove(scriptPath)
		return fmt.Errorf("启动更新等待脚本失败: %w", err)
	}
	go func() { _ = cmd.Wait() }()
	return nil
}
