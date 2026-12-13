# KeyPouch 桌面客户端功能与验证清单

基线取自 Ant-Browser 的 `ccc7b1f` 和 KeyPouch 的 `daba888`。本表列出预期行为，最后一列列出各入口的实测范围。每个编号都要能定位到对应的运行记录，门槛包括实际操作、持久化结果及失败分支。仅找到路由、组件、测试文件或文案不足以判定通过。

Ant 的入口依据 `frontend/src/config/navigation.config.ts`、`routes/AppRoutes.tsx`、`App.tsx` 和 `modules/`。Key 的入口依据 `web/src/main.tsx`、`components/`、`biz.ts`、`docs/api.md` 和 `docs/ant-browser.md`。下文的测试文件按原仓库相对路径查找，Key 的浏览器用例名均指 `e2e/<名称>.spec.ts`。

## Ant 原有功能

| 编号 | 入口 | 核验动作与预期 | 相关测试或复核依据 | 本次本地核验 |
| --- | --- | --- | --- | --- |
| A01 | 应用启动、窗口、左侧导航 | 进入 Key 账号列表，切到 Ant 再返回。未登录或锁定时仍可访问独立实例。检查最小化、最大化、还原、关闭确认、取消及窗口重新打开 | `test-app-ready.mjs`、`app_shutdown_test.go`、真实窗口 | 通过。Wails 窗口 01–03、15–18，含二次启动、退出和取消。锁定另见 D01。 |
| A02 | Ctrl / ⌘ + K 快速启动 | 按启动码、名称、分组和关键字搜索，选实例启动，Esc 返回并恢复焦点。输入法组合输入时不触发快捷键 | `QuickLaunchModal.tsx`、`app_launch_server_settings_test.go` | 通过。窗口 04。补测 A02 用合成实例核对输入法组合键、搜索、分组、Enter 分派启动码和 Esc。 |
| A03 | 实例列表 `/browser/list` | 搜索、分组树、多选、批量启停、关键字、配置及回收站。多组归属、未分组、层级计数、删除与恢复后列表一致 | `test-instance-groups.mjs`、`instance_group_*_test.go`、`app_group_counts_test.go` | 通过。窗口 03、补测 A03，结合多组计数、关键字、回收、批量变更与回滚测试。 |
| A04 | 新建和编辑 `/browser/edit/:id` | 保存名称、用户目录、内核、分组、内存、恢复标签设置、代理与定位、指纹和启动参数。取消不写入，重启后按已保存值启动 | `app_browser_fingerprint_*_test.go`、`app_instance_start_*_test.go` | 通过。补测 A04 新建页。Go 覆盖保存、内存、指纹参数及恢复策略。 |
| A05 | 复制 `/browser/copy/:id`、实例包 | 测试不同复制方式、可选凭据、导出和导入临时包。独立数据目录，保留选定分组，不继承原设备写回权限 | `profile_copy_test.go`、`app_profile_package_*_test.go` | 通过。补测 A05 复制页。Go 覆盖副本目录、实例包往返及冲突清理。 |
| A06 | 详情 `/browser/detail/:id` | 占用与就绪状态、错误提示、启动码复制和更新、打开地址、标签页、快照创建与恢复。切换页面后状态准确 | `app_instance_status_tabs_test.go`、`app_snapshot_restore_test.go` | 通过。补测 A06 详情页。Go 覆盖就绪、读取标签和快照恢复保护。 |
| A07 | 实例列表的账号、插件与站点操作 | 用临时实例核对原有账号面板、邮箱写回、换绑、MOFA 导入、凭据与运行状态。仅用本地模拟站点 | `app_chatgpt_*_test.go`、`app_mofa_*_test.go`、`test-keypouch-*.mjs` | 通过。窗口 03、07。模拟站点、设备配对、邮箱写回及真实 Chromium 临时实例的扩展升级回归。 |
| A08 | 代理池 `/browser/proxy-pool`，来源对齐 `/browser/proxy-align` | 导入、编辑、筛选、订阅刷新、异常来源、对齐、删除引用检查。实例端和池端测速、可用性及健康信息保持一致 | `app_proxy_*_test.go`、`test-profile-proxy-speed.mjs`、`test-proxy-pool-speed.mjs`、`test-proxy-speed-store.mjs` | 通过。窗口 08、补测 A08 来源对齐。Go 与 Node 覆盖订阅、测速及结果刷新。 |
| A09 | 虚拟分组 `/browser/proxy-virtual-groups` | 预览成员、绑定实例、模拟失效和恢复，核对健康周期、成员选择与路由结果 | `app_proxy_virtual_group*_test.go`、`app_virtual_group_*_test.go` | 通过。补测 A09 虚拟分组，结合绑定、轮询、粘性选择与健康恢复测试。 |
| A10 | 连接栈选择 | 分别以 Xray 组合栈和独立 Mihomo 栈执行启动、测速、真实连通性、IP 健康、预热与代理下载。组合栈的常用协议和链式代理走 Xray，hysteria2、tuic、anytls 走 sing-box。模拟缺内核或失败，核对无跨栈回退 | `docs/proxy-connector-stacks.md`、`backend/internal/proxy/*_test.go`、`app_proxy_connector_state_test.go` | 通过。Go 核对连接栈选择、协议分派、链式代理、缺失内核、测速和禁止跨栈回退。使用本地模拟目标。 |
| A11 | 自动化脚本 `/browser/automation` 和 `/browser/automation/:scriptId` | 新建、编辑、参数与目标、运行、结果、调用记录、公开 API 配置及测试、导入导出和删除。只运行本地无副作用脚本 | `backend/internal/automation/*_test.go`、`automation_*_test.go` | 通过。窗口 05。Go 覆盖脚本导入导出、保存、运行、清理和公开接口。 |
| A12 | 内核管理 `/browser/cores` | 扫描、添加、编辑、下载、默认项、关联实例、目录和删除保护。用临时目录和本地下载源 | `app_browser_core_scan_test.go`、`core_reference_test.go`、`download_core_*_test.go` | 通过。窗口 06。Go 覆盖临时目录扫描、下载重试取消及删除保护。 |
| A13 | 插件包管理 `/browser/extensions` | 内置、手动安装、下载目录、历史、限用范围和已安装实例。确认各实例覆盖设置及重启行为 | `builtin_*_test.go`、`extension_*_test.go`、`app_instance_extension_pin_test.go` | 通过。窗口 07。Go 覆盖内置安装、实例覆盖、重启参数和删除保护。 |
| A14 | 默认书签 `/browser/bookmarks` | 保护内置检测项，新增、编辑、排序、启动页设置、手动同步到已有临时实例和恢复默认 | `app_bookmark*_test.go`、`browser_start_pages_test.go` | 通过。窗口 09。Go 覆盖内置项、迁移、删除重置与启动页。 |
| A15 | 系统设置 `/settings` | 切主题、站点、GPT 登录实例、MOFA 配置、日志级别和通知历史。验证自动化启用、无头、端口、Node 来源与检测，测试保存、重置和重启 | `app_keypouch_settings_test.go`、`app_mofa_settings_test.go`、`app_settings_reset_test.go` | 通过。窗口 10、10b、10c。桌面联调切换五种主题。Go 覆盖站点、端口、日志与重置。 |
| A16 | 备份与恢复 `/system/backup`、`/system/backup/s3` | 选择备份范围、历史、本地 ZIP 导入恢复、OpenList 定时任务和 S3 配置。模拟传输与导入失败，原数据可用，查看排除项 | `app_backup_*_test.go`、`instance_group_backup_compat_test.go` | 通过。窗口 11、补测 A16 的 S3 页。Go 覆盖导入回滚、历史、定时与传输失败。 |
| A17 | 通知 `/notifications` 与日志 `/browser/logs` | 生成合成通知、筛选、标记已读、打开关联页。按级别、组件、字段搜索日志，刷新和清空，检查无业务密钥或凭据 | `app_frontend_operation_log_test.go`、实际窗口和脱敏日志 | 通过。窗口 13、14。补测 A17 用合成事件核对已读、分类、跳转及日志字段搜索、刷新和清空。 |
| A18 | 文档 `/system/docs`、关于 `/profile`、图表 `/charts` | 切换文档目录，核对版本和更新入口，查看图表示例。旧 `/browser/launch-api`、`/system/tutorial` 转至文档，`/browser/monitor` 转至列表，`/browser/tags` 打开分组 | `AppRoutes.tsx`、`app_update_test.go`、实际路由 | 通过。窗口 12、关于页、补测 A18 的图表、文档翻页及四个旧路由。 |

