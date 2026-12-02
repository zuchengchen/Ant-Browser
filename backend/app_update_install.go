package backend

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"ant-chrome/backend/internal/logger"
)

const (
	updateProgressEvent  = "app:update:progress"
	updatePendingEvent   = "app:update:pending"
	updateCheckedEvent   = "app:update:checked"
	updatePendingFile    = "update-pending.json"
	downloadedUpdateFile = "downloaded-update.json"
)

// UpdateProgress 是更新下载/安装进度事件的数据。
type UpdateProgress struct {
	Phase    string `json:"phase"`
	Progress int    `json:"progress"`
	Message  string `json:"message"`
}

// UpdatePendingInfo 记录“已下载、等待退出后安装”的状态。
type UpdatePendingInfo struct {
	Version       string `json:"version"`
	InstallerPath string `json:"installerPath"`
	PID           int    `json:"pid"`
	CreatedAt     string `json:"createdAt"`
	// Missing 表示安装包已不存在（被删除或移动），前端据此显示明确失败提示，而不是静默隐藏。
	Missing bool   `json:"missing"`
	SHA256  string `json:"sha256,omitempty"`
}

type downloadedUpdateInfo struct {
	Version   string `json:"version"`
	AssetName string `json:"assetName"`
	SHA256    string `json:"sha256,omitempty"`
}

// AppDownloadedUpdate 描述已下载、尚未安装的更新包，供重启后继续安装。
type AppDownloadedUpdate struct {
	Version       string `json:"version"`
	AssetName     string `json:"assetName"`
	InstallerPath string `json:"installerPath"`
}

func (a *App) downloadedUpdatePath() string {
	return a.updateDataPath("updates", downloadedUpdateFile)
}

func (a *App) saveDownloadedUpdate(info downloadedUpdateInfo) error {
	return writeUpdateState(a.downloadedUpdatePath(), info)
}

func (a *App) loadDownloadedUpdate() *downloadedUpdateInfo {
	data, err := os.ReadFile(a.downloadedUpdatePath())
	if err != nil {
		return nil
	}
	var info downloadedUpdateInfo
	if err := json.Unmarshal(data, &info); err != nil {
		return nil
	}
	if !safeUpdatePathComponent(info.Version) || !safeUpdatePathComponent(info.AssetName) {
		return nil
	}
	return &info
}

// GetDownloadedAppUpdate 返回本地已下载、待安装的更新包，供重启后继续安装。
// 更新功能已关闭、版本已安装或安装包已丢失时返回 nil：这几种情况都无需再提示安装。
func (a *App) GetDownloadedAppUpdate() *AppDownloadedUpdate {
	if !a.updateEnabled() {
		return nil
	}
	downloaded := a.loadDownloadedUpdate()
	if downloaded == nil {
		return nil
	}
	if comparison, err := compareCurrentToRelease(a.appVersion(), downloaded.Version); err != nil || comparison >= 0 {
		return nil
	}
	installerPath := a.updateDataPath("updates", downloaded.Version, downloaded.AssetName)
	if !regularUpdateFile(installerPath) {
		return nil
	}
	return &AppDownloadedUpdate{
		Version:       downloaded.Version,
		AssetName:     downloaded.AssetName,
		InstallerPath: installerPath,
	}
}

// OpenUpdatePackageLocation 在系统文件管理器中定位已下载的更新包，方便用户直接运行。
func (a *App) OpenUpdatePackageLocation() error {
	downloaded := a.loadDownloadedUpdate()
	if downloaded == nil {
		return fmt.Errorf("没有已下载的更新包")
	}
	installerPath := a.updateDataPath("updates", downloaded.Version, downloaded.AssetName)
	if !regularUpdateFile(installerPath) {
		return fmt.Errorf("更新包不存在，请重新下载")
	}
	return revealFileInFileManager(installerPath)
}

// ClearDownloadedAppUpdate 丢弃已下载待安装的更新包，同时清掉安装文件避免占用磁盘。
func (a *App) ClearDownloadedAppUpdate() error {
	a.updateMu.Lock()
	defer a.updateMu.Unlock()
	if err := a.checkUpdateIdle(); err != nil {
		return err
	}
	downloaded := a.loadDownloadedUpdate()
	if downloaded != nil {
		installerPath := a.updateDataPath("updates", downloaded.Version, downloaded.AssetName)
		if err := os.Remove(installerPath); err != nil && !os.IsNotExist(err) {
			return err
		}
		_ = os.Remove(filepath.Dir(installerPath))
	}
	if err := os.Remove(a.downloadedUpdatePath()); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}

