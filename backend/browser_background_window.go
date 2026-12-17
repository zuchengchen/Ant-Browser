package backend

import (
	"context"
	"slices"
	"time"
)

const (
	compactTaskMaxHeight        = 160
	backgroundWindowSizeArg     = "--window-size=1,1"
	backgroundWindowPositionArg = "--window-position=-20000,-20000"
)

func usesCompactTaskWindow(args []string) bool {
	return slices.Contains(args, "--no-startup-window") &&
		slices.Contains(args, backgroundWindowSizeArg) && slices.Contains(args, backgroundWindowPositionArg)
}

// Chromium's X11 window may be mapped briefly before it is minimized. Only
// explicit viewing should expand a window that used the compact startup size.
func restoreCompactTaskWindow(ctx context.Context, browser gptSessionCall, targetID string) error {
	tick := time.NewTicker(40 * time.Millisecond)
	defer tick.Stop()
	for {
		result, err := browser("Browser.getWindowForTarget", map[string]any{"targetId": targetID})
		if err != nil {
			return err
		}
		bounds, _ := result["bounds"].(map[string]any)
		if bounds["windowState"] != "minimized" {
			height, _ := bounds["height"].(float64)
			if bounds["windowState"] != "normal" || height <= 0 || height >= compactTaskMaxHeight || result["windowId"] == nil {
				return nil
			}
			_, err := browser("Browser.setWindowBounds", map[string]any{"windowId": result["windowId"],
				"bounds": map[string]any{"left": 40, "top": 40, "width": 1024, "height": 720}})
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-tick.C:
		}
	}
}

func revealMinimizedTaskWindow(ctx context.Context, port int) bool {
	pages, err := keyPouchPageIDs(ctx, port)
	if err != nil {
		return false
	}
	call := func(method string, params map[string]any) (map[string]any, error) {
		return cdpBrowserCallResult(port, method, params)
	}
	for _, id := range pages {
		params := map[string]any{"targetId": id}
		info, err := call("Browser.getWindowForTarget", params)
		if err != nil {
			continue
		}
		bounds, _ := info["bounds"].(map[string]any)
		if bounds["windowState"] != "minimized" {
			continue
		}
		if _, err := call("Target.activateTarget", params); err != nil {
			return false
		}
		return restoreCompactTaskWindow(ctx, call, id) == nil
	}
	return false
}
