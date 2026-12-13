//go:build !windows
// +build !windows

package backend

import (
	"bufio"
	"bytes"
	"context"
	"fmt"
	"io"
	"math"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
	"time"
)

func findBrowserUserDataProcessesOS(userDataDir string) ([]browserUserDataProcess, error) {
	targetDir := normalizeProcessUserDataDir(userDataDir)
	if targetDir == "" {
		return nil, nil
	}

	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	result := make([]browserUserDataProcess, 0)
	err := forEachBrowserProcess(ctx, func(pid int, commandLine string) {
		args := splitProcessCommandLine(commandLine)
		if normalizeProcessUserDataDir(processCommandLineFlagValue(args, "--user-data-dir")) == targetDir {
			result = append(result, browserUserDataProcess{
				PID:         pid,
				DebugPort:   parseRemoteDebuggingPort(commandLine),
				CommandLine: commandLine,
			})
		}
	})
	if ctx.Err() == context.DeadlineExceeded {
		return nil, fmt.Errorf("查询浏览器进程超时")
	}
	if err != nil {
		return nil, fmt.Errorf("查询浏览器进程失败: %w", err)
	}
	return result, nil
}

func forEachBrowserProcess(ctx context.Context, visit func(int, string)) error {
	cmd := exec.CommandContext(ctx, "ps", "-axo", "pid=,command=")
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	if err := scanBrowserProcessList(stdout, visit); err != nil {
		_ = stdout.Close()
		_ = cmd.Wait()
		return err
	}
	return cmd.Wait()
}

// Stream ps output so parallel launches do not each retain a copy of every
// process command line. Some commands are longer than Scanner's 64 KiB default.
func scanBrowserProcessList(r io.Reader, visit func(int, string)) error {
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 16*1024), math.MaxInt)
	for scanner.Scan() {
		if !bytes.Contains(scanner.Bytes(), []byte("--user-data-dir")) {
			continue
		}
		if pid, commandLine, ok := parseProcessListLine(scanner.Text()); ok {
			visit(pid, commandLine)
		}
	}
	return scanner.Err()
}

func terminateBrowserUserDataProcessOS(pid int, timeout time.Duration) error {
	if pid <= 0 {
		return nil
	}
	process, err := os.FindProcess(pid)
	if err != nil {
		return err
	}
	if err := process.Kill(); err != nil {
		if isProcessAlreadyFinished(err) {
			return nil
		}
		return err
	}

	if timeout <= 0 {
		timeout = 5 * time.Second
	}
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if err := process.Signal(syscall.Signal(0)); err != nil {
			return nil
		}
		time.Sleep(50 * time.Millisecond)
	}
	if err := process.Signal(syscall.Signal(0)); err != nil {
		return nil
	}
	return fmt.Errorf("进程 %d 在 %s 内仍未退出", pid, timeout)
}

func parseProcessListLine(line string) (int, string, bool) {
	line = strings.TrimSpace(line)
	if line == "" {
		return 0, "", false
	}
	index := 0
	for index < len(line) && line[index] >= '0' && line[index] <= '9' {
		index++
	}
	if index == 0 || index == len(line) {
		return 0, "", false
	}
	pid, err := strconv.Atoi(line[:index])
	if err != nil || pid <= 0 {
		return 0, "", false
	}
	commandLine := strings.TrimSpace(line[index:])
	if commandLine == "" {
		return 0, "", false
	}
	return pid, commandLine, true
}