func regularUpdateFile(path string) bool {
	stat, err := os.Lstat(path)
	return err == nil && stat.Mode().IsRegular()
}

// 调用方需持有 updateMu。
func (a *App) checkUpdateIdle() error {
	if a.updateDownloading {
		return fmt.Errorf("更新包正在下载")
	}
	if pending := a.GetPendingAppUpdate(); pending != nil && !pending.Missing && pending.PID == os.Getpid() {
		return fmt.Errorf("已安排退出后安装")
	}
	return nil
}

func updateAssetKey() string {
	return runtime.GOOS + "-" + runtime.GOARCH
}

func (a *App) updateDataPath(parts ...string) string {
	root := "data"
	if a != nil && a.config != nil && strings.TrimSpace(a.config.Browser.UserDataRoot) != "" {
		root = strings.TrimSpace(a.config.Browser.UserDataRoot)
	}
	segments := append([]string{root}, parts...)
	return a.resolveAppPath(filepath.Join(segments...))
}

func (a *App) emitUpdateProgress(ctx context.Context, phase string, progress int, message string) {
	payload := UpdateProgress{Phase: phase, Progress: progress, Message: message}
	a.emitRuntimeEventWithContext(ctx, updateProgressEvent, payload)
}

func (a *App) updateAsset(ctx context.Context, version string, assetKey string, preferences AppUpdatePreferences) (AppUpdateAsset, string, error) {
	assetKey = strings.TrimSpace(assetKey)
	if assetKey == "" {
		assetKey = updateAssetKey()
	}
	info := a.checkAppUpdateFromReleases(ctx, preferences, version, a.updateReleasesListURL())
	if !info.OK {
		return AppUpdateAsset{}, "", fmt.Errorf("获取更新信息失败: %s", info.Error)
	}
	if !info.UpdateAvailable {
		return AppUpdateAsset{}, "", fmt.Errorf("当前已是最新版本")
	}
	asset, ok := info.Assets[assetKey]
	if !ok && info.DownloadError != "" {
		return AppUpdateAsset{}, "", fmt.Errorf("%s", info.DownloadError)
	}
	if !ok {
		return AppUpdateAsset{}, "", fmt.Errorf("没有适用于 %s 的更新包，请前往发布页手动下载", assetKey)
	}
	return asset, info.LatestVersion, nil
}

// DownloadAppUpdate 使用配置里的代理后台下载更新包。
func (a *App) DownloadAppUpdate(version string, assetKey string) error {
	return a.downloadAppUpdate(version, assetKey, a.GetAppUpdatePreferences())
}

// DownloadAppUpdateWithProxy 允许前端临时指定代理下载更新包，不写入配置。
func (a *App) DownloadAppUpdateWithProxy(version string, assetKey string, proxyConfig string) error {
	return a.DownloadAppUpdateWithChannel(version, assetKey, proxyConfig, "", UpdateChannelStable)
}

// DownloadAppUpdateWithProxySelection 允许前端指定代理地址或代理池节点 ID 下载更新包。
func (a *App) DownloadAppUpdateWithProxySelection(version string, assetKey string, proxyConfig string, proxyID string) error {
	return a.DownloadAppUpdateWithChannel(version, assetKey, proxyConfig, proxyID, UpdateChannelStable)
}

// DownloadAppUpdateWithChannel 允许前端同时指定更新通道（正式 / 预览）。
func (a *App) DownloadAppUpdateWithChannel(version string, assetKey string, proxyConfig string, proxyID string, channel string) error {
	return a.downloadAppUpdate(version, assetKey, AppUpdatePreferences{ProxyConfig: proxyConfig, ProxyID: proxyID, Channel: channel})
}

