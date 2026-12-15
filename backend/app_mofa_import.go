package backend

import (
	"context"
	"errors"
	"strings"
	"time"

	"ant-chrome/backend/internal/keydesk"
)

const mofaImportTimeout = 8 * time.Minute

var errMofaNoAuthorization = errors.New("本次导入没有可打开的 OpenAI 授权页")

type mofaImportJob struct {
	ctx               context.Context
	cancel            context.CancelFunc
	toolbar           *mofaToolbarSource
	showAuthorization func(context.Context) error
}

func (a *App) BrowserMofaImport(profileID string) (map[string]interface{}, error) {
	return a.browserMofaImport(profileID, nil, nil)
}

func (a *App) browserMofaImport(profileID string, source *mofaToolbarSource, notify func(string)) (map[string]interface{}, error) {
	profileID = strings.TrimSpace(profileID)
	if a.browserMgr == nil || profileID == "" {
		return nil, errors.New("请选择一个运行中的实例")
	}
	job, finish, err := a.beginMofaImport(profileID, source)
	if err != nil {
		return nil, err
	}
	defer finish()
	progress := func(phase string) {
		a.emitRuntimeEvent("browser:mofa-import:progress", map[string]string{"profileId": profileID, "phase": phase})
		if notify != nil {
			notify(phase)
		}
	}
	progress("checking")
	result, err := a.importMofaProfile(job, profileID, progress)
	if err != nil {
		switch job.ctx.Err() {
		case context.Canceled:
			return nil, errors.New("已取消 MOFA 导入")
		case context.DeadlineExceeded:
			return nil, errors.New("导入 MOFA 超时，请再次核对账号后重试")
		}
		return nil, err
	}
	response := map[string]interface{}{
		"status": result.Action, "accountId": result.AccountID, "groupId": result.GroupID,
		"inTargetGroup":    result.InTargetGroup,
		"schedulingSync":   result.SchedulingSync,
		"schedulingNotice": mofaSchedulingNotice(result.SchedulingSync),
	}
	if result.Schedulable != nil && result.SchedulingSync != "conflict" {
		response["schedulable"] = *result.Schedulable
	}
	if result.Billing == mofaPlatformBillingOpened || result.Billing == mofaPlatformBillingLoginRequired {
		response["billing"] = result.Billing
	}
	return response, nil
}

func (a *App) beginMofaImport(profileID string, source *mofaToolbarSource) (*mofaImportJob, func(), error) {
	a.mofaImportMu.Lock()
	defer a.mofaImportMu.Unlock()
	if a.mofaImportJobs[profileID] != nil {
		return nil, nil, errors.New("该实例正在导入到 MOFA，请稍候")
	}
	parent, done, err := a.beginBackgroundTask()
	if err != nil {
		return nil, nil, err
	}
	ctx, cancel := context.WithTimeout(parent, mofaImportTimeout)
	if a.mofaImportJobs == nil {
		a.mofaImportJobs = make(map[string]*mofaImportJob)
	}
	job := &mofaImportJob{ctx: ctx, cancel: cancel, toolbar: source}
	a.mofaImportJobs[profileID] = job
	return job, func() {
		cancel()
		a.mofaImportMu.Lock()
		delete(a.mofaImportJobs, profileID)
		a.mofaImportMu.Unlock()
		done()
	}, nil
}

func (a *App) BrowserMofaImportCancel(profileID string) {
	a.mofaImportMu.Lock()
	defer a.mofaImportMu.Unlock()
	if job := a.mofaImportJobs[strings.TrimSpace(profileID)]; job != nil {
		job.cancel()
	}
}

func (a *App) BrowserMofaImportShowAuthorization(profileID string) error {
	a.mofaImportMu.Lock()
	job := a.mofaImportJobs[strings.TrimSpace(profileID)]
	a.mofaImportMu.Unlock()
	return a.showMofaImportAuthorization(context.Background(), job)
}

func (a *App) showMofaToolbarAuthorization(ctx context.Context, site, digest string) error {
	var job *mofaImportJob
	a.mofaImportMu.Lock()
	for _, current := range a.mofaImportJobs {
		if current.toolbar != nil && current.toolbar.site == site && current.toolbar.digest == digest {
			job = current
			break
		}
	}
	a.mofaImportMu.Unlock()
	return a.showMofaImportAuthorization(ctx, job)
}

func (a *App) showMofaImportAuthorization(ctx context.Context, job *mofaImportJob) error {
	if job == nil || job.ctx.Err() != nil {
		return errMofaNoAuthorization
	}
	a.mofaImportMu.Lock()
	show := job.showAuthorization
	a.mofaImportMu.Unlock()
	if show == nil {
		return errMofaNoAuthorization
	}
	return show(ctx)
}

