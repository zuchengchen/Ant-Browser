package backend

import (
	"ant-chrome/backend/internal/logger"
	"errors"
	"strings"
)

type managedLaunchArgSpec struct {
	prefix     string
	takesValue bool
}

var managedLaunchArgSpecs = []managedLaunchArgSpec{
	{prefix: "--user-data-dir", takesValue: true},
	{prefix: "--remote-debugging-port", takesValue: true},
	{prefix: "--remote-debugging-address", takesValue: true},
	{prefix: "--remote-debugging-pipe", takesValue: false},
	{prefix: "--proxy-server", takesValue: true},
	{prefix: "--load-extension", takesValue: true},
	{prefix: "--disable-extensions-except", takesValue: true},
	{prefix: "--restore-last-session", takesValue: false},
	{prefix: "--hide-crash-restore-bubble", takesValue: false},
}

func sanitizeManagedLaunchArgs(args []string) ([]string, []string) {
	if len(args) == 0 {
		return nil, nil
	}

	sanitized := make([]string, 0, len(args))
	removed := make([]string, 0, 4)

	for i := 0; i < len(args); i++ {
		arg := strings.TrimSpace(args[i])
		if arg == "" {
			continue
		}

		spec, matched := matchManagedLaunchArg(arg)
		if !matched {
			sanitized = append(sanitized, arg)
			continue
		}

		removed = appendUniqueString(removed, spec.prefix)
		if spec.takesValue && !strings.Contains(arg, "=") && i+1 < len(args) {
			next := strings.TrimSpace(args[i+1])
			if next != "" && !strings.HasPrefix(next, "-") {
				i++
			}
		}
	}

	return sanitized, removed
}

func matchManagedLaunchArg(arg string) (managedLaunchArgSpec, bool) {
	for _, spec := range managedLaunchArgSpecs {
		if strings.EqualFold(arg, spec.prefix) || strings.HasPrefix(strings.ToLower(arg), strings.ToLower(spec.prefix)+"=") {
			return spec, true
		}
	}
	return managedLaunchArgSpec{}, false
}

// A plugin start does not accept positional URLs or launch-mode options that
// bring a browser window forward. Profile settings remain on disk unchanged.
func backgroundBrowserArgs(args []string) ([]string, error) {
	flags := make([]string, 0, len(args))
	for _, arg := range args {
		if arg == "--" {
			break
		}
		if !strings.HasPrefix(arg, "-") {
			continue
		}
		name, _, _ := strings.Cut(strings.TrimLeft(strings.ToLower(arg), "-"), "=")
		switch name {
		case "guest", "incognito":
			return nil, errors.New("无法在访客或无痕模式冷启动插件任务，请先打开支持插件的实例")
		case "app", "app-id", "app-launch-url", "auto-open-devtools-for-tabs", "force-first-run",
			"kiosk", "make-default-browser", "new-window", "no-startup-window", "show-app-list",
			"start-fullscreen", "start-maximized", "start-minimized", "window-position", "window-size":
			continue
		}
		flags = append(flags, arg)
	}
	return flags, nil
}

func logManagedLaunchArgOverrides(log *logger.Logger, profileId string, source string, managedArgs []string) {
	if log == nil || len(managedArgs) == 0 {
		return
	}
	log.Warn("忽略由系统接管的浏览器启动参数",
		logger.F("profile_id", profileId),
		logger.F("source", source),
		logger.F("managed_args", managedArgs),
	)
}

func appendChromeDisableFeatureFlag(args []string, feature string) []string {
	if feature == "" {
		return args
	}
	for i, arg := range args {
		rest, ok := strings.CutPrefix(arg, "--disable-features=")
		if !ok {
			continue
		}
		for _, item := range strings.Split(rest, ",") {
			if item == feature {
				return args
			}
		}
		args[i] = arg + "," + feature
		return args
	}
	return append(args, "--disable-features="+feature)
}

func appendUniqueString(items []string, value string) []string {
	for _, item := range items {
		if strings.EqualFold(item, value) {
			return items
		}
	}
	return append(items, value)
}