func (a *App) downloadAppUpdate(version string, assetKey string, preferences AppUpdatePreferences) error {
	if !a.updateEnabled() {
		return fmt.Errorf("更新检查已关闭")
	}
	a.updateMu.Lock()
	if err := a.checkUpdateIdle(); err != nil {
		a.updateMu.Unlock()
		return err
	}
	a.updateDownloading = true
	a.updateMu.Unlock()
	reset := func() {
		a.updateMu.Lock()
		a.updateDownloading = false
		a.updateMu.Unlock()
	}

	ctx, done, err := a.beginBackgroundTask()
	if err != nil {
		reset()
		return err
	}
	asset, version, err := a.updateAsset(ctx, version, assetKey, preferences)
	if err != nil {
		reset()
		done()
		return err
	}
	go func() {
		defer done()
		client, release, err := a.updateHTTPClientForSelection(ctx, updateDownloadTimeout, preferences.ProxyConfig, preferences.ProxyID)
		if err != nil {
			reset()
			a.emitUpdateProgress(ctx, "error", 0, err.Error())
			return
		}
		log := logger.New("AppUpdate")
		emit := func(phase string, progress int, message string) {
			if phase != "done" {
				a.emitUpdateProgress(ctx, phase, progress, message)
			}
		}
		log.Info("开始下载应用更新", logger.F("version", version), logger.F("asset", asset.Name))
		err = a.downloadUpdatePackage(ctx, version, asset, client, emit)
		release()
		reset()
		if err != nil {
			a.emitUpdateProgress(ctx, "error", 0, err.Error())
			return
		}
		a.emitUpdateProgress(ctx, "done", 100, "更新包已就绪，可以退出并安装")
		log.Info("应用更新包已下载", logger.F("version", version), logger.F("path", a.updateDataPath("updates", version, asset.Name)))
	}()
	return nil
}

