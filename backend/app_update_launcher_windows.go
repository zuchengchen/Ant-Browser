//go:build windows

package backend

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"syscall"
	"time"
)

const updateWaiterLogName = "install-waiter.log"

func (a *App) launchUpdateWaiter(pending UpdatePendingInfo) error {
	dir := a.updateDataPath("updates")
	relaunchPath, err := os.Executable()
	if err != nil {
		return fmt.Errorf("无法确定当前应用的安装位置: %w", err)
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	scriptPath := filepath.Join(dir, fmt.Sprintf("wait-install-%d.ps1", os.Getpid()))
	logPath := filepath.Join(dir, updateWaiterLogName)
	if err := os.Remove(logPath); err != nil && !os.IsNotExist(err) {
		return fmt.Errorf("无法重置安装等待日志: %w", err)
	}

	// 此标记只属于本次启动，其他进程留下的日志不能通过就绪检查。
	readyPath := filepath.Join(dir, fmt.Sprintf("wait-install-%d.ready", os.Getpid()))
	if err := os.Remove(readyPath); err != nil && !os.IsNotExist(err) {
		return fmt.Errorf("无法重置安装等待状态: %w", err)
	}
	defer os.Remove(readyPath)

	script := `param([int]$TargetPid, [string]$Installer, [string]$RelaunchPath, [string]$ReadyPath)
$ErrorActionPreference = 'Continue'
$logPath = Join-Path $PSScriptRoot 'install-waiter.log'
function Write-Log([string]$Message) {
    "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $Message" | Out-File -LiteralPath $logPath -Append -Encoding utf8
}
Write-Log "waiter started: pid=$TargetPid installer=$Installer relaunch=$RelaunchPath"
try {
    [IO.File]::WriteAllText($ReadyPath, 'ready')
} catch {
    Write-Log "cannot mark waiter ready: $($_.Exception.Message)"
    exit 1
}
$deadline = (Get-Date).AddMinutes(30)
while ((Get-Process -Id $TargetPid -ErrorAction SilentlyContinue) -and ((Get-Date) -lt $deadline)) {
    Start-Sleep -Milliseconds 400
}
if (Get-Process -Id $TargetPid -ErrorAction SilentlyContinue) {
    Write-Log "application still running after 30 minutes"
    Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue
    exit 1
}
if (-not (Test-Path -LiteralPath $Installer)) {
    Write-Log "installer missing: $Installer"
    exit 1
}
$before = $null
if ($RelaunchPath -and (Test-Path -LiteralPath $RelaunchPath)) {
    $before = (Get-Item -LiteralPath $RelaunchPath).LastWriteTimeUtc
}

function Get-InstallLocation([Microsoft.Win32.RegistryHive]$Hive) {
    $root = [Microsoft.Win32.RegistryKey]::OpenBaseKey($Hive, 'Registry32')
    try {
        $key = $root.OpenSubKey('Software\Microsoft\Windows\CurrentVersion\Uninstall\AntBrowser')
        if ($null -ne $key) {
            try { return $key.GetValue('InstallLocation') } finally { $key.Dispose() }
        }
    } finally { $root.Dispose() }
}
$machineDir = Get-InstallLocation 'LocalMachine'
if (-not $machineDir -and $env:ProgramW6432) {
    $legacyDir = Join-Path $env:ProgramW6432 'Ant Browser'
    if (Test-Path -LiteralPath (Join-Path $legacyDir 'data\app.db')) { $machineDir = $legacyDir }
}
$installDir = $machineDir
if (-not $installDir) { $installDir = Get-InstallLocation 'CurrentUser' }

# 确保静默安装的目标就是当前安装，便携版或目录不匹配时由用户确认安装位置。
$canInstallSilently = $installDir -and $RelaunchPath -and
    [IO.Path]::GetFullPath((Join-Path $installDir 'ant-chrome.exe')) -eq [IO.Path]::GetFullPath($RelaunchPath)
$silentOk = $false
$installStuck = $false
if ($canInstallSilently) {
    try {
        $installArgs = @{ FilePath = $Installer; ArgumentList = '/S'; PassThru = $true; ErrorAction = 'Stop' }
        if ($machineDir) { $installArgs.Verb = 'RunAs' }
        $proc = Start-Process @installArgs
        if (-not $proc.WaitForExit(180000)) {
            Write-Log "silent install still running after 180s, leaving it to the user"
            $installStuck = $true
        } else {
            Write-Log "silent install finished exit=$($proc.ExitCode)"
            $silentOk = $proc.ExitCode -eq 0
        }
    } catch {
        Write-Log "silent install failed: $($_.Exception.Message)"
    }
}

$after = $null
if ($RelaunchPath -and (Test-Path -LiteralPath $RelaunchPath)) {
    $after = (Get-Item -LiteralPath $RelaunchPath).LastWriteTimeUtc
}
if ($silentOk -and (-not $after -or ($before -and ($before -eq $after)))) {
    Write-Log 'silent install left executable unchanged, falling back to interactive installer'
    $silentOk = $false
}

if (-not $silentOk -and -not $installStuck) {
    # 静默失败时退回可见安装向导，避免用户什么都没看到。
    try {
        Start-Process -FilePath $Installer -ErrorAction Stop
        Write-Log 'interactive installer launched'
    } catch {
        Write-Log "interactive installer failed: $($_.Exception.Message)"
    }
    Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue
    exit 1
}
if ($installStuck) {
    # 已有安装实例在运行，不再启动第二个，避免重复安装。
    Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue
    exit 1
}

if ($RelaunchPath -and (Test-Path -LiteralPath $RelaunchPath)) {
    try {
        Start-Process -FilePath $RelaunchPath -WorkingDirectory (Split-Path -Parent $RelaunchPath) -ErrorAction Stop
        Write-Log "application relaunched: $RelaunchPath"
    } catch {
        Write-Log "relaunch failed: $($_.Exception.Message)"
    }
}
Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue
exit 0
`
	if err := os.WriteFile(scriptPath, []byte(script), 0o600); err != nil {
		return err
	}

	cmd := exec.Command(
		"powershell.exe",
		"-NoProfile",
		"-WindowStyle", "Hidden",
		"-ExecutionPolicy", "Bypass",
		"-File", scriptPath,
		strconv.Itoa(pending.PID),
		pending.InstallerPath,
		relaunchPath,
		readyPath,
	)
	// 不能用 DETACHED_PROCESS：该标志下 powershell.exe 会立即退出，等待脚本根本不执行。
	// CREATE_NO_WINDOW 保证无窗口，CREATE_NEW_PROCESS_GROUP 让脚本在应用退出后继续存活。
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: createNoWindow | syscall.CREATE_NEW_PROCESS_GROUP}
	if err := cmd.Start(); err != nil {
		_ = os.Remove(scriptPath)
		return fmt.Errorf("启动更新等待脚本失败: %w", err)
	}
	// 等待本次脚本确认启动，再允许应用退出。
	if err := waitUpdateWaiterReady(readyPath, cmd, 3*time.Second); err != nil {
		_ = os.Remove(scriptPath)
		return err
	}
	_ = cmd.Process.Release()
	return nil
}

func waitUpdateWaiterReady(readyPath string, cmd *exec.Cmd, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	for {
		if data, err := os.ReadFile(readyPath); err == nil && string(data) == "ready" {
			return nil
		}
		if time.Now().After(deadline) {
			if cmd.Process != nil {
				_ = cmd.Process.Kill()
				_ = cmd.Wait()
			}
			return fmt.Errorf("安装等待脚本没有启动，已取消退出安装；请重试或手动运行安装包")
		}
		time.Sleep(100 * time.Millisecond)
	}
}
