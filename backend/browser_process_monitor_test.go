package backend

import (
	"io"
	"strings"
	"testing"
)

func TestBrowserStderrTailBoundsAndEviction(t *testing.T) {
	tail := newTailTextBuffer(2, 7)
	tail.lines = make([]string, 0, 4)
	tail.Append("abc")
	storage := tail.lines
	tail.Append("def")
	if got := tail.String(); got != "abc\ndef" {
		t.Fatalf("tail at exact byte limit = %q", got)
	}
	tail.Append("g")
	if got := tail.String(); got != "def\ng" {
		t.Fatalf("line eviction = %q", got)
	}
	if storage[0] != "" {
		t.Fatal("backing slice retained an evicted log line")
	}
	tail.Append("long line")
	if got := tail.String(); got != "ng line" {
		t.Fatalf("oversized line tail = %q", got)
	}
}

func TestBrowserProcessMonitorDrainsLongStderr(t *testing.T) {
	const portLine = "DevTools listening on ws://127.0.0.1:9333/devtools/browser/test"
	long := strings.Repeat("x", 2<<20) + "end"
	for _, tc := range []struct {
		name, input, want string
	}{
		{"crlf", long + "\r\n" + portLine + "\r\nready\n", portLine + "\nready"},
		{"eof", portLine + "\n" + long, long[len(long)-browserStderrTailMaxBytes:]},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m := &browserProcessMonitor{
				stderr:     io.NopCloser(strings.NewReader(tc.input)),
				stderrTail: newTailTextBuffer(browserStderrTailMaxLines, browserStderrTailMaxBytes),
				stderrInit: make(chan struct{}),
				stderrDone: make(chan struct{}),
			}
			m.captureStderr()
			if port, ok := m.DebugPort(); !ok || port != 9333 {
				t.Fatalf("debug port = %d, ok=%v", port, ok)
			}
			if got := m.stderrTail.String(); got != tc.want {
				t.Fatalf("wrong stderr tail of length %d, want %d bytes", len(got), len(tc.want))
			}
		})
	}
}