// downloadUpdatePackage 下载安装包并做 SHA256 校验与落盘；返回的错误文本直接展示给用户。
func (a *App) downloadUpdatePackage(ctx context.Context, version string, asset AppUpdateAsset, client *http.Client, emit func(phase string, progress int, message string)) error {
	if !safeUpdatePathComponent(version) || !safeUpdatePathComponent(asset.Name) {
		return fmt.Errorf("更新包名称或版本无效")
	}
	emit("resolving", 5, "准备下载更新包")

	targetDir := a.updateDataPath("updates", version)
	if err := os.MkdirAll(targetDir, 0o755); err != nil {
		return fmt.Errorf("创建更新目录失败: %s", err.Error())
	}
	targetPath := filepath.Join(targetDir, asset.Name)
	tempPath := targetPath + ".part"
	// 下载或校验中途失败时不留下半成品；成功 rename 后该路径已不存在，删除是空操作。
	defer func() { _ = os.Remove(tempPath) }()
	out, err := os.Create(tempPath)
	if err != nil {
		return fmt.Errorf("创建临时文件失败: %s", err.Error())
	}
	defer out.Close()

	request, err := http.NewRequestWithContext(ctx, http.MethodGet, asset.URL, nil)
	if err != nil {
		return fmt.Errorf("更新包下载地址无效")
	}
	request.Header.Set("User-Agent", "Ant-Browser-Updater/"+a.appVersion())
	response, err := client.Do(request)
	if err != nil {
		return updateNetworkError("下载更新包失败", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("下载更新包失败: HTTP %d", response.StatusCode)
	}

	total := response.ContentLength
	var written int64
	buffer := make([]byte, 128*1024)
	lastPercent := -1
	for {
		readCount, readErr := response.Body.Read(buffer)
		if readCount > 0 {
			count, writeErr := out.Write(buffer[:readCount])
			written += int64(count)
			if writeErr != nil {
				return fmt.Errorf("写入更新包失败: %s", writeErr.Error())
			}
			if total > 0 {
				percent := 5 + int(written*70/total)
				if percent != lastPercent {
					lastPercent = percent
					emit("downloading", percent, fmt.Sprintf("下载中 %d%%", percent))
				}
			}
		}
		if readErr != nil {
			if readErr != io.EOF {
				return updateNetworkError("读取更新包失败", readErr)
			}
			break
		}
	}
	if written == 0 || (total >= 0 && written != total) {
		return fmt.Errorf("更新包下载不完整")
	}
	if err := out.Sync(); err != nil {
		return fmt.Errorf("写入更新包失败: %s", err.Error())
	}
	if err := out.Close(); err != nil {
		return fmt.Errorf("关闭更新包失败: %s", err.Error())
	}

	emit("verifying", 80, "校验更新包")
	verifiedSHA256 := ""
	if a.config.Update.VerifySHA256() {
		if !validUpdateSHA256(asset.SHA256) {
			return fmt.Errorf("更新包的 SHA256 无效或缺失")
		}
		verifiedSHA256 = strings.TrimSpace(asset.SHA256)
		if err := verifyUpdatePackage(tempPath, verifiedSHA256); err != nil {
			return err
		}
	}
	// 公共标签只发布一次。复用已记录的同版本包，不覆盖旧记录指向的文件。
	previous := a.loadDownloadedUpdate()
	reuse := previous != nil && previous.Version == version && previous.AssetName == asset.Name && regularUpdateFile(targetPath)
	if reuse {
		if verifiedSHA256 != "" {
			if err := verifyUpdatePackage(targetPath, verifiedSHA256); err != nil {
				return fmt.Errorf("现有更新包已变化，请清除已下载的安装包后重试: %w", err)
			}
		}
	} else if err := os.Rename(tempPath, targetPath); err != nil {
		return fmt.Errorf("保存更新包失败: %w", err)
	}
	if err := a.saveDownloadedUpdate(downloadedUpdateInfo{Version: version, AssetName: asset.Name, SHA256: verifiedSHA256}); err != nil {
		if !reuse {
			_ = os.Remove(targetPath)
		}
		return fmt.Errorf("记录更新包信息失败: %w", err)
	}
	emit("done", 100, "更新包已就绪，可以退出并安装")
	return nil
}

func verifyUpdatePackage(path, expected string) error {
	sum, err := sha256File(path)
	if err != nil {
		return fmt.Errorf("校验更新包失败: %w", err)
	}
	if !strings.EqualFold(sum, expected) {
		return fmt.Errorf("校验更新包失败：SHA256 不匹配，请重新下载")
	}
	return nil
}

func sha256File(path string) (string, error) {
	file, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer file.Close()
	hash := sha256.New()
	if _, err := io.Copy(hash, file); err != nil {
		return "", err
	}
	return hex.EncodeToString(hash.Sum(nil)), nil
}

// GetPendingAppUpdate 返回上次未完成的安装任务，供启动时提示。
// 该标记对应的版本已经装上时视为过期记录直接忽略；安装包丢失时仍返回状态并标记 Missing，
// 让前端给出“安装包已丢失，请重新下载”的明确提示，而不是静默隐藏。
func (a *App) GetPendingAppUpdate() *UpdatePendingInfo {
	if !a.updateEnabled() {
		return nil
	}
	path := a.updateDataPath(updatePendingFile)
	data, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	var pending UpdatePendingInfo
	if err := json.Unmarshal(data, &pending); err != nil || strings.TrimSpace(pending.InstallerPath) == "" {
		return nil
	}
	if comparison, compareErr := compareCurrentToRelease(a.appVersion(), pending.Version); compareErr != nil || comparison >= 0 {
		return nil
	}
	pending.Missing = !regularUpdateFile(pending.InstallerPath)
	return &pending
}

// ClearPendingAppUpdate 清除未完成的安装标记。
func (a *App) ClearPendingAppUpdate() error {
	a.updateMu.Lock()
	defer a.updateMu.Unlock()
	if err := a.checkUpdateIdle(); err != nil {
		return err
	}
	err := os.Remove(a.updateDataPath(updatePendingFile))
	if os.IsNotExist(err) {
		return nil
	}
	return err
}

// startupInitAutoUpdateCheck 启动后延迟做首次检查，然后按配置间隔检查并通知前端。
func (a *App) startupInitAutoUpdateCheck() {
	if !a.updateEnabled() || !a.config.Update.ShouldAutoCheck() {
		return
	}
	_ = a.startBackgroundTask(func(ctx context.Context) {
		interval := time.Duration(a.config.Update.IntervalHours()) * time.Hour
		a.runScheduledAppUpdateChecks(ctx, 2*time.Minute, interval, a.updateReleasesListURL(), func(info AppUpdateInfo) {
			if info.OK {
				a.emitRuntimeEventWithContext(ctx, updateCheckedEvent, info)
				if info.UpdateAvailable {
					a.emitRuntimeEventWithContext(ctx, "app:update:available", info)
				}
			} else {
				logger.New("AppUpdate").Warn("自动检查更新失败", logger.F("error", info.Error))
			}
		})
	})
}

func (a *App) runScheduledAppUpdateChecks(ctx context.Context, initialDelay, interval time.Duration, listURL string, onChecked func(AppUpdateInfo)) {
	timer := time.NewTimer(initialDelay)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
		}
		info := a.checkSavedAppUpdate(ctx, listURL)
		if ctx.Err() != nil {
			return
		}
		onChecked(info)
		timer.Reset(interval)
	}
}

