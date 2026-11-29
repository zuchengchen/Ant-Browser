package backend

import (
	"net/url"
	"strings"
)

const (
	firstLaunchChatGPTURL = "https://chatgpt.com/"
	firstLaunchOutlookURL = "https://outlook.live.com/mail/"
)

func hasStartupOverrideArgs(groups ...[]string) bool {
	for _, args := range groups {
		for _, arg := range args {
			switch browserFingerprintArgKey(arg) {
			case "--app", "--app-id", "--no-startup-window":
				return true
			}
			if target, err := url.Parse(arg); err == nil && target.IsAbs() {
				return true
			}
		}
	}
	return false
}

func firstLaunchStartURLs(defaults []string) []string {
	chatGPTKey := strings.TrimSuffix(firstLaunchChatGPTURL, "/")
	outlookKey := strings.TrimSuffix(firstLaunchOutlookURL, "/")
	urls := make([]string, 0, len(defaults)+2)
	hasChatGPT := false
	for _, target := range defaults {
		key := strings.TrimSuffix(target, "/")
		switch {
		case strings.EqualFold(key, outlookKey):
			continue
		case strings.EqualFold(key, chatGPTKey):
			if !hasChatGPT {
				urls = append(urls, firstLaunchChatGPTURL, firstLaunchOutlookURL)
				hasChatGPT = true
			}
		default:
			urls = append(urls, target)
		}
	}
	if !hasChatGPT {
		urls = append(urls, firstLaunchChatGPTURL, firstLaunchOutlookURL)
	}
	return urls
}