func (a *App) claimMofaImportAccount(site, email string) (func(), error) {
	key := site + "\x00" + mofaStockEmail(email)
	a.mofaImportMu.Lock()
	defer a.mofaImportMu.Unlock()
	if _, busy := a.mofaImportAccounts[key]; busy {
		return nil, errors.New("该 ChatGPT 账号正在导入到 MOFA，请稍候")
	}
	if a.mofaImportAccounts == nil {
		a.mofaImportAccounts = make(map[string]struct{})
	}
	a.mofaImportAccounts[key] = struct{}{}
	return func() {
		a.mofaImportMu.Lock()
		defer a.mofaImportMu.Unlock()
		delete(a.mofaImportAccounts, key)
	}, nil
}

func (a *App) checkMofaImportEmail(profileID, expected, email string, sessionErr error) error {
	if errors.Is(sessionErr, errMofaBrowserLoginRequired) {
		synced, err := a.BrowserProfileHasLocalGPTCredential(profileID)
		if err != nil {
			return errors.New("无法核对此实例的 GPT 同步记录，请在 KeyPouch 检查后重试")
		}
		if !synced {
			return errors.New("此实例未登录 ChatGPT，也没有已同步的 GPT 账号。请先从 KeyPouch 将账号同步到此实例。")
		}
	}
	if sessionErr != nil {
		return sessionErr
	}
	if mofaStockEmail(email) == "" {
		return errors.New("未能核对本实例的 ChatGPT 邮箱")
	}
	if expected != "" && !strings.EqualFold(expected, email) {
		return errors.New("本实例已登录的 ChatGPT 邮箱与实例名称不同，请核对后重试")
	}
	return nil
}

func (a *App) importMofaProfile(job *mofaImportJob, profileID string, progress func(string)) (mofaStockResult, error) {
	ctx, source := job.ctx, job.toolbar
	settings, err := a.readMofaImportSettings()
	if err != nil {
		return mofaStockResult{}, err
	}
	if settings.Site == "" || settings.Username == "" || settings.Password == "" {
		return mofaStockResult{}, errors.New("请先在「系统设置 → 基础设置」保存 MOFA 地址、管理员用户名和密码")
	}
	manager := a.browserMgr
	manager.Mutex.Lock()
	profile := manager.Profiles[profileID]
	if profile == nil || !profile.Running || !profile.DebugReady || profile.DebugPort <= 0 {
		manager.Mutex.Unlock()
		return mofaStockResult{}, errors.New("实例未运行或浏览器尚未就绪，请打开实例后重试")
	}
	port, profileDir, expected := profile.DebugPort, manager.ResolveUserDataDir(profile), expectedChatGPTEmail(profile.ProfileName)
	manager.Mutex.Unlock()
	if source != nil && (source.site != settings.Site || source.port != port || !sameGPTDirectory(source.profileDir, profileDir)) {
		return mofaStockResult{}, errors.New("实例或 MOFA 后台地址已改变，请重新发起导入")
	}
	instance, err := connectMofaBrowser(ctx, port)
	if err != nil {
		return mofaStockResult{}, err
	}
	if source != nil && source.socket != instance.socket {
		return mofaStockResult{}, errMofaBrowser
	}
	email, sessionErr := instance.signedInEmail(ctx, profileDir)
	if err := a.checkMofaImportEmail(profileID, expected, email, sessionErr); err != nil {
		return mofaStockResult{}, err
	}
	releaseAccount, err := a.claimMofaImportAccount(settings.Site, email)
	if err != nil {
		return mofaStockResult{}, err
	}
	defer releaseAccount()
	checkOperation := func() error {
		if err := ctx.Err(); err != nil {
			return err
		}
		manager.Mutex.Lock()
		currentProfile := manager.Profiles[profileID]
		unchanged := currentProfile != nil && currentProfile.Running && currentProfile.DebugReady && currentProfile.DebugPort == port &&
			manager.ResolveUserDataDir(currentProfile) == profileDir && expectedChatGPTEmail(currentProfile.ProfileName) == expected
		manager.Mutex.Unlock()
		if !unchanged {
			return errors.New("实例配置或运行状态在导入期间已更改，请重新发起导入")
		}
		current, err := a.readMofaImportSettings()
		if err != nil {
			return err
		}
		if current != settings {
			return errors.New("MOFA 设置在导入期间已更改，请重新发起导入")
		}
		return nil
	}
	if err := checkOperation(); err != nil {
		return mofaStockResult{}, err
	}
	client := mofaClient{site: settings.Site, http: mofaHTTPClient}
	if err := client.login(ctx, settings); err != nil {
		return mofaStockResult{}, err
	}
	var binding *keydesk.MofaBinding
	if cred, err := a.readLocalGPTCredential(profileID); err == nil && cred != nil && strings.EqualFold(cred.Email, email) {
		binding = a.keyDesktop().MofaBinding(ctx, profileID, cred.Site, email, cred.RecordID)
	}
	var blocked bool
	result, err := client.lookupStockAccountState(ctx, email, &blocked)
	if checkErr := checkOperation(); checkErr != nil {
		return mofaStockResult{}, checkErr
	}
	if err == nil {
		switch result.Action {
		case "skipped":
			result, err = client.openStockScheduling(ctx, email, result)
		case "group_required", "refresh_required":
			progress("saving")
			result, err = client.addStockTargetGroup(ctx, email, result)
		case "creation_required", "reauthorization_required":
			result, err = a.runMofaOAuth(job, &client, instance, profileID, email, result, checkOperation, progress)
		default:
			return mofaStockResult{}, errors.New("MOFA 未返回可处理的账号状态")
		}
	}
	if checkErr := checkOperation(); checkErr != nil {
		return mofaStockResult{}, checkErr
	}
	if err != nil {
		// An unusable grant can stop the import before the normal result.
		// A confirmed disabled account still invalidates the previous flag.
		if blocked && (errors.Is(err, errMofaStockHealth) || errors.Is(err, errMofaStockOAuthInactive)) {
			sync := binding.SaveScheduling(ctx, nil)
			return mofaStockResult{}, errors.New(err.Error() + "。MOFA 调度未知。" + mofaSchedulingNotice(sync))
		}
		return mofaStockResult{}, err
	}
	result.SchedulingSync = binding.SaveScheduling(ctx, result.Schedulable)
	return a.finishMofaImport(job, instance, profileID, email, result, progress)
}

