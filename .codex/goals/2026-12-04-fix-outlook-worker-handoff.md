# Goal: 修复 Ant 的 Outlook 自动登录准备超时

## Goal Mode Objective

按 `/home/czc/projects/working/Ant-Browser/.codex/goals/2026-12-04-fix-outlook-worker-handoff.md` 修复 Outlook 插件后台休眠后的登录交接，完成验收、提交推送和本机安装。遇到文件所列停止条件时询问用户。

## Full Prompt

### Objective

用户在 KeyPouch 点击「创建并打开」后，指定 Ant 实例即使处于 Outlook 插件后台休眠的状态，也能打开 Outlook 登录页并确认已发起登录。同一票据只打开一个登录标签页，合成邮箱和密码各提交一次。经验证的修复版安装到本机。

### Context

目标仓库是 `/home/czc/projects/working/Ant-Browser`。本机 Ant `1.9.8-11` 使用 Chrome 150 和 Outlook 扩展 `1.1.0`。故障实例的扩展页可以打开，后台已注册，通过当前交接通道发送无凭据测试消息后连续 10 秒保持停止且没有回执。旧版 Ant 对准备流程设有 10 秒上限，KeyPouch 只收到通用失败码。此前的隔离测试证明运行中的后台可以处理正常流程，尚未覆盖这次唤醒失败。

### Approved Direction

沿用目标实例校验、配对协议和受验证的内置扩展。在读取密码前确认插件能够响应，使用按需唤醒和明确回执。以 Chrome 150 的实测结果选择唤醒方式。准备失败时留出安全重试入口，只有插件确认创建登录标签页后才回报成功。

### Discovery Decisions

- 用户确认交付包含本机安装。真实账号由用户在部署环境验收，微软要求 `Add email` 等验证时由用户在当前页面继续。
- Chrome 未唤醒后台的内部原因尚未确认。执行时必须用受控实验覆盖同一个失败环节，验证修复后的响应。缺少这项证据时按停止条件处理。
- 测试使用隔离配置和合成凭据。沿用现有 KeyPouch API、签名、票据和实例绑定。诊断仅记录阶段和非敏感错误类别。
- 采用下列子代理默认设置。用户未指定 token 预算。

### Scope

修改 Ant 的 Outlook 扩展唤醒、凭据交接、错误观测及相关回归测试。保持手动打开 Outlook、普通实例打开、GPT 凭据交接、实例插件选择和现有代理连接栈行为。按 `AGENTS.md` 定版本，只提交本次修复及定版涉及的文件，然后用 `git push origin HEAD` 推送到 fork。构建与验证同一提交的 Manjaro 安装包并安装到本机。

### Out Of Scope

KeyPouch 服务端改动和部署、真实账号自动化测试、微软额外身份验证、公开发行和标签、代理连接栈改动、实例数据迁移。

### Verification

- 运行 `go test -tags webkit2_41 -count=1 -json ./...`，确认现有 `TestKeyPouchOpenOutlookUsesSignedClaim`、`TestKeyPouchOutlookCredentialHandoff` 及相关回归用例实际运行并通过。覆盖后台就绪前不取凭据、就绪后正确交付、目标不匹配、超时、重试和失败回执。
- 增加可单独运行的冷后台回归 `TestKeyPouchOutlookColdWorker`。运行 `ANT_OUTLOOK_TEST_CHROME=/home/czc/.local/share/ant-browser/chrome/chrome-150/chrome go test -tags webkit2_41 -count=1 -json ./backend -run '^TestKeyPouchOutlookColdWorker$'`。使用真实 Chrome 150、临时实例目录、本地签名 KeyPouch 夹具和模拟微软页面。以实际探测确认扩展后台初始已停止，保留旧版交接无回执的对照证据。修复后从同一「创建并打开」处理路径拿到成功回执，目标实例只打开一个 Outlook 标签页，合成邮箱和密码各提交一次。重复票据不产生第二次提交，模拟额外验证停在原页。测试期间禁止访问真实登录服务。
- 运行 `node --test --test-reporter=junit backend/internal/browser/outlook-login.test.mjs`、`npm --prefix frontend run build:clean` 和 `git diff --check`。保留本轮报告、退出状态和实际构建输出。检查预期用例的执行与通过记录。缺失、跳过、空报告、过期或无法读取的证据不计为通过。若使用自定义解析器，用一个真实失败样本和一个容易误判的正常样本校准。
- 安装后运行 `pacman -Q ant-browser-bin`、`pacman -Qk ant-browser-bin`，核对已安装程序与本次构建的二进制哈希一致。在隔离实例中验证安装版能够加载正确的 Outlook 插件，并报告本机应用是否需要用户重启后再试原记录。
- 用户验收步骤是打开原记录，点击「创建并打开」，确认正确实例出现 Outlook 登录页。出现微软额外验证时在原页继续。真实账号结果单独记录，开发验收以隔离测试和本机安装证据为准。

### Risks And Rollout

密码只进入已校验实例的指定扩展上下文。避免在 URL、日志、回执和持久存储中加入密码、签名或票据。并发与重试仍按现有票据去重。在当前 `1.9.8-11` 基线上定版为 `1.9.8-12`，同步 `VERSION`、README 和包修订号。若修改内置扩展内容，同步升级其清单版本以触发原有更新流程。保留上一版安装包作为回滚来源。重启隔离测试进程即可完成开发验收，正在使用的真实浏览器会话由用户自行重启。

### Stop Conditions

如果无法证明测试覆盖已观察到的无回执故障，或修复仍无法取得插件确认，暂停交付并向用户说明证据缺口。目标实例或扩展身份校验失败时停止该次凭据交付。需要改变凭据安全边界、修改 KeyPouch 服务端或取得新的安装权限时，先完成仍有授权的工作，再就具体差距询问用户。

### Subagent Options

- `enabled: true`
- `parallelism: max_available`
- `model: inherit`
- `reasoning_effort: inherit`
- `fallback: serial_if_unavailable`

可用 `spawn_agent` 或复用现有代理，使用 `list_agents` 和 `wait_agent` 检查状态并收集结果。沿用主代理上下文和设置，省略模型与推理覆盖。当前共 4 个并发名额，主代理占 1 个，3 个已完成的代理可复用，执行时复查。独立任务是 Chrome 唤醒故障实验、回归测试夹具和交付安全审查。子代理交付隔离实验或审查结果，主代理负责源文件集成、最终验收、提交推送、安装和 Goal 状态。

## Completion Rule

只有修复完成、全部必需开发验收通过、对应提交已推送且本机安装核对通过后，才标记 Goal 完成。真实账号验收由用户执行。