## Key 原有功能

| 编号 | 入口 | 核验动作与预期 | 浏览器用例或服务端检查 | 本次本地核验 |
| --- | --- | --- | --- | --- |
| K01 | 登录、强制改密、退出 | 正确及错误密码、已有二次验证、重置后的强制改密、退出与重新进入。首次同步须有完整授权 | `keymemo`、`internal/server/server_test.go` | 通过。登录与二次验证、强制改密、旧设备限制。桌面见 D01。 |
| K02 | 全部记录、分组、已删除、到期提示 | 搜索、清空、选记录人，按订阅、到期区间、重置卡数、购买区及已刷状态筛选，校验计数、排序、列宽、分页和到期跳转 | `filters`、`record-columns`、`key-reminders` | 通过。组合筛选、列宽、提醒。桌面核对搜索、清空、键盘调列宽。 |
| K03 | 新建、右侧详情、编辑 | 验证默认值、用户名及前缀、重复提示、分组、原始信息、备注、操作历史，记录人不可改。检查粘贴导入及格式错误 | `record-defaults`、`record-prefix`、`credential-import`、`internal/server/recorder_test.go` | 通过。默认值、重复、创建人、前缀、粘贴。桌面往返见 D02。 |
| K04 | 账号、密码、2FA、接码与 OL 密码 | 默认遮罩，显隐、生成、复制、接码地址及 TOTP 结果正确。简版帐密、完整帐密与售卖说明分别核对字段范围 | `email-code`、`outlook-password`、`sale-info`、`review` | 通过。掩码、导出和复制范围。移除泄露明文的鼠标悬停提示，保留复制内容。 |
| K05 | 订阅与额度、账单信息 | 验证订阅选项、到期与宽限、购买区、卡号、发票、卡尾及自定义字段。官方 API 测试用本地模拟响应，离线提示联网 | `subscription`、`grace-period`、`purchase-region`、`payment-card`、`billing`、`official-api` | 通过。订阅、账单、宽限、购买区、模拟 API。 |
| K06 | 收购与出售、结算、业务设置 | 渠道、收购成本、买卖双方、售价和日期、售出归组、已结算前缀、已刷金额、账号与 API 盈利。固定两位合伙人，逐条按一位小数五五分成后累加，停用账号不替换合伙人 | `business`、`refreshed-amount`、`internal/store/profit_test.go` | 通过。结算、分成、已刷金额。另在断网修改后逐项核对两端结果。 |
| K07 | 记录行登录、退款、调度、刷新信息 | 核验已登录、能否登录、已退款、调度和单条或分组刷新。远程状态查询及调度需联网，失败保留原值 | `login-verification`、`refresh-info`、`internal/server/record_info_batch_test.go` | 通过。登录反馈、刷新和调度。远程请求使用合成服务。 |
| K08 | 分组管理、批量操作、回收站 | 新增、改名、删除分组，核对特殊分组保护。选择前若干、全选已加载、移动、取消选择，删除记录并恢复到原组 | `keymemo`、`internal/store/deleted_group_test.go`、`internal/store/sold_group_test.go` | 通过。分组管理、批量、回收站。桌面实测删除并还原到原组。 |
| K09 | 批量导入、批量导出、CSV | 导入预览、重复与无效行、选列、简版与帐密、复制和保存。CSV 区分普通与已删除记录，核对密码验证、取消、权限、范围和历史 | `batch-import`、`batch-export`、`credential-import`、`keymemo` | 通过。导入导出、CSV 口令与范围。远端验证需联网。 |
| K10 | 草稿列表及编辑中的恢复提示 | 新建和已有记录分别测试中断续写、正式记录更新后的冲突、保存后清理、放弃和恢复，核对原始输入及历史 | `drafts`、`draft-backup` | 通过。网页草稿与备份，桌面失败和历史另见 D06、D07。 |
| K11 | OL 邮箱库、详情、批量与分组领用 | 导入、去重、可用及已领数量、按入库顺序发放、重复、缺货、备注追加及历史。整组领用包含当前筛选外的记录 | `outlook-mailboxes`、`internal/store/outlook_mailboxes_parse_test.go` | 通过。网页版入库领用，离线并发另见 D05。 |
| K12 | 字段设置 | 新建、重命名、排序、隐藏和归档，按字段用途维持计算与显示。改展示名后已有记录和账单语义保持一致 | `business`、`record-columns`、`internal/store/*_migration_test.go` | 通过。字段用途、改名、记录列。另验离线同步敏感字段与业务配置。 |
| K13 | 账号管理、我的账号、系统状态 | 账号启用停用、重置密码、自己改密、登录 TOTP 开关、版本和最近备份。初始化后关闭新账号创建。权限变更仅在线进行 | `keymemo`、`internal/server/server_test.go` | 通过。账号、合伙人、状态与权限。桌面核对管理入口，权限操作仍需联网。 |
| K14 | 网页 Ant 按钮、退款入口、实例关联与插件授权 | 旧版配对确认码、深链、设备选择、创建打开、批量、运行反馈、原有 GPT 登录入口、实例授权与撤销。用本地模拟验证凭据写回和重放 | `ant-browser`、`ant-batch`、`ant-multi-device`、`gpt-plugin-grants`、`internal/server/ant_*_test.go` | 通过。旧配对、设备选择、回执、插件授权与撤销。新绑定见 D08。 |