func mofaSchedulingNotice(state string) string {
	switch state {
	case "confirmed":
		return "调度状态已写入本机账号列表，并由 KeyPouch 核实。"
	case "local":
		return "调度状态已保存到本机账号列表，KeyPouch 尚未确认，请稍后更新信息。"
	case "conflict":
		return "调度状态或账号记录已变化，请核对后更新信息。"
	default:
		return "未能确认本机账号列表的调度状态，请核对绑定并更新信息。"
	}
}

func (a *App) finishMofaImport(job *mofaImportJob, instance mofaBrowser, profileID, email string, result mofaStockResult, progress func(string)) (mofaStockResult, error) {
	if job.ctx.Err() != nil {
		return result, nil
	}
	password, totpSecret := "", ""
	if cred, credErr := a.readLocalGPTCredential(profileID); credErr == nil && cred != nil {
		password, totpSecret = cred.Password, cred.TOTPSecret
	}
	setShowAuthorization := func(show func(context.Context) error) {
		a.mofaImportMu.Lock()
		job.showAuthorization = show
		a.mofaImportMu.Unlock()
	}
	status, err := instance.openMofaPlatformBilling(job.ctx, email, password, totpSecret, setShowAuthorization, progress)
	setShowAuthorization(nil)
	if status == mofaPlatformBillingOpened {
		result.Billing = mofaPlatformBillingOpened
		progress("billing_ready")
		return result, nil
	}
	if err == nil || status == mofaPlatformBillingLoginRequired {
		result.Billing = mofaPlatformBillingLoginRequired
	}
	return result, nil
}

func (a *App) runMofaOAuth(job *mofaImportJob, client *mofaClient, instance mofaBrowser, profileID, email string, result mofaStockResult, checkOperation func() error, progress func(string)) (mofaStockResult, error) {
	ctx := job.ctx
	proxyID, err := client.stockOAuthProxyID(ctx, email, result)
	if err != nil {
		return mofaStockResult{}, err
	}
	flow, err := client.startStockOAuth(ctx, proxyID)
	if err != nil {
		return mofaStockResult{}, err
	}
	if err := checkOperation(); err != nil {
		return mofaStockResult{}, err
	}
	setShowAuthorization := func(show func(context.Context) error) {
		a.mofaImportMu.Lock()
		job.showAuthorization = show
		a.mofaImportMu.Unlock()
	}
	password, totpSecret := "", ""
	if cred, credErr := a.readLocalGPTCredential(profileID); credErr == nil && cred != nil {
		password, totpSecret = cred.Password, cred.TOTPSecret
	}
	// Both authorization pages share the original time budget. Each wait owns
	// its tab and clears the focus action before another page can be opened.
	waitCtx, cancel := context.WithTimeout(ctx, mofaOAuthWaitTimeout)
	defer cancel()
	wait := func(flow mofaStockOAuth, loginEmail, password, totpSecret string) (string, string, error) {
		defer setShowAuthorization(nil)
		return instance.waitMofaOAuth(waitCtx, flow, loginEmail, password, totpSecret, setShowAuthorization, progress)
	}
	code, state, err := wait(flow, email, password, totpSecret)
	if errors.Is(err, errMofaOAuthSessionEnded) {
		if err := checkOperation(); err != nil {
			return mofaStockResult{}, err
		}
		progress(mofaOAuthRetryingPhase)
		flow, err = client.restartStockOAuth(waitCtx, flow)
		if err != nil {
			return mofaStockResult{}, err
		}
		if err := checkOperation(); err != nil {
			return mofaStockResult{}, err
		}
		// Start over once. Let the user select the account and sign in on the
		// new page without resubmitting anything from the expired session.
		code, state, err = wait(flow, "", "", "")
	}
	if err != nil {
		return mofaStockResult{}, err
	}
	if err := checkOperation(); err != nil {
		return mofaStockResult{}, err
	}
	progress("saving")
	return client.completeStockOAuth(ctx, flow, code, state, email, result)
}
