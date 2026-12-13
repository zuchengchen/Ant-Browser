//go:build !windows
// +build !windows

package backend

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"testing/iotest"
)

func TestBrowserProcessListMatchesUserDataDir(t *testing.T) {
	target := "/tmp/ant-browser/profile one"
	dir := t.TempDir()
	t.Setenv("PATH", dir)
	script := `#!/bin/sh
printf '%s\n' '  91000001 /usr/bin/chrome --user-data-dir="/tmp/ant-browser/profile one" --remote-debugging-port=9222'
printf '%s\n' '  91000002 /usr/bin/chrome --user-data-dir=/tmp/ant-browser/other --remote-debugging-port=9223'
printf '%s\n' '  91000003 /usr/bin/chrome --user-data-dir "/tmp/ant-browser/profile one" --type=renderer'
`
	ps := filepath.Join(dir, "ps")
	if err := os.WriteFile(ps, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}

	processes, err := findBrowserUserDataProcessesOS(target)
	if err != nil {
		t.Fatal(err)
	}
	if len(processes) != 2 {
		t.Fatalf("matched processes = %#v, want two entries", processes)
	}
	if processes[0].PID != 91000001 || processes[0].DebugPort != 9222 {
		t.Fatalf("unexpected first process = %#v", processes[0])
	}
	if processes[1].PID != 91000003 {
		t.Fatalf("unexpected renderer = %#v", processes[1])
	}
	dirs, err := keyPouchRunningDirs(context.Background())
	if err != nil || len(dirs) != 2 || dirs[target].PID != 91000001 {
		t.Fatalf("running browsers = %#v, err = %v", dirs, err)
	}
	if err := os.WriteFile(ps, []byte(script+"exit 1\n"), 0700); err != nil {
		t.Fatal(err)
	}
	if dirs, err := keyPouchRunningDirs(context.Background()); err == nil || dirs != nil {
		t.Fatalf("failed ps returned partial results: %#v, %v", dirs, err)
	}
}

func TestBrowserProcessListStreamsLongLines(t *testing.T) {
	input := "invalid --user-data-dir=x\n1 unrelated\n2 chrome " + strings.Repeat("x", 100000) +
		" --user-data-dir=/first\n3 chrome --user-data-dir=/last"
	var pids []int
	visit := func(pid int, _ string) { pids = append(pids, pid) }
	if err := scanBrowserProcessList(strings.NewReader(input), visit); err != nil || !slices.Equal(pids, []int{2, 3}) {
		t.Fatalf("pids = %v, err = %v", pids, err)
	}
	if err := scanBrowserProcessList(iotest.ErrReader(io.ErrUnexpectedEOF), visit); !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatalf("unexpected scan error: %v", err)
	}
}

func TestParseProcessListLineRejectsInvalidRows(t *testing.T) {
	for _, input := range []string{"", "PID COMMAND", "abc /usr/bin/chrome", "101"} {
		if pid, commandLine, ok := parseProcessListLine(input); ok || pid != 0 || commandLine != "" {
			t.Fatalf("parseProcessListLine(%q) = (%d, %q, %t), want invalid", input, pid, commandLine, ok)
		}
	}
}