## 本次双端联调

使用本次源码构建的本地 Key、两个使用独立临时目录的 Ant 客户端和网页。以合成数据覆盖在线、离线、重连和升级，不读取真实站点或用户数据库。逐项保存可复查的初始值、动作、预期、实际、差异和证据文件路径。涉及敏感信息的截图和日志需脱敏。

| 编号 | 操作 | 核对内容 | 本次本地核验 |
| --- | --- | --- | --- |
| D01 | 空库登录、首次下载、断网重启 | 认证、已有 2FA、站点与用户隔离、设备独立、默认解锁及本地密码、定时锁定。断网可操作，失效后停传，确认撤销后锁定，重新授权保留本地待传数据 | 通过。Security、Offline、TestDesktopProfileLoginLockAndSiteIsolation 和附加锁定检查。 |
| D02 | 桌面改一字段至网页可见，再反向重复 | 从提交到另一端界面更新分别计时，正常本地网络均不超过 3 秒。记录请求范围、游标、载荷数量和空闲流量，确认无全库重传及循环回写 | 通过。Browser 的 transfers、requests-browser.json。实测耗时见下。 |
| D03 | 离线增删改查、批量变更、中断、崩溃、丢响应重试 | 比较稳定 UID、记录 ID、版本、历史、未确认队列及分页游标。验证乱序、重放、部分确认和恢复后仅产生一次业务效果 | 通过。Offline、Interrupted 和 Config。三页首次下载、异常退出和丢响应后确认只生效一次。 |
| D04 | 两端并发改同一记录、删除与编辑竞争 | 不同字段自动合并，同字段展示基础值、本地和网站值。逐项处理、取消、重启、确认后保留双方证据与操作历史 | 通过。Conflicts、TestDesktopPushMergesAndConflicts，核对三方值、合并和处理历史。 |
| D05 | 两设备离线领同一邮箱给不同记录，再让同一记录领不同邮箱 | 校验库存、去重、顺序、备注、版本、历史和争议标记。冲突未解决前不重复发放，处理后各端结果一致 | 通过。Mailboxes、TestDesktopPushMailboxAtomicity，核对两类争议和可用库存。 |
| D06 | 编辑无效输入、停输、立即切页、正常退出、强制中断、模拟写盘失败 | 计时验证停输 500 毫秒内触发保存。切页与正常退出前立即保存，失败有提示并保留编辑内容，重启恢复已落盘原文。迟到请求不复活已删除草稿 | 通过。Browser、Interrupted 及 TestDesktopSmoke。事务故障阻止退出，成功后断网重开核对原文。 |
| D07 | 全新设备同步版本历史，比较和恢复字段、整条或草稿 | 正式记录和草稿独立，用户隔离。历史含人、设备、时间及前后值，恢复新增版本。验证重复内容、快照与增量、手动清理确认及待传和冲突保护 | 通过。Config、Conflicts、Offline。新设备恢复、删除标记、清理保护及迟到请求。 |
| D08 | 离线按需创建、批量并行打开并自动创建缺失实例、改名换组、删除恢复 | 复用模板或原绑定，同名确认、拒绝和确认中变更。绑定按设备隔离，保留目录与分组。UID 冲突或待写回密码不覆盖，双方删除互不连带。覆盖 `TestKeyDesktop*` 和原 `TestKeyPouch*` | 通过。TestKeyDesktop*、TestDesktopProfileMappingAndAtomicBinding 和 TestDesktopSmoke 批量调度。 |
| D09 | 查看同步中心，暂停、恢复、手动同步和失败重试 | 连接状态、最近同步、上传下载数量、失败原因和脱敏日志准确。区分保存失败、本地已存、待同步、网站已确认。检查磁盘加密、独立备份及网络请求不含浏览器配置、会话或目录 | 通过。Security、Interrupted 和 TestDesktopSmoke。暂停恢复、立即同步、加密及脱敏。 |
| D10 | 旧版升级、恢复旧库、复用数字 ID、模拟日志不连续 | 及时暂停并冻结双方快照，比较遗漏记录、字段、邮箱、草稿及历史。取消无回写。确认后先验证备份，再按选择补回，冲突保留，校验一致后重启同步。验证旧版兼容和独立加密备份还原 | 通过。Recovery、TestRecovery* 和 TestDesktopJournalMigrationAndReplay。实测旧备份的 CLI 恢复。 |
| D11 | 1200×700、1750×1000 及常用桌面尺寸逐项复核 | 账号首页、两侧导航和详情、长列表、表格列宽、短表单及复杂编辑、同步中心、主题、Tab 顺序、Esc、快捷启动和窗口控件。记录每个尺寸、遮挡或截断差异、焦点返回和关键截图 | 通过。Browser 及 Wails 原生窗口。小窗口保留表格滚动、可收起详情和可达的操作。 |

