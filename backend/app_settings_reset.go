package backend

import (
	"ant-chrome/backend/internal/config"
	"ant-chrome/backend/internal/launchcode"
	"ant-chrome/backend/internal/logger"
	"errors"
	"fmt"
	"os"
	"time"
)

func (a *App) ResetManagedSettings() error {
	if a == nil {
		return fmt.Errorf("应用未初始化")
	}
	if a.config == nil {
		return fmt.Errorf("应用配置未初始化")
	}
	return a.resetManagedSettings()
}

func (a *App) resetManagedSettings() error {
	scheduler := a.backupScheduler
	if scheduler != nil {
		if err := scheduler.beginReset(); err != nil {
			return err
		}
		defer scheduler.endReset()
	}

	// A KeyPouch link may acquire maintenanceMu while opening a profile.
	a.keyPouchActionMu.Lock()
	defer a.keyPouchActionMu.Unlock()
	a.maintenanceMu.Lock()
	defer a.maintenanceMu.Unlock()

	defaults := config.DefaultConfig()
	previous := *a.config
	previousServerPort := 0
	if a.launchServer != nil {
		previousServerPort = a.launchServer.Port()
	}
	targetServerPort := defaults.LaunchServer.Port
	if a.launchServer != nil && previousServerPort != targetServerPort {
		if err := ensureLaunchServerPortAvailable(targetServerPort); err != nil {
			return fmt.Errorf("重置 LaunchServer 端口失败：%w", err)
		}
	}

	next := previous
	next.Automation = defaults.Automation
	next.Backup = defaults.Backup
	next.LaunchServer = defaults.LaunchServer
	next.Logging.Level = defaults.Logging.Level
	*a.config = next

	configPath := a.resolveAppPath("config.yaml")
	if err := a.config.Save(configPath); err != nil {
		*a.config = previous
		return fmt.Errorf("保存重置后的配置失败：%w", err)
	}

	if a.launchServer != nil {
		if previousServerPort != targetServerPort {
			if err := a.restartLaunchServer(targetServerPort); err != nil {
				*a.config = previous
				if rollbackErr := a.config.Save(configPath); rollbackErr != nil {
					return fmt.Errorf("重置 LaunchServer 失败：%w；恢复配置失败：%v", err, rollbackErr)
				}
				return fmt.Errorf("重置 LaunchServer 失败：%w", err)
			}
		} else {
			a.launchServer.SetAPIAuthConfig(launchcode.APIAuthConfig{
				Enabled: defaults.LaunchServer.Auth.Enabled,
				APIKey:  defaults.LaunchServer.Auth.APIKey,
				Header:  defaults.LaunchServer.Auth.Header,
			})
		}
	}

	if err := a.resetLocalManagedSettingsLocked(); err != nil {
		rollbackErr := a.rollbackManagedSettings(previous, previousServerPort)
		if rollbackErr != nil {
			return fmt.Errorf("重置本机设置失败：%w；恢复设置失败：%v", err, rollbackErr)
		}
		return err
	}

	if a.automationMgr != nil {
		a.automationMgr.StopAllTasks()
		a.automationMgr.SetConfig(a.config)
	}
	if scheduler != nil {
		scheduler.applyResetSettings(defaults.Backup)
	}
	logger.SetGlobalLevelString(next.Logging.Level)
	return nil
}

func (a *App) resetLocalManagedSettingsLocked() error {
	a.mofaSiteMu.Lock()
	defer a.mofaSiteMu.Unlock()
	mofaPath, err := a.mofaSettingsPath()
	if err != nil {
		return err
	}
	mofa, err := readMofaSite(mofaPath)
	if err != nil {
		return err
	}
	credentials, err := readMofaCredentialFile(mofaPath)
	if err != nil {
		return err
	}
	if mofa != "" || credentials != nil {
		if err := a.saveMofaImportSettingsLocked(mofaPath, credentials, mofaImportSettings{}); err != nil {
			return err
		}
	}
	err = a.resetKeyPouchAndBackupSettingsLocked()
	if err == nil {
		return nil
	}
	if credentials != nil {
		err = errors.Join(err, restoreMofaCredentials(mofaPath, credentials))
	}
	if mofa != "" {
		err = errors.Join(err, a.saveMofaSiteLocked(mofaPath, mofa))
	}
	return err
}

func (a *App) resetKeyPouchAndBackupSettingsLocked() error {
	sitePath, err := a.keyPouchSettingsPath()
	if err != nil {
		return err
	}
	profilePath, err := a.keyPouchGPTLoginProfilePath()
	if err != nil {
		return err
	}
	return a.updateKeyPouchSiteLocked(validKeyPouchFallback(), func() error {
		type preference struct {
			path string
			data []byte
		}
		previous := make([]preference, 0, 2)
		for _, path := range []string{sitePath, profilePath} {
			data, err := readKeyPouchPreferenceFile(path)
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			if err != nil {
				return fmt.Errorf("读取 KeyPouch 本机设置失败：%w", err)
			}
			previous = append(previous, preference{path, data})
		}
		removed := 0
		restore := func(err error) error {
			for _, file := range previous[:removed] {
				if restoreErr := writeLocalSiteFile(file.path, file.data); restoreErr != nil {
					err = errors.Join(err, fmt.Errorf("恢复 KeyPouch 本机设置失败：%w", restoreErr))
				}
			}
			return err
		}
		for _, file := range previous {
			if err := removeKeyPouchPreferenceFile(file.path); err != nil {
				return restore(fmt.Errorf("清除 KeyPouch 本机设置失败：%w", err))
			}
			removed++
		}
		if err := a.removeBackupLocalConfigs(); err != nil {
			return restore(err)
		}
		return nil
	})
}

func (s *backupScheduler) beginReset() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.running {
		return fmt.Errorf("定时备份正在执行，请稍后再试")
	}
	s.resetting = true
	return nil
}

func (s *backupScheduler) endReset() {
	s.mu.Lock()
	s.resetting = false
	s.mu.Unlock()
}

func (s *backupScheduler) applyResetSettings(settings config.BackupConfig) {
	s.mu.Lock()
	s.settings = normalizeBackupSettings(settings)
	s.configurationError = ""
	s.state = backupScheduleState{Status: backupScheduleStatusNever}
	s.lastDate = ""
	s.nextAttemptAt = time.Time{}
	s.mu.Unlock()
}

func (a *App) rollbackManagedSettings(previous config.Config, previousServerPort int) error {
	*a.config = previous
	rollbackErrors := make([]error, 0, 2)

	if a.launchServer != nil {
		currentServerPort := a.launchServer.Port()
		if currentServerPort != previousServerPort {
			if err := a.restartLaunchServer(previousServerPort); err != nil {
				rollbackErrors = append(rollbackErrors, fmt.Errorf("恢复 LaunchServer 失败：%w", err))
			}
		} else {
			a.launchServer.SetAPIAuthConfig(launchcode.APIAuthConfig{
				Enabled: previous.LaunchServer.Auth.Enabled,
				APIKey:  previous.LaunchServer.Auth.APIKey,
				Header:  previous.LaunchServer.Auth.Header,
			})
		}
	}

	if err := a.config.Save(a.resolveAppPath("config.yaml")); err != nil {
		rollbackErrors = append(rollbackErrors, fmt.Errorf("恢复配置文件失败：%w", err))
	}
	return errors.Join(rollbackErrors...)
}
