# Ant Browser

> 面向多账号隔离、代理绑定和本地环境管理的桌面浏览器工具（Windows / Linux / macOS unsigned）。

[![Release](https://img.shields.io/github/v/release/zuchengchen/Ant-Browser)](https://github.com/zuchengchen/Ant-Browser/releases)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20Linux%20%7C%20macOS-blue)](https://github.com/zuchengchen/Ant-Browser/releases)
[![Issues](https://img.shields.io/github/issues/zuchengchen/Ant-Browser)](https://github.com/zuchengchen/Ant-Browser/issues)

本仓库是 [black-ant/Ant-Browser](https://github.com/black-ant/Ant-Browser) 的独立维护分支，在自己的 `master` 上开发并通过本地 merge 同步上游，不需要同步 PR。更新源与发行包使用本仓库，自有发布标签为 `czc-vX.Y.Z`。操作说明见 [Fork 开发与上游同步](docs/upstream-sync.md)。

本项目版本：`1.9.8-165` · 已集成上游 `v1.9.8-beta.1`（`3a82c05a`）

[KeyPouch 桌面客户端使用与恢复](docs/keypouch-desktop.md) · [功能核验清单](docs/keypouch-coverage.md)

## 推荐内核项目

Ant Browser 当前推荐配套使用的浏览器内核，来源于开源项目 [fingerprint-chromium](https://github.com/adryfish/fingerprint-chromium)。

如果你正在寻找可直接下载和维护的指纹内核版本，建议先查看它的 Releases 页面：

- <https://github.com/adryfish/fingerprint-chromium/releases>

这个项目为 Ant Browser 的内核准备提供了直接可用的基础来源，这里先对原项目做明确推荐与致谢。

Ant Browser 的目标很明确：在一台桌面设备上，帮助用户稳定管理多个彼此隔离的浏览器实例，并配合代理池、浏览器内核和快捷启动能力完成日常运营或测试工作。

## 目录

- [项目简介](#项目简介)
- [近期更新](#近期更新)
- [更新日志](CHANGELOG.md)
- [核心特性](#核心特性)
- [界面预览](#界面预览)
- [Star History](#star-history)
- [快速开始](#快速开始)
- [常用操作](#常用操作)
- [常见问题](#常见问题)
- [Roadmap](#roadmap)
- [开发与发布文档](#开发与发布文档)
- [贡献](#贡献)
- [支持与反馈](#支持与反馈)
- [License](#license)

## 项目简介

Ant Browser 适合以下场景：

- 多账号环境隔离
- 跨境电商与社媒账号运营
- 需要独立代理出口的本地测试
- 需要统一管理浏览器内核和实例配置的团队

这个项目当前提供的核心价值是：

- 给每个账号分配独立浏览器实例
- 给每个实例绑定独立代理
- 统一管理浏览器内核、标签、关键字和快捷打开码
- 在本地保存配置和运行数据，便于自主控制

## 近期更新

### 1.8.0 · 2026-09-03

- 备份渠道：支持本地、OpenList 和 S3（含兼容服务）三种备份位置。
- 备份范围：支持全量备份，也支持按实例选择性备份；远程历史支持扫描、下载和恢复。
- OpenList 定时备份：支持每日执行时间、最近执行状态和失败反馈；实例仍在运行时跳过本次任务。
- 凭据保护：OpenList Token、S3 访问凭据仅保存到本地敏感配置 `backup.local.yaml`，界面默认脱敏并支持按需显示。
- 恢复安全：备份包增加清单校验、路径校验和解压限制；恢复保留兼容字段，并按当前机器重新映射实例与外部内核路径。
- 代理连接栈：明确区分 `xray` + sing-box 组合栈与独立 `mihomo` 栈，统一代理测速、连通性、预热和运行时下载流程。
- 设置维护：新增系统设置重置，并增加定时备份的配置保护；开发入口整理为 `bat\dev.bat` 和 `scripts/dev.sh`。

### 1.7.0 · 2026-08-17

- 实例窗口标识：Windows 运行实例使用独立窗口图标，右上角显示 1-10 / A-Z 角标，窗口标题左侧同步显示运行码
- 应用图标：统一桌面快捷方式、应用窗口与侧边栏 Logo 的白色背景和蓝色指纹线稿标识
- 全局备份与恢复：覆盖应用配置、数据库和浏览器数据，仅支持保留现有数据的合并导入、进度展示和导出日志
- OpenList 备份渠道：配置归档到 `backup.channels.openlist`，使用 Token 认证；Token 仅保存在本地敏感配置 `backup.local.yaml`
- S3 渠道配置：增加 AWS S3 及兼容服务的 Endpoint、Region、Bucket、对象前缀、Path Style 和访问凭据配置；完整远程备份流程在 1.8.0 完善
- 备份恢复一致性：保留数据库迁移字段，兼容旧版本备份列缺失，按当前机器归一化实例/内核路径并按 `coreId` 映射外部内核
- 维护安全：浏览器停止失败时中止备份导入，避免未完成的维护操作继续写入数据
- 通知中心：支持按全部、未读、错误和警告筛选，批量标记已读、清空通知和跳转相关页面
- 运行稳定性：改善浏览器异常退出、停止状态、托盘操作以及应用启动和关闭阶段的反馈
- 退出诊断：新增应用生命周期日志和 Windows 只读退出诊断监视器，便于定位异常退出问题
- 代理兼容：修复 Clash 配置中 `null` 值导致的导入解析失败

### 1.6.0 · 2026-08-11

- 插件持久化：支持保存插件安装包、安装记录和实例插件配置，实例启动时自动恢复已配置插件
- 插件迁移：实例备份导入后自动修复插件安装目录、安装包和运行备份路径
- 指纹处理：跨平台画像使用宿主真实字体避免中日韩文字缺失，删除实例时同步清理指纹检测缓存
- 窗口启动：保留配置的启动窗口尺寸，仅在超出桌面工作区时收缩


### 1.5.0 · 2026-07-25

- 代理增强：支持 HTTPS 代理桥接，完善代理导入、测速和连接可用性处理
- 实例安全：增加实例删除数据审计，避免误删用户数据目录时缺少确认依据
- 会话恢复：新增实例最近会话恢复配置，创建、复制、更新和启动流程保持一致
- 启动服务：补充启动 API 服务端口设置，设置页可查看当前地址并保存偏好端口
- 界面优化：精简代理池导入流程，新增代理池使用说明入口，减少页面信息堆叠

### 1.4.0 · 2026-07-15

- VPN 优化：完善代理/VPN 检测展示，可直接查看配置代理、认证状态、浏览器出口 IP、ASN/网络、多源归属冲突和来源明细，避免单一 IP 库误判
- 指纹优化：优化指纹检测页的基线、修改前后对比、自动刷新和启动逻辑；Linux / macOS 指纹环境自动切换英文，避免中文字体缺失导致方块字
- 移除控制台栏目，应用启动后直接进入实例列表，减少无用入口
- 增强观测能力：提供指纹识别页面

### 1.3.0 · 2026-06-23

- 自动化增强：完善自动化脚本导入、运行、目标实例选择和执行记录管理，提升多实例自动化编排能力
- 插件管理：新增插件包管理能力，支持插件安装、导入、启停、删除、实例限制和单实例插件配置
- VPN 优化：优化代理/VPN 连接链路，完善 Xray、sing-box、Mihomo 等连接栈的启动、测速、检测和预热能力
- 实例迁移：支持实例导入导出，可将实例配置和完整浏览器用户数据目录打包迁移到新环境
- 代理适配：实例导入时按代理名称匹配本地同名代理，匹配不到或同名不唯一时自动清空代理
- 界面优化：优化实例列表、关键字展示、操作菜单和导入导出入口，减少页面拥挤和无效信息

### 1.2.0 · 2026-05-09

- 重点升级接口调用：Launch API 补齐实例增删改查、按 code / selector 启动、runtime session / status / stop 和统一 CDP 入口，方便外部系统直接调用浏览器能力
- 完善自动化接口链路：脚本执行支持 selector / params 覆盖和 `timeoutMs` 超时控制，双实例 runtime 流程支持超时取消与错误返回
- 增强代理池：新增链式代理导入、编辑和预览能力，支持 HTTP / SOCKS5 两层链路，并优化直连代理批量导入
- 优化代理检测：新增测速目标、IP 健康检测目标和桥接启动超时配置，链式代理也可以参与测速与健康检测
- 改进实例启动：代理异常时支持本次直连启动，不修改实例原有代理配置；默认代理池只保留直连节点
- 升级书签能力：新增 IP 检测站点默认书签，支持设置启动时自动打开，并可同步到已有未运行实例

### 1.1.0 · 2026-03-19

- 完善 Linux 支持：补齐 Linux 环境下的开发、打包、安装、启动与运行链路，并持续修复安装版启动与退出稳定性问题
- 补齐 macOS unsigned 内测构建链路：支持在原生 macOS 主机上打包 `.app` / `.zip`，并将用户状态目录放到 `~/Library/Application Support/ant-browser`
- 新增 SOCKS 代理测试支持：SOCKS 代理能力已进入测试阶段，后续会继续验证稳定性与兼容性
- 实验性支持接口触发浏览器：支持通过接口启动浏览器实例，便于后续接入自动化流程

完整历史版本记录见 [CHANGELOG.md](CHANGELOG.md)。

## 源码分支说明

- `master`：面向开发者的干净基线分支，不提交 `data/app.db`、实例目录或其他用户数据。首次启动时会自动初始化空数据库。
- `user_data`：在 `master` 基础上额外提交一份 `data/app.db` 测试快照，便于演示、联调和复现问题。
- 代理运行时 `bin/xray.exe`、`bin/sing-box.exe` 已随源码仓库提供；开发和发布打包不需要再单独下载这些运行时文件。

## 核心特性

- 实例隔离管理：支持创建、编辑、启动、停止、重启、克隆和删除浏览器实例
- 代理池配置：支持统一维护代理节点，并将代理分配到具体实例
- 多协议支持：支持常见代理配置方式，并支持导入 Clash
- 内核管理：支持维护多个 Chrome 内核版本，并设置默认内核
- 快捷启动：支持通过实例 Code 和 `Ctrl + K` 快速打开目标实例
- 标签与检索：支持按标签、关键字、状态、代理、内核、分组进行筛选
- 自动化脚本：支持脚本导入、运行、目标实例选择、执行记录和外部接口调用
- 插件管理：支持插件安装、导入、启停、删除、实例限制和单实例插件配置
- 实例迁移：支持将实例配置和浏览器用户数据目录导出为 ZIP，并导入为新实例
- 备份与恢复：支持本地、OpenList、S3 备份位置，以及全量和选择性实例备份
- 远程历史：支持扫描远程备份列表，下载后恢复到本机
- VPN / 代理检测：支持连接栈预热、测速、IP 健康检测和代理异常处理
- 设置维护：支持系统设置重置，敏感备份凭据不写入普通配置文件
- 本地化存储：配置和实例数据保存在本地，适合长期使用和备份

## 界面预览

### 1. 实例列表

<img src="images/readme/002-实例列表.png" alt="实例列表" width="100%" />

对应功能点：

- 统一查看和管理所有浏览器实例
- Linux 版 Ant 运行时会自动确认 Chromium 的[保存和更新密码](docs/browser-password-autosave.md)提示。每个实例使用自己的密码库。
- 已有和新建实例默认恢复上次的窗口和标签。即使上次异常退出，启动时也会自动恢复 Chromium 已保存的会话，无需点击「Restore」。Ant 会在后台补开缺少的 [ChatGPT 帮助](https://help.openai.com/en/collections/3742473-chatgpt) 和 [OpenAI Analytics](https://platform.openai.com/settings/organization/analytics/overview)。两个页面都就绪后，Ant 会去掉一个多余的空白标签，保留有浏览历史的标签和自定义启动页。
- 按状态、代理、内核、分组、关键字筛选实例
- 支持 `新建配置`、启动、停止、重启、配置、克隆、删除
- 给实例分配快捷打开码，后续可以直接快速启动

### 2. 代理池配置

<img src="images/readme/003-设置代理池.png" alt="代理池配置" width="100%" />

对应功能点：

- 统一管理代理节点
- 支持按协议、分组筛选代理
- 支持手动维护代理和导入 Clash
- 支持查看延迟、IP 健康并挑选可用节点

代理连接栈规则：

- `default_connector_type` 只有两套连接栈：`xray` 和 `mihomo`。
- `xray` 表示 Xray + sing-box 组合栈：Xray 负责 vmess/vless/trojan/shadowsocks/链式代理等，sing-box 负责 hysteria2/tuic/anytls 等协议。
- `mihomo` 表示独立 Mihomo 栈，由 Mihomo 处理本栈的桥接协议。Mieru 节点使用专用桥接。
- 实例启动、代理测速、真实连通性、IP 健康、预热和插件下载代理必须按当前连接栈执行；不得在 `xray` 组合栈和 `mihomo` 栈之间自动混用。
- 详细约束见 [代理连接栈](docs/proxy-connector-stacks.md)。

### 3. 代理生效验证

<img src="images/readme/004-自定义代理.png" alt="代理生效验证" width="100%" />

对应功能点：

- 启动实例后访问 IP 检测网站验证代理是否真正生效
- 检查 IP 地区、ASN、运营商和风险值等信息
- 用于确认当前实例是否已经走目标代理出口

## Star History

以下展示上游项目的 Star History。

<a href="https://www.star-history.com/?repos=black-ant%2Fant-browser&type=date&legend=top-left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=black-ant/ant-browser&type=date&theme=dark&legend=top-left" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=black-ant/ant-browser&type=date&legend=top-left" />
    <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=black-ant/ant-browser&type=date&legend=top-left" />
  </picture>
</a>

## 快速开始

### 环境要求

- 操作系统：
  - Windows 10 / 11（64 位）
  - Linux（amd64 / arm64）
  - macOS（amd64 / arm64，当前为 unsigned 内测包）
- 建议内存：8 GB 及以上
- 建议磁盘空间：2 GB 以上

### 下载与运行

1. 前往本项目 Releases 页面下载最新版本：<https://github.com/zuchengchen/Ant-Browser/releases>
2. 安装版直接运行 `AntBrowser-Setup-*.exe`
3. 便携版解压后运行 `ant-chrome.exe`
4. Linux 包下载后可直接安装 `ant-browser_<version>_<arch>.deb`，或解压 `tar.gz` 后运行 `ant-chrome`
5. macOS unsigned 包解压后运行 `AntBrowser-<version>-macos-<arch>.app`；如被 Gatekeeper 拦截，请对本机测试包执行 `xattr -dr com.apple.quarantine <app路径>` 后再打开

### 从 KeyPouch 打开本机实例

在 Ant 的「系统设置 → 基础设置 → KeyPouch 站点地址」填写自己的 HTTPS 根地址，例如 `https://keypouch.example.com`，点击页面顶部的「保存」。地址立即生效，重新启动 Ant 后也会保留。

在同一台电脑上访问 KeyPouch，从记录详情点「创建并打开 Ant 实例」。首次连接时选择「配对这台电脑」，核对 Ant 弹窗和网页上的短码。如果本机已有同邮箱的实例，首次关联时 Ant 会请你确认，之后直接打开原实例。

在 KeyPouch 记录中点「创建并打开 Ant 实例」。Ant 打开对应实例，把这条记录的 GPT 邮箱、密码、2FA 种子、原始信息，以及 Outlook 邮箱、密码和接码网址加密保存在本机。Outlook 行来自「使用 OL 邮箱」或备注。以后重新打开同一实例也可以使用这组凭据。点击「Outlook 登录」时，插件会同时打开接码页（若有）。点击「换绑 Outlook」或面板中的「开始换绑」，任务在后台标签运行。需要人工处理时，请从进度页打开对应页面。工具栏标题和面板显示插件版本号。先检查 ChatGPT 是否已登录，未登录则先登录。随后把账号邮箱改为该 Outlook 邮箱，到接码地址读取验证码，并把 KeyPouch 账号名和本机实例名改成同一 Outlook 邮箱。然后用「登录 GPT」登录新邮箱，再按账单页现有入口修改收据邮箱和账单邮箱，退出其他会话，并把 Sign in with ChatGPT 清为零。本机账号列表已解锁且记录已绑定时，官网确认新邮箱后立即保存并排队同步。仅使用旧版设备配对的实例，请从 Ant 账号列表打开对应实例建立本机绑定。冲突和离线处理见[插件写回](docs/keypouch-desktop.md#插件写回)。

实例书签栏的「Outlook」打开 `https://outlook.live.com/mail`。需要用实例绑定的账号登录时，点击地址栏旁的「Outlook 登录」信封图标，插件会打开 `https://outlook.live.com/mail/?prompt=select_account`，在微软显示登录表单时填写邮箱和密码。使用手动插件配置的实例，请在「插件配置」中勾选「Outlook 登录」，保存后重新打开实例。

微软显示 `Add email` 提示时，插件会点击该按钮并自动填入固定备用邮箱 `binginingbot3@gmail.com`。要为本机的插件登录启用自动提交，请在系统用户配置目录的 `ant-browser/outlook-auto-next-email` 文件中单独一行写入该地址（Linux 默认为 `~/.config/ant-browser/outlook-auto-next-email`），然后重新打开实例。点击「Outlook 登录」并使用实例绑定的账号登录后，插件会在该标签页自动点击一次 `Next`。

点击 `Next` 后的 75 秒内，如果当前登录页或与它关联的弹窗在微软的 `credentialaction` 页面显示独立错误 `Something went wrong.`，插件会在该错误页面直接打开一次 `https://outlook.live.com/mail/`。遇到验证码或身份确认时，请按微软页面的提示继续。

右键「Outlook 登录」图标打开「选项」可以复制固定地址，也可以单独设置当前实例。勾选「填入备用邮箱后自动点击 Next」并保存，会对该实例手动打开的添加邮箱页面同样生效。取消勾选并保存，会让该实例停在表单上供你核对。

每次从 KeyPouch 打开时，Ant 会将实例加入与记录当前分组同名的本机顶层分组，缺少该组时自动创建。实例原有的分组和浏览器数据都会保留。直接关闭或重新打开浏览器窗口后，网页会更新该设备上的实例状态。Ant 退出或电脑离线超过 30 秒时，网页显示「状态未知」。

Windows 安装包和 Linux 的 `.deb` 会注册网页使用的 `ant-browser://` 链接。Linux 便携版解压到固定目录后，运行一次 `./ant-chrome --register-protocol` 即可注册到当前桌面用户。每台电脑单独配对。

清空地址并保存后，Ant 优先使用启动时的环境变量 `ANT_KEYPOUCH_URL`，其次使用安装包内置的站点地址。为同一站点分发多个安装包时，可在 Wails 构建参数中指定 `-ldflags "-X ant-chrome/backend.bundledKeyPouchURL=https://keypouch.example.com"`。

### 在 Chromium 实例中登录 GPT

「登录 GPT」1.4.52 只读取 Ant 提供的本机账号记录。插件不连接 KeyPouch，也不需要登录 KeyPouch 网页或复制授权码。ChatGPT 和 OpenAI 帮助中心仍需联网。已绑定账号的登录结果由 Ant 先保存在本机，再由后台同步到 KeyPouch。详见[插件写回](docs/keypouch-desktop.md#插件写回)。

在 Ant 的「账号列表」中点击 **退款**，即可在本机的 **GPT 登录实例** 中用该行账号登录，无需设备配对。可以在「系统设置 → 基础设置」中选择实例。未选择时会查找本机唯一的 `refund@gmail.com` 实例。登录在后台运行，可点「查看进度」打开本次任务。退款操作和「已退款」标记由你确认。

如果选中的账号已登录，Ant 会切换到该账号。如果两个名额都被其他账号占用，Ant 会在 ChatGPT 的 **Add account** 确认框中退出未激活的账号，再继续登录。若扩展无法核对账号列表，请在 ChatGPT 标签页选择一个账号退出。[OpenAI 账号切换说明](https://help.openai.com/en/articles/20001068-using-multiple-chatgpt-accounts-on-web-and-mobile)

1. 在 Ant 的「账号列表」中打开目标账号对应的实例。若实例缺少本机记录，插件会提示回到账号列表打开对应实例。记录就绪后点 **重新检查**。
2. 在该实例的地址栏旁点 **登录 GPT**。扩展打开 ChatGPT 首页，点击 **Log in**。若首页弹出 Welcome back / 选择账号，会点击与所选记录相同的邮箱；没有匹配项时再点 **Log in to another account**。随后依次逐字输入邮箱和密码。若 OpenAI 打开 Check your inbox 邮箱验证码页，扩展会改用密码登录。网站要求验证器动态码时，扩展会在本机生成当期验证码并逐位输入。字符之间的停顿长短会变化，每一步都会等待页面就绪。若已有 ChatGPT 会话，扩展会核对登录邮箱。邮箱验证码、人机验证或第三方登录按页面提示手动完成。若本机账号列表或实例缓存带有 `邮箱|密码|令牌|客户端 ID` 原始信息，也可点工具栏「GPT 邮箱登录」：插件从本机读取该行，打开 ChatGPT、填入邮箱、到 Hotmail 接码页读取验证码，登录后提交新密码。插件会立即把密码写入已解锁的本机记录并更新实例缓存，再由本机自动同步到 KeyPouch。本机确认保存后，插件继续设置 2FA。断网或暂停同步时，本机记录会保留修改，恢复同步后自动上传。

从工具栏点击 **登录 GPT**，确认 ChatGPT 账号后，插件会在同一窗口后台打开 [ChatGPT 帮助中心](https://help.openai.com/en/collections/3742473-chatgpt)。如果已经登录，插件会保留当前会话。如果未登录，插件会点击 **Login**，按 OpenAI 提示填写邮箱、密码和验证器动态码，返回帮助页后再确认登录状态。右键插件图标并选择 **查看登录 GPT 进度**。遇到人机验证或需要手动处理的步骤，在进度页打开对应标签继续。

如果会话过期，点击过期提示中的 **Log in** 后网站可能先退出。回到访客首页时，插件会再点一次 **Log in**。遇到 **Incorrect code. Please try again.** 时，插件立即停止，保留验证页，不重试或继续打开帮助中心。仅当本次提交的验证器动态码被拒绝时，才会向 Ant 报告 2FA 验证失败。

在书签 **ChatGPT 帮助** 打开的页面点工具栏 **登录 GPT**，插件会先检查当前帮助页。若帮助中心已经登录，插件会显示账号页，可以点记录旁的 **登录** 继续打开 ChatGPT。单独打开书签或恢复标签页不会触发自动登录。

如果官网已登录本实例绑定的账号，需要重新登录时，在插件中点 **返回实例账号**，再点 **在 ChatGPT 官网重新登录**。插件会在独立的官网标签页通过账号菜单的 **Add account** 登录同一邮箱。OpenAI 要求身份验证器时，插件会自动填写并提交动态码。

Ant 在本机为每个实例加密保存凭据。修改或清空密码、验证器种子后，从 Ant 的账号列表重新打开对应实例即可刷新。升级后，已在运行的实例需要关闭并重新打开才能加载新版插件。

克隆时可勾选 **同时复制 GPT 登录凭据**。换电脑时，导出实例包并设置迁移密码，导入时输入同一密码即可恢复。迁移密码保护包内的 Cookie 迁移条目和 GPT 凭据。普通 ZIP 与无迁移密码的备份不包含这份 GPT 凭据。每个副本使用复制时的内容。KeyPouch 撤销设备配对会阻止后续同步，已有本地副本继续保留。

本机凭据按实例加密。Windows 使用当前用户的 DPAPI 保护本机密钥，Linux 和 macOS 使用仅当前系统用户可读取的密钥文件。浏览器运行时，内置扩展会在内存中使用这些凭据。能调试该 Chromium 实例的本机程序拥有读取其运行时数据的权限。实例包的其他配置文件可直接读取。

旧版 KeyPouch 网页的「在 Ant 登录 GPT」链接已停用。如需清理旧授权，可在 Ant 账号详情中点 **管理旧版 GPT 插件授权**，联网查看并按指纹撤销。

### 保存 OpenAI API Keys

**OpenAI API Keys** 随默认插件安装，首次加载时固定到 Chromium 工具栏。手动配置插件的实例可在「实例 → 插件」中勾选后启动。点击工具栏图标，在「创建数量」中输入本批需要的个数，再点「创建 Key」。数量初始为 50，插件会记住上次使用的数量。每个新 Key 的有效期为 7 天，名称和项目沿用表单默认值。 [OpenAI API Keys 页面](https://platform.openai.com/api-keys)

插件在后台标签页创建 Key。开始、继续和完成批次时都会保留当前标签页。可以使用其他窗口或关闭插件结果页，批次仍会继续。需要登录时，手动切换到本批的 OpenAI 标签页，登录后回到 API Keys 页面即可。遇到临时限流会延时重试，重启实例后会恢复上次保存的进度。若原提交结果无法确认，插件会保留待确认记录，并提示检查 OpenAI 页面。

每次点击「创建 Key」都会开始一个独立批次。插件将每个成功创建的 Key 立即保存到这一批，重新打开插件时显示最近一批。创建页的复制和 TXT 导出只包含该批，每行一个 Key。

点击「历史批次」可按创建时间选择批次，也可输入 Key 的部分字符，在当前实例的所有批次中查找。可复制单个 Key、选定批次或搜索结果。升级时会保留旧版保存的 Key。旧版只记录最近一次批次的起点，因此更早的 Key 会合并显示为一组历史记录。完整实例备份可能包含这些 Key。

### 在指定实例批量添加 AZOpenAI 渠道

在「插件包管理 → 导入目录」中选择 [AZOpenAI 渠道批量添加](extensions/azopenai-channels)，再用「设置实例」勾选目标实例。启动该实例，从浏览器扩展菜单打开插件。类型固定为 OpenAI，每批可以修改名称和渠道等级。初始名称为 `1`，等级为 Grow（权重 50），也可选择 Build（权重 5）或 Launch（权重 30）。实例会记住上次使用的名称和等级。

每行粘贴一条密钥，点击「创建并启用」。插件逐条先按密钥查询站点是否已有对应渠道；已存在则跳过创建，直接核对该 ID。新渠道按返回的 ID 启用；查询时覆盖渠道页的「状态筛选」，以便找到默认禁用的新建渠道。一旦查到该渠道「已启用」，插件就立即处理下一条。查到「自动禁用」时，插件显示该行的禁用原因类别，然后继续下一条。已有创建回执的密钥会沿用原渠道 ID。某一条创建或启用未成功时，插件先继续处理其余密钥，全部走完后再自动重试失败条目，直到都添加成功或手动停止。创建结果无法确认时，该行标为待核实并继续其余条目，避免重复提交。

批次结束时，插件会重新查询整批渠道并显示复查时间。之后可在结果区点击「复查本批状态」，查看站点最新的启用或禁用状态。

插件沿用该实例的站点登录状态。需要登录时可展开「站点登录设置」，填写用户名和密码，暂存的登录信息在关闭该实例后清除。

### 从源码运行

1. 开发默认使用 `master` 分支；该分支不带测试用户数据，适合作为日常开发基线。
2. 如需带测试库的演示环境，请切换到 `user_data` 分支。
3. Windows 统一执行 `bat\dev.bat`；默认是 `stable` 静态资源模式，需要热更新时使用 `bat\dev.bat live`，需要受限内存复现时使用 `bat\dev.bat limited`。
4. Windows 运行时使用 `bin/xray.exe`、`bin/sing-box.exe`；Linux 运行时使用 `bin/linux-<arch>/xray`、`bin/linux-<arch>/sing-box`；macOS 运行时使用 `bin/darwin-<arch>/xray`、`bin/darwin-<arch>/sing-box`。
5. 运行时文件采用“仓库固定 + 哈希校验”，校验清单在 `publish/runtime-manifest.json`，固定来源清单在 `publish/runtime-sources.json`。
6. 如需刷新 Linux / macOS 运行时，执行 `python3 tools/runtime/sync-runtime.py --target <target>`（会按固定来源下载、校验归档并更新 manifest）。

开发模式说明：

- `bat\dev.bat`：默认 `stable` 模式，先构建 `frontend/dist`，再以静态资源模式启动 Wails
- `bat\dev.bat stable`：先构建 `frontend/dist`，再以静态资源模式启动 Wails，不依赖外部 Vite dev server
- `bat\dev.bat live`：启动 Vite watcher，并通过 `-frontenddevserverurl` 接入桌面壳
- `bat\dev.bat limited`：在 `live` 基础上为 watcher 与其子进程附加 Windows Job Object 内存限制
- Linux shell 入口：`./scripts/dev.sh` 默认使用 `stable`，也可传入 `live` 或 `help`
- 如需为依赖下载配置代理，可在启动前设置 `DEV_PROXY_URL`、`DEV_NO_PROXY`、`DEV_GOPROXY`

### 自动化脚本包

自动化脚本现在分成两层：

- 仓库里的可提交 demo 脚本库：`backend/internal/automation/demo-library/`
- 本地运行时 / 用户自定义脚本：`data/automation/scripts/`

规则是：

- 只有 demo 脚本库里的脚本会提交到 git
- `data/automation/scripts/` 下的运行时脚本统一忽略，不提交 git
- 默认只同步三个 demo：`dual-instance-runtime-switch`、`news-query-txt`、`web-image-generate-download`

脚本包采用“一脚本一目录”的可搬运结构：

```text
<script-id>/
├── automation.script.json
├── index.cjs
└── 其他辅助文件
```

其中：

- `automation.script.json`：脚本元数据和默认参数
- `index.cjs`：入口脚本，`entryFile` 也可以改成相对路径，例如 `scripts/index.cjs`
- 其他辅助文件：脚本依赖的本地模块、模板、静态资源

运行时落盘结构和分发结构不同。应用内部会把脚本写到：

```text
data/automation/scripts/<script-id>/
├── config
├── index.cjs
└── 其他辅助文件
```

这里的 `config` 是应用内部持久化格式；对外复制、导入、脚本库管理一律使用 `automation.script.json` 包结构。

### Windows 发布打包（源码）

Windows 发布脚本默认保持原有 NSIS 安装包行为，也可以生成便携 ZIP，或一次生成两种产物：

```powershell
bat\publish.bat zip
bat\publish.bat both
bat\publish.bat -Target WINDOWS -WindowsFormat INSTALLER
bat\publish.bat -Target WINDOWS -WindowsFormat PORTABLE
bat\publish.bat -Target WINDOWS -WindowsFormat BOTH
```

省略 `-WindowsFormat` 时等同于 `INSTALLER`。`zip` 快捷命令只生成便携 ZIP，`both` 快捷命令同时生成安装包和便携 ZIP。安装包和便携 ZIP 输出到 `publish\output\`。

### Linux 发布打包（源码）

Linux 发布脚本位于 `publish/linux/`。

```bash
bash publish/linux/publish-linux.sh --arch amd64
bash publish/linux/publish-linux.sh --arch arm64
```

详细说明见 [publish/linux/README.md](publish/linux/README.md)。

### macOS unsigned 发布打包（源码）

macOS 发布脚本位于 `publish/mac/`，必须在原生 macOS 主机上执行，且目标架构需与主机架构一致。

```bash
bash publish/mac/publish-mac.sh --arch amd64
bash publish/mac/publish-mac.sh --arch arm64
```

脚本会生成 unsigned `.app` 和 `.zip`，适合 PR 验证与内部测试。详细说明见 [publish/mac/README.md](publish/mac/README.md)。

### 准备浏览器内核

代理运行时已经随仓库提供，你只需要准备浏览器内核。

1. 打开应用，进入 `指纹浏览器 > 内核管理`
2. 优先使用应用内下载功能准备内核
3. 如果手动准备内核，请确保目录下存在 `chrome.exe`

建议目录结构：

```text
chrome/
  chrom-142/
    chrome.exe
    ...
```

### 第一次使用建议流程

1. 在 `代理池配置` 中先导入或新增可用代理节点
2. 在 `实例列表` 中点击 `新建配置`
3. 选择实例名称、内核、代理、标签和需要的启动参数
4. 返回实例列表，点击启动按钮运行实例
5. 打开 IP 检测网站，确认代理结果是否符合预期

### 备份与恢复

1. 打开 `系统维护 > 备份与恢复`。
2. 选择 `全量备份`，或选择需要迁移的实例。
3. 选择一个或多个备份位置：本地、OpenList、S3。
4. 从历史列表选择本地或远程备份，可下载并恢复；恢复采用合并方式，不会直接清空现有数据。
5. 需要自动备份时，先配置 OpenList，再设置每日执行时间。

OpenList Token 和 S3 访问凭据保存在应用用户配置目录中的 `backup.local.yaml`，不会写入 `config.yaml`；不要把该文件复制到公共仓库或提交到 git。
Windows 升级或卸载旧版本时，安装器会先将旧安装目录中的 `backup.local.yaml` 迁移到该用户配置目录，避免重装丢失凭据。

## 常用操作

| 目标 | 入口 | 说明 |
| --- | --- | --- |
| 新建浏览器实例 | `实例列表 > 新建配置` | 创建一个新的独立浏览器环境 |
| 配置代理池 | `代理池配置` | 维护代理节点并检查延迟、健康状态 |
| 绑定实例代理 | `实例编辑页` | 给指定实例分配目标代理节点 |
| 启动实例 | `实例列表` | 单击启动按钮即可运行目标实例 |
| 快速打开实例 | `Ctrl + K` | 可按 Code、实例名、标签、关键字快速检索 |
| 管理浏览器内核 | `内核管理` | 新增、编辑、删除和设置默认内核 |
| 验证代理结果 | 启动实例后访问 IP 检测网站 | 核对 IP、地区、ASN、风险值 |
| 备份与恢复 | `系统维护 > 备份与恢复` | 创建本地或远程备份，扫描、下载和恢复历史备份 |
| 设置重置 | `系统维护 > 系统设置 > 重置` | 将可管理设置恢复为默认值 |

## 常见问题

### 1. 应用无法启动怎么办？

先检查浏览器内核路径是否有效，并确认目标目录下存在 `chrome.exe`。

### 2. 实例启动了但代理没有生效怎么办？

先检查代理节点本身是否可用，再确认该实例已经正确绑定代理。建议启动后访问 IP 检测网站复核当前出口。

如果代理池里本地客户端可用节点很多，但 Ant Browser 中“只展示可用”数量明显偏少，先确认当前 `default_connector_type` 是否与本地客户端一致。Ant Browser 不会在 `xray` 组合栈和 `mihomo` 栈之间自动混用；切换连接栈后需要重新测速。

### 3. 实例太多，怎么快速找到目标实例？

可以在 `实例列表` 中按状态、代理、内核、分组、关键字筛选，也可以通过 `Ctrl + K` 使用实例 Code 或名称快速启动。

### 4. 多个账号怎么避免串号？

建议采用一账号一实例、一实例一稳定代理的方式，不要混用浏览器环境，也不要频繁切换同一实例的出口 IP。

### 5. 备份凭据会不会写进配置文件？

不会写入普通 `config.yaml`。OpenList Token 和 S3 访问凭据保存在应用用户配置目录中的本地文件 `backup.local.yaml`，界面读取时默认显示为脱敏值。

## Roadmap

- 完善自动化模块能力
- 持续补充使用文档和接口说明
- 增强实例模板、批量管理和检索体验

## 贡献

欢迎通过 Issue 和 Pull Request 参与改进。

- Bug 反馈：请附带版本号、系统版本、复现步骤和截图
- 功能建议：请说明业务场景、预期行为和现有问题
- 文档优化：欢迎直接提交 README、教程和截图说明相关改进

如果是较大改动，建议先开 Issue 对齐需求再提交 PR。

## 开发与发布文档

- Fork 开发、上游同步与独立发布：[`docs/upstream-sync.md`](docs/upstream-sync.md)
- Windows 开发与发布：[`bat/README.md`](bat/README.md)
- Linux 打包：[`publish/linux/README.md`](publish/linux/README.md)
- macOS unsigned 打包：[`publish/mac/README.md`](publish/mac/README.md)
- 上游遗留公共快照工具（不用于本 fork 常规发布）：[`tools/public-release/README.md`](tools/public-release/README.md)
- 代理协议与连接栈：[`docs/audits/vpn-protocol-audit-report.md`](docs/audits/vpn-protocol-audit-report.md)

## 支持与反馈

- Releases：<https://github.com/zuchengchen/Ant-Browser/releases>
- Issues：<https://github.com/zuchengchen/Ant-Browser/issues>
- 感谢以下社区的支持：<https://linux.do/>

## License

本项目源代码使用 [PolyForm Noncommercial License 1.0.0](LICENSE)。该许可仅授予非商业用途，商业使用不在许可范围内。第三方依赖和运行时文件按各自许可证执行。