## 执行记录

按场次保存源码版本、实际程序版本、构建校验、测试发现清单、独立退出状态、完整输出与结构化结果。浏览器和界面核验记录实际经过的入口、动作及截图。将 A、K、D 编号对应到结果，逐项写明通过、失败或未执行及原因。跳过、零执行、偶发通过、过期证据和检查器故障均不计通过。

### 2026-12-13 本地结果

- Ant Browser 1.9.8-120 的前端清理构建、Linux Wails 构建、定向 vet 与竞态检查通过。逐字节核对程序中的首页和 73 个 JS、CSS 文件。Go 全量发现 1883 项，1878 项通过，另有 5 个条件跳过。同步模块的 48 项竞态检查和前端 193 个用例都通过，JUnit 另有 9 个父套件。
- 5 个跳过项包括需要真实登录和用户库的两个测试、两个 Windows Mieru 下载或布局测试，以及仅在父用例内启动的辅助子进程。父用例及 Linux 的 Mieru 桥接与并发启动实测通过。旧扩展升级测试改为等待首次安装的后台进程进入空闲，保留原无响应断言，并按后台标签行为模拟用户选中标签。独立连续执行两次也通过。
- KeyPouch 1.6.61 的类型检查、构建、包体积、vet、Go 竞态及浏览器测试通过。首屏 JS 压缩后 52069 字节，限制 102400 字节。Go 含子用例 390 项，Playwright 117 项，均无跳过。两仓都核对了测试发现清单及执行结果。
- 桌面联调八个场景、33 项页面检查通过。额外六项冒烟检查覆盖批量操作、锁定和关窗保存。停输 401.5 毫秒触发，切页 67.2 毫秒，关闭确认后 0.1 毫秒。模拟队列写入失败时本地事务回滚，退出被阻止，恢复后断网重开可读最终草稿。正式保存或删除后的迟到请求没有复活旧稿。
- 本机回环网络上，桌面新建到网页显示 221 毫秒，桌面编辑到网页显示 147 毫秒，网页编辑到桌面显示 231 毫秒。一个单记录请求发送 1413 字节，游标从 52 到 54，仅接收记录和历史两项。空闲时游标未变，增量结果为空。该数据用于复核本次联调，实际远程耗时受网络和站点负载影响。
- 回退演练先用 CLI 恢复旧备份，再复用数字编号。预览、取消和重启后未发生回写。确认后核对两端独立加密备份、冲突和恢复结果，再验证双向同步。旧版配对和网站原有入口仍可用。未执行线上部署或原地降级。
- 窗口证据含 21 组 Linux Wails 截图与控件树，覆盖 1200×700、1440×900、1750×1000 和最大化。登录后的构建页面使用 Playwright 测试桥接入真实本地客户端和 Key，覆盖 1200×700、1366×768、1750×1000 与五种主题。另留 47 张联调、8 张冒烟及 15 张原入口补测截图。原入口补测采用合成配置，批量调度和退出回调用模拟实例和系统接口，实际绑定、事务和原生窗口分别验证。表中结果综合页面、后端和联调证据，不代表逐个操作都在每个系统上人工执行。

命令和使用限制见 [客户端说明](keypouch-desktop.md)。各场次保留完整的标准输出、标准错误、退出状态、截图和结构化结果。原生运行目录含临时设备身份，归档时排除应用数据目录和临时用户目录。