// NotifyPendingAppUpdate 供启动流程调用，把未完成的安装提示发给前端。
func (a *App) NotifyPendingAppUpdate() {
	pending := a.GetPendingAppUpdate()
	if pending == nil {
		return
	}
	a.emitRuntimeEvent(updatePendingEvent, pending)
}

// ApplyAppUpdate 写入安装标记并拉起脱离主进程的等待脚本；调用方随后退出应用。
func (a *App) ApplyAppUpdate(version string, assetKey string) error {
	if !a.updateEnabled() {
		return fmt.Errorf("更新检查已关闭")
	}
	a.updateMu.Lock()
	defer a.updateMu.Unlock()
	if a.updateDownloading {
		return fmt.Errorf("更新包正在下载")
	}
	downloaded := a.loadDownloadedUpdate()
	if downloaded == nil {
		return fmt.Errorf("没有已下载的更新包，请先下载")
	}
	if requested := strings.TrimSpace(version); requested != "" &&
		normalizeUpdateVersion(requested) != normalizeUpdateVersion(downloaded.Version) {
		return fmt.Errorf("更新包版本与待安装版本不一致")
	}
	installerPath := a.updateDataPath("updates", downloaded.Version, downloaded.AssetName)
	if !regularUpdateFile(installerPath) {
		return fmt.Errorf("更新包不存在，请先下载: %s", installerPath)
	}
	if comparison, err := compareCurrentToRelease(a.appVersion(), downloaded.Version); err != nil || comparison >= 0 {
		return fmt.Errorf("待安装包的版本必须高于当前版本")
	}

	pending := UpdatePendingInfo{
		Version:       downloaded.Version,
		InstallerPath: installerPath,
		PID:           os.Getpid(),
		CreatedAt:     time.Now().Format(time.RFC3339),
		SHA256:        downloaded.SHA256,
	}
	return a.scheduleUpdateInstallation(pending, a.GetPendingAppUpdate(), a.launchUpdateWaiter)
}

// ApplyPendingAppUpdate 复用上次已下载的安装包，只读本地标记、不联网。
// 用于应用重启后“重新打开安装”，把等待 PID 更新为当前进程，避免旧 PID 已消失导致提前启动。
func (a *App) ApplyPendingAppUpdate() error {
	if !a.updateEnabled() {
		return fmt.Errorf("更新检查已关闭")
	}
	a.updateMu.Lock()
	defer a.updateMu.Unlock()
	if a.updateDownloading {
		return fmt.Errorf("更新包正在下载")
	}
	pending := a.GetPendingAppUpdate()
	if pending == nil {
		return fmt.Errorf("没有待安装的更新包")
	}
	if pending.Missing {
		return fmt.Errorf("待安装更新包不存在")
	}
	next := *pending
	next.PID = os.Getpid()
	next.CreatedAt = time.Now().Format(time.RFC3339)
	return a.scheduleUpdateInstallation(next, pending, a.launchUpdateWaiter)
}

func (a *App) savePendingUpdate(pending UpdatePendingInfo) error {
	return writeUpdateState(a.updateDataPath(updatePendingFile), pending)
}

// 调用方需持有 updateMu。启动失败时保留可供再次尝试的记录。
func (a *App) scheduleUpdateInstallation(pending UpdatePendingInfo, previous *UpdatePendingInfo, launch func(UpdatePendingInfo) error) error {
	if previous != nil && !previous.Missing && previous.PID == pending.PID {
		if previous.InstallerPath != pending.InstallerPath {
			return fmt.Errorf("已安排退出后安装")
		}
		return nil
	}
	if pending.SHA256 != "" && a.config.Update.VerifySHA256() {
		if err := verifyUpdatePackage(pending.InstallerPath, pending.SHA256); err != nil {
			return err
		}
	}
	if err := a.savePendingUpdate(pending); err != nil {
		return err
	}
	if err := launch(pending); err != nil {
		pending.PID = 0
		if previous != nil {
			pending = *previous
		}
		if stateErr := a.savePendingUpdate(pending); stateErr != nil {
			// 不留下会让下次点击误以为已成功启动的当前 PID。
			_ = os.Remove(a.updateDataPath(updatePendingFile))
			return fmt.Errorf("%w；恢复待安装记录失败: %v", err, stateErr)
		}
		return err
	}
	logger.New("AppUpdate").Info("已安排退出后安装", logger.F("version", pending.Version), logger.F("path", pending.InstallerPath))
	return nil
}
