# Goal: Ant 插件后台运行并保持窗口焦点

## Goal Mode Objective

遵循 `/home/czc/projects/working/Ant-Browser/.codex/goals/2026-12-17-keep-extensions-in-background.md`，让 Ant 插件自动步骤全程后台运行并保留当前窗口和活动标签。全部必验项目通过后才能完成，遇到停止条件先询问用户。

## Full Prompt

### Objective

用户从 Ant 启动插件任务后，可以继续使用当前应用和浏览器标签。插件启动、处理、重试和结束均保持系统前台窗口、工作区、窗口状态和选中的标签。只有用户明确点击「查看进度」「打开待处理页面」或同义按钮时，才打开或切换到该任务对应的页面。

### Context

目标仓为 `/home/czc/projects/working/Ant-Browser`，调查基线为 `6bafc79`。GPT 邮箱登录提交验证码时会主动提升窗口并切换标签，部分插件启动或恢复进度时也会主动切换标签。退款相关的 GPT 登录入口会在交接插件前调用窗口聚焦。MOFA 已有后台打开页面和用户明确点击后查看授权页的路径。保护工作区里现有的未提交文件。

### Approved Direction

沿用后台标签和进度入口。把自动执行和用户主动查看的行为分开。常规工作在后台使用正确实例及任务标签。验证码、账号选择或授权必须人工完成时，在进度中指出待处理页面，并等待用户主动打开。自动化可以后台继续时保留现有流程。系统或网站要求前台时以明确的待处理状态交接。

### Discovery Decisions

- 点插件工具栏图标、在 Ant 启动插件任务、插件联动和后台重试均不属于切换窗口或标签的明确指令。
- 插件任务冷启动同样受焦点规则约束。普通「打开实例」和明确打开插件页面保留现有交互。
- 第三方扩展由 Ant 触发的路径适用后台规则。第三方扩展自身的行为由其维护者决定，作为范围边界处理。
- 共享代码覆盖其他平台的回归。真实桌面焦点验收使用本机 Linux 和隔离显示会话。使用合成账号、回环站点和临时实例。
- 沿用现有进度与权限体系。不需要产品配置项、数据迁移或 Key 服务端变更。未指定 Goal token 预算。

### Scope

1. 盘点八个内置插件及其正常入口。覆盖 GPT 邮箱登录、换绑 Outlook、登录 GPT、MOFA 导入、Outlook 登录、OpenAI API Keys、OpenAI Analytics 和隔离自检。检查工具栏、账号列表、插件联动、后端自动化和冷启动。记录各入口触发方式、焦点路径和覆盖证据。
2. 使自动流程在正确的后台页面运行。检查 Chrome 扩展 API、CDP、页面弹窗、主机窗口激活和启动策略。守住实例与标签身份，避免自动复用或改写用户正在操作的标签。已知需要人工接手时提供状态和显式入口。验证重试、失败、取消、完成与清理不会抢焦点或关掉用户的标签。
3. 保留必要的登录、2FA、授权、账号绑定、会话校验和 Ant 本机优先写入。更新受影响插件的版本和升级入口、简要使用文档及项目版本。只提交本次改动并执行 `git push origin HEAD`，核对远端分支。

### Out Of Scope

第三方扩展代码、Chromium 或窗口管理器的全局配置、普通实例打开行为、Key 服务端与生产业务数据、代理连接栈、生产部署、本机安装、打标签和发布。

### Verification

- 在隔离副本记录输入提交、任务差异和构建来源。执行 `npm --prefix frontend ci --prefer-offline` 和 `npm --prefix frontend run build:clean`。使用当前构建的前端资源。
- 执行 `go test -count=1 -json -tags webkit2_41 ./backend -run 'Test(.*Mofa|.*GPTLogin|.*ChatGPTRebind|.*ChatGPTEmail|.*Outlook|KeyDesktop.*|.*Browser.*Start|.*Workspace)'` 以及 `go test -count=1 -json -tags webkit2_41 ./backend/internal/browser ./backend/internal/launchcode`。使用隔离窗口环境，避免读取用户桌面会话。执行 `node --test --test-concurrency=1 backend/internal/browser/{chatgpt-email-panel,chatgpt-email-save-status,chatgpt-email-setup,chatgpt-rebind,iso-pro,mofa-import,openai-analytics,openai-api-keys-batch,outlook-login,outlook-recovery-email}.test.mjs frontend/scripts/test-keypouch-gpt-{local,login,vault}.mjs`。
- 通过正常插件与 Ant 入口，在隔离的真实 Chromium 和窗口管理器内验收。使用可重复的仓库脚本 `bash scripts/test-extension-background.sh`。用前台对照窗口、活动标签和焦点事件验证暖启动、另一窗口正在使用、冷启动、验证码提交、人工接手、完成和取消。自动步骤期间原窗口和标签始终保留，后台任务必须确实执行或明确报告待处理。确认显式按钮只切换到正确实例和任务，正常「打开实例」仍能打开前台窗口。覆盖已有真实焦点路径，其他插件逐入口用正常运行或模拟回归确认后台行为。将实际激活前台窗口和切换标签用作检测器反例。
- 保存本次命令的退出状态、完整日志和结构化报告。Go 检查发现的用例与运行、通过事件一致，Node 核对执行和通过数量，必须覆盖所列的关键场景。焦点检测用真实抢焦点和正常后台操作校准。文本诊断需覆盖容易混淆的正常输出和真实失败。空运行、必验用例跳过、证据缺失或陈旧均不通过。最后执行 `git diff --check` 和 `git diff --cached --check`，推送后比对远端提交。

### Risks And Rollout

关注后台标签节流、浏览器冷启动、用户在运行中主动切换窗口、并发插件任务、旧版插件缓存和身份验证窗口。通过隔离实例验证升级后的实际插件版本与入口。回退时沿用既有账号库与实例数据。保留验收证据，清理本次可重建临时文件。

### Stop Conditions

如果满足后台目标需要放宽网站身份或实例归属校验、修改全局窗口规则、操作真实账号、覆盖用户现有工作，或必须改变已批准的范围与验收标准，先询问用户。真实焦点测试缺失时继续修复测试环境，无法取得证据则报告阻塞。

### Subagent Options

- enabled: true
- parallelism: max_available
- model: inherit
- reasoning_effort: inherit
- fallback: serial_if_unavailable

运行时支持派发、查状态和等待，默认继承完整上下文及模型和推理设置。总并发四个，父任务占一个，调查时其余三个无在运行任务，执行前重新核对。将插件标签行为、桌面冷启动及联动、隔离焦点检测分派为三个独立任务，子代理交付补丁或审查证据。父任务负责共享源码、集成、最终验收、提交和 Goal 状态。只有能力不可用时串行接手。孩子任务的失败须查明并补齐。

## Completion Rule

目标达成且全部必验项目通过后才标记完成。改变完成标准须先取得用户对修订目标的明确批准。
