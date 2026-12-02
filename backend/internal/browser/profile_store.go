package browser

import (
	"ant-chrome/backend/internal/config"
	"ant-chrome/backend/internal/logger"
	"os/exec"
	"strings"
	"time"
)

// InitData 初始化浏览器数据
func (m *Manager) InitData() {
	m.Mutex.Lock()
	defer m.Mutex.Unlock()
	if m.Profiles == nil {
		m.Profiles = make(map[string]*Profile)
	}
	if m.BrowserProcesses == nil {
		m.BrowserProcesses = make(map[string]*exec.Cmd)
	}
	if m.XrayBridges == nil {
		m.XrayBridges = make(map[string]*XrayBridge)
	}
	m.MigrateConfig()
	if len(m.Profiles) > 0 {
		return
	}
	m.loadProfiles()
}

func (m *Manager) loadProfiles() {
	log := logger.New("Browser")

	if m.ProfileDAO != nil {
		profiles, err := m.ProfileDAO.List()
		if err != nil {
			log.Error("从数据库加载实例配置失败", logger.F("error", err))
		} else {
			for _, p := range profiles {
				p.CoreId = normalizeProfileCoreID(p.CoreId)
				p.FingerprintArgs = upgradeLegacyMinimalFingerprintArgs(p.FingerprintArgs)
				m.Profiles[p.ProfileId] = p
			}
			if len(profiles) > 0 {
				log.Debug("实例配置从数据库加载完成", logger.F("count", len(profiles)))
			} else {
				log.Debug("实例表为空，用户可手动创建新实例")
			}
			return
		}
	}

	if len(m.Config.Browser.Profiles) == 0 {
		log.Debug("实例配置为空，用户可手动创建新实例")
		return
	}
	now := time.Now().Format(time.RFC3339)
	for _, item := range m.Config.Browser.Profiles {
		profileId := strings.TrimSpace(item.ProfileId)
		if profileId == "" {
			continue
		}
		createdAt := strings.TrimSpace(item.CreatedAt)
		if createdAt == "" {
			createdAt = now
		}
		updatedAt := strings.TrimSpace(item.UpdatedAt)
		if updatedAt == "" {
			updatedAt = createdAt
		}
		m.Profiles[profileId] = &Profile{
			ProfileId:          profileId,
			ProfileName:        item.ProfileName,
			UserDataDir:        item.UserDataDir,
			CoreId:             normalizeProfileCoreID(item.CoreId),
			RestoreLastSession: NormalizeRestoreLastSessionMode(item.RestoreLastSession),
			FingerprintArgs:    upgradeLegacyMinimalFingerprintArgs(item.FingerprintArgs),
			ProxyMode:          NormalizeProxyMode(item.ProxyMode),
			ProxyId:            item.ProxyId,
			ProxyConfig:        item.ProxyConfig,
			ProxyGroupName:     NormalizeProxyGroupName(item.ProxyGroupName),
			ProxyBindSourceID:  item.ProxyBindSourceID,
			ProxyBindSourceURL: item.ProxyBindSourceURL,
			ProxyBindName:      item.ProxyBindName,
			ProxyBindUpdatedAt: item.ProxyBindUpdatedAt,
			MemoryLimitMB:      normalizeMemoryLimitMB(item.MemoryLimitMB),
			LaunchArgs:         append([]string{}, item.LaunchArgs...),
			Tags:               append([]string{}, item.Tags...),
			GroupIds:           CloneGroupIDs(item.GroupIds),
			Keywords:           append([]string{}, item.Keywords...),
			Running:            false,
			DebugPort:          0,
			Pid:                0,
			LastError:          "",
			CreatedAt:          createdAt,
			UpdatedAt:          updatedAt,
		}
	}
	log.Debug("浏览器配置从文件加载完成", logger.F("count", len(m.Profiles)))
}

// SaveProfile persists one changed profile. The caller must hold Mutex, as for
// SaveProfiles. File-backed configurations still require a complete snapshot.
func (m *Manager) SaveProfile(profile *Profile) error {
	if profile == nil {
		return nil
	}
	if m.ProfileDAO != nil {
		next := *profile
		next.CoreId = normalizeProfileCoreID(next.CoreId)
		if err := m.ProfileDAO.Upsert(&next); err != nil {
			logger.New("Browser").Error("实例配置持久化失败", logger.F("profile_id", profile.ProfileId), logger.F("error", err))
			return err
		}
		*profile = next
		return nil
	}
	return m.SaveProfiles()
}

// SaveProfiles persists all instance configurations. The caller must hold Mutex.
func (m *Manager) SaveProfiles() error {
	log := logger.New("Browser")
	if m.ProfileDAO != nil {
		batch := make([]*Profile, 0, len(m.Profiles))
		for _, profile := range m.Profiles {
			if profile != nil {
				batch = append(batch, profile)
			}
		}
		if err := m.ProfileDAO.UpsertMany(batch); err != nil {
			log.Error("实例配置持久化失败", logger.F("count", len(batch)), logger.F("error", err))
			return err
		}
		log.Info("实例配置持久化成功", logger.F("count", len(batch)))
		return nil
	}

	profiles := make([]ProfileConfig, 0, len(m.Profiles))
	for _, profile := range m.Profiles {
		if profile == nil {
			continue
		}
		profiles = append(profiles, ProfileConfig{
			ProfileId:          profile.ProfileId,
			ProfileName:        profile.ProfileName,
			UserDataDir:        profile.UserDataDir,
			CoreId:             normalizeProfileCoreID(profile.CoreId),
			RestoreLastSession: NormalizeRestoreLastSessionMode(profile.RestoreLastSession),
			FingerprintArgs:    append([]string{}, profile.FingerprintArgs...),
			ProxyMode:          NormalizeProxyMode(profile.ProxyMode),
			ProxyId:            profile.ProxyId,
			ProxyConfig:        profile.ProxyConfig,
			ProxyGroupName:     NormalizeProxyGroupName(profile.ProxyGroupName),
			ProxyBindSourceID:  profile.ProxyBindSourceID,
			ProxyBindSourceURL: profile.ProxyBindSourceURL,
			ProxyBindName:      profile.ProxyBindName,
			ProxyBindUpdatedAt: profile.ProxyBindUpdatedAt,
			MemoryLimitMB:      normalizeMemoryLimitMB(profile.MemoryLimitMB),
			LaunchArgs:         append([]string{}, profile.LaunchArgs...),
			Tags:               append([]string{}, profile.Tags...),
			GroupIds:           CloneGroupIDs(profile.GroupIds),
			Keywords:           append([]string{}, profile.Keywords...),
			CreatedAt:          profile.CreatedAt,
			UpdatedAt:          profile.UpdatedAt,
		})
	}
	unlock := config.LockConfigWrite()
	defer unlock()
	next := *m.Config
	next.Browser.Profiles = profiles
	if err := next.SaveLocked(m.ResolveRelativePath("config.yaml")); err != nil {
		log.Error("浏览器配置持久化失败", logger.F("error", err))
		return err
	}
	m.Config.Browser.Profiles = profiles
	log.Info("浏览器配置持久化成功（文件）", logger.F("count", len(profiles)))
	return nil
}

func (m *Manager) addProfile(profile *Profile) error {
	if m.ProfileDAO != nil {
		if err := m.SaveProfile(profile); err != nil {
			return err
		}
		m.Profiles[profile.ProfileId] = profile
		return nil
	}

	m.Profiles[profile.ProfileId] = profile
	if err := m.SaveProfiles(); err != nil {
		delete(m.Profiles, profile.ProfileId)
		return err
	}
	return nil
}
