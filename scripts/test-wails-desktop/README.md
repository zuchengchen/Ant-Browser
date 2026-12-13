# Linux 桌面窗口冒烟

在 Arch 或 Manjaro 安装 Bubblewrap、Xvfb、xfwm4、xdotool、ImageMagick、Python、PyGObject、AT-SPI、Pillow、D-Bus 及应用所需 GTK 和 WebKitGTK 运行库。需要允许当前用户创建 Linux 用户及网络命名空间。

从 Ant 仓库根目录执行，第二个参数是独立的临时取证目录。脚本从二进制路径自动定位仓库 VERSION 文件，也可用第三个参数传入该文件。

```bash
bash scripts/test-wails-desktop/run.sh "$PWD/build/bin/ant-chrome" "$(mktemp -d)"
```

每次运行输出一个新目录。脚本复制并比对二进制，清空父进程环境，在独立网络、PID、挂载和 IPC 命名空间里启动临时显示器、窗口管理器、会话总线与应用。沙箱没有主机的用户数据目录和桌面连接，只保留回环网卡，强制 KeyPouch 使用不可达的本机地址。首次登录页无需输入账号。

检查首屏、最大化和还原、最小化后二次启动唤醒、Ctrl+K 与 Esc、左侧导航、深浅色切换、关闭取消及正常退出。使用无障碍树校验控件，保存真实窗口像素。退出码为零且 exit-status 为 0 后，再检查 binary.sha256、namespace.log、summary.json、probe.log、app.log 和 overview.png。应用临时目录可能包含新生成的本地密钥、数据库和安装副本，请勿提交或传阅整个运行目录。

该检查覆盖未登录状态下的窗口与入口。登录后账号编辑、真实同步和冲突处理需另用本地联调服务验证。
