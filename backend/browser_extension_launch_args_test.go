package backend

import (
	"slices"
	"strings"
	"testing"
)

func TestBuildBrowserLaunchArgsLoadsExtensionsFromStartupFlags(t *testing.T) {
	paths := []string{`D:\data\extensions\aaa`, `D:\data\extensions\bbb`}
	args := buildBrowserLaunchArgs("profile-dir", 9222, "direct://", nil, nil, nil, paths, nil, false)

	want := "--load-extension=" + strings.Join(paths, ",")
	if !slices.Contains(args, want) {
		t.Fatalf("args = %#v, want %q", args, want)
	}
	if !slices.Contains(args, "--enable-unsafe-extension-debugging") {
		t.Fatalf("args = %#v, want --enable-unsafe-extension-debugging", args)
	}
	if !slices.Contains(args, "--disable-features=DisableLoadExtensionCommandLineSwitch") {
		t.Fatalf("args = %#v, want DisableLoadExtensionCommandLineSwitch", args)
	}
	// 不加 --disable-extensions-except，避免把实例里已有的其他插件一起禁用。
	for _, arg := range args {
		if strings.HasPrefix(arg, "--disable-extensions-except") {
			t.Fatalf("args = %#v, must not restrict other extensions", args)
		}
	}
}

func TestBuildBrowserLaunchArgsOmitsLoadExtensionWithoutPlugins(t *testing.T) {
	args := buildBrowserLaunchArgs("profile-dir", 9222, "direct://", nil, nil, nil, nil, nil, false)
	for _, arg := range args {
		if strings.HasPrefix(arg, "--load-extension") {
			t.Fatalf("args = %#v, must not load extensions when none are configured", args)
		}
	}
}

func TestBuildBrowserLaunchArgsMergesDisableLoadExtensionFeature(t *testing.T) {
	args := buildBrowserLaunchArgs("profile-dir", 9222, "", []string{"--disable-features=Translate"}, nil, nil, nil, nil, false)
	if !slices.Contains(args, "--disable-features=Translate,DisableLoadExtensionCommandLineSwitch") {
		t.Fatalf("args = %#v, want merged --disable-features", args)
	}
	var count int
	for _, arg := range args {
		if strings.HasPrefix(arg, "--disable-features=") {
			count++
		}
	}
	if count != 1 {
		t.Fatalf("disable-features flags = %d, want 1 in %#v", count, args)
	}
}
