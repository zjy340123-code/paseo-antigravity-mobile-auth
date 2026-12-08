# Antigravity 切号助手 (`antigravity-mobile-auth`)

![Antigravity Mobile Auth Banner](docs/images/banner.svg)

[![CI](https://github.com/zjy340123-code/paseo-antigravity-mobile-auth/actions/workflows/ci.yml/badge.svg)](https://github.com/zjy340123-code/paseo-antigravity-mobile-auth/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Paseo Plugin](https://img.shields.io/badge/Paseo-%3E%3D0.17.6-6366f1.svg)](https://paseo.sh)
[![Platform](https://img.shields.io/badge/Platform-Windows%20宿主机%20%2B%20多端客户端-0ea5e9.svg)](#前置要求)

[English README](README.md)

一款面向 **Paseo** 的跨端插件，支持在手机端与桌面端通过官方 Remote SSH OAuth 流程完成 Antigravity CLI (`agy`) 账号切换、一键退出登录、切号后自动安全重载空闲旧对话，以及可选的多账号额度展示。全流程坚持 **零凭据改写** 安全边界。

---

## 核心特性

- **官方 Remote SSH OAuth 切号**：在 `SSH_CONNECTION=paseo` 隔离模式下，通过轻量级 Python ConPTY 辅助进程（`pywinpty`）驱动官方 `agy` 交互流程，提取标准 Google OAuth 链接并回填授权码（支持粘贴纯授权码或完整回调 URL）。
- **一键登出与真值复核**：自动调用交互式 `/logout`，并在退出后强制执行 `agy models` 复核确认未登录态落地。
- **空闲旧对话自动/手动重载**：切号成功后自动调用 Paseo 原生 `agent.reload()` 接口重载 `idle` / `error` 状态的 Antigravity 旧对话，并严格跳过 `running`、`initializing` 或有待批权限的活跃会话，不中断正在进行的任务，也无需重启 Paseo daemon。
- **实时额度解析**：优先解析 `agy usage --json`（`1.5.22+` 结构化输出），自动回退兼容 `agy -p /usage`。
- **可选多账号额度快照联动**：支持可选读取本地额度看板快照 JSON 与回环刷新信号，未配置时静默降级、零侵入。
- **展示脱敏保护**：返回给客户端的账号邮箱默认脱敏（如 `abcd***ef@domain.com`），错误信息中的邮箱也会自动打码。

---

## 安全与隐私边界

- **严禁触碰凭据**：绝不读取、复制、缓存或修改 Windows 凭据管理器、OAuth token 文件或 IDE `state.vscdb`。
- **严格域名校验**：仅提取并展示通过 `https://accounts.google.com/o/oauth2/` 校验的官方授权链接。
- **隔离工作目录**：在专用临时目录（`authCwd`）中运行登录/登出流程，不污染日常业务项目目录与日志。

---

## 前置要求

- **宿主机系统**：Windows 10 / 11（支持 ConPTY）
- **Paseo**：`>= 0.17.6`
- **Antigravity CLI**：宿主机已安装 `agy`
- **Python**：Python `3.10+`，安装 `pywinpty`：
  ```powershell
  pip install -r requirements.txt
  ```

---

## 安装与启用

1. 克隆仓库到本地：
   ```powershell
   git clone https://github.com/zjy340123-code/paseo-antigravity-mobile-auth.git antigravity-mobile-auth
   cd antigravity-mobile-auth
   ```

2. 安装依赖：
   ```powershell
   npm install
   pip install -r requirements.txt
   ```

3. 在 `~/.paseo/config.json` 中注册本插件，并为 Antigravity Provider 启用 `SSH_CONNECTION`：
   ```json
   {
     "agents": {
       "providers": {
         "antigravity": {
           "env": {
             "SSH_CONNECTION": "paseo"
           }
         }
       }
     },
     "plugins": {
       "antigravity-mobile-auth": {
         "source": "directory",
         "path": "C:\\path\\to\\antigravity-mobile-auth",
         "enabled": true
       }
     }
   }
   ```

4. 热重载插件：
   ```powershell
   paseo plugin reload antigravity-mobile-auth
   ```

---

## 配置说明

插件按以下优先级解析运行时路径：

1. **环境变量**（`AGY_MOBILE_AUTH_*`）
2. **插件目录下的 `local.config.json`**（可选，已加入 `.gitignore`，参考 [`local.config.example.json`](local.config.example.json)）
3. **自动探测与跨机器默认值**（自动扫描 `PATH`、`os.tmpdir()`、`~/.paseo/config.json`、`~/.gemini/antigravity-cli/log`）

| `local.config.json` 字段 | 环境变量 | 说明 |
| --- | --- | --- |
| `agyExe` | `AGY_MOBILE_AUTH_AGY_EXE`（或 `AGY_EXE`） | `agy.exe` 可执行路径（留空则自动从 `PATH` 探测） |
| `pythonExe` | `AGY_MOBILE_AUTH_PYTHON_EXE` | 含 `pywinpty` 的 Python 解释器路径 |
| `agyTempDir` | `AGY_MOBILE_AUTH_TEMP_DIR` | 隔离临时目录（默认 `<系统临时目录>/antigravity-mobile-auth`） |
| `authCwd` | `AGY_MOBILE_AUTH_CWD` | 登录/探测专用工作目录 |
| `ptyHelperScript` | `AGY_MOBILE_AUTH_PTY_HELPER` | ConPTY 辅助脚本路径（默认自动解析同仓库 `server/pty_login_helper.py`） |
| `cliLogDir` | `AGY_MOBILE_AUTH_CLI_LOG_DIR` | Antigravity CLI 日志目录（默认 `~/.gemini/antigravity-cli/log`） |
| `paseoConfigPath` | `AGY_MOBILE_AUTH_PASEO_CONFIG` | Paseo 配置文件路径（默认 `~/.paseo/config.json`） |
| `snapshotPath` | `AGY_MOBILE_AUTH_SNAPSHOT_PATH` | 可选：本地多账号额度快照 JSON 路径 |
| `desktopPortPath` | `AGY_MOBILE_AUTH_DESKTOP_PORT_PATH` | 可选：本地桌面额度看板 TCP 端口文件路径 |

---

## 本地开发与校验

```powershell
# TypeScript 严格类型检查
npm run typecheck

# TypeScript 单元测试（Node 24+）
npm test

# Python 辅助脚本语法检查与单元测试
python -m py_compile server/pty_login_helper.py
python -m unittest discover -s tests -v

# Paseo 热重载与日志查看
paseo plugin reload antigravity-mobile-auth
paseo plugin logs antigravity-mobile-auth
```

延伸阅读：[架构与设计说明](docs/architecture.md) · [安全策略](SECURITY.md) · [贡献指南](CONTRIBUTING.md)。

---

## 开源协议

基于 [MIT License](LICENSE) 开源。
