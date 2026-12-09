# Agents Anywhere 远程助手 (2.2 协议)

## 用途 / What it is

本插件让手机端 Agents Anywhere 通过 **Agent Server 2.2.0** 协议连接本机 PI-Desktop：查看会话列表、创建会话、发送指令、中止任务。

This plugin connects PI-Desktop to the Agents Anywhere mobile app using the **Agent Server 2.2.0** protocol. It lists sessions, creates sessions, sends messages and interrupts tasks.

## 为什么新增 / Why a new plugin

本插件是新增的独立插件，不是 `pi.agents-anywhere` 的更新版。原插件长期不更新，已无法兼容当前服务端。

- 原插件 `pi.agents-anywhere` 1.0.3 仍使用已停用的 `wss://HOST/connector/v2/rpc`，Agent Server 2.2.0 返回 **403**。
- 其默认域名 `api.agents-anywhere.com` 无 DNS 记录。
- 它调用不存在的 `pi.storage` 与 `pi.bus` API，启动时抛 `TypeError` 并崩溃。
- 原插件使用不同 ID，市场更新通道不会替换它，等待上游修复无法解决协议废弃。

因此本插件以新 ID `local.agents-anywhere-v2` 重新实现 2.2.0 协议，不修改、不 fork 原插件。

This is a new independent plugin, not an update to `pi.agents-anywhere`. The original plugin has not been updated and is no longer compatible with the current server. It still calls the retired `wss://HOST/connector/v2/rpc` endpoint, which returns HTTP 403 on Agent Server 2.2.0. Its default host `api.agents-anywhere.com` has no DNS record. It calls non-existent `pi.storage` and `pi.bus` APIs and crashes on load with a `TypeError`. The original uses a different plugin ID, so the marketplace update channel cannot replace it. This plugin therefore ships under a new ID with a fresh 2.2.0 implementation and does not modify or fork the original.

新版握手：

```
POST https://web.agents-anywhere.com/api/v2/connector/auth
     Authorization: Connector <connectorId>:<connectorToken>
  -> { "accessToken": "...", "expiresIn": 3600 }

WSS  wss://web.agents-anywhere.com/api/v2/connector/ws
     Authorization: Bearer <accessToken>
     X-Device-OS: windows
```

帧格式：

```
request      {"id":"rpc_...","type":"request","method":"runtime.discover","params":{}}
response     {"id":"rpc_...","type":"response","ok":true,"result":{...}}
notification {"type":"notification","method":"connector.heartbeat","params":{}}
```

## 不是什么 / What it is not

- 它不是应用内置的 `@agents-anywhere/dsh-bridge-next` 连接器，不启动 `anywhere-cli` 进程。
- 它不提供完整时间线同步、附件、审批交互、终端中继。
- 它不读取或写入 `~/.agents-anywhere` 目录。

## 配置 / Configuration

1. 在侧边栏点击「远程助手」，或运行命令「远程助手 v2：打开面板」。
2. 在手机端「使用命令行连接」复制整行命令，粘贴到面板并点击「识别并建立连接」。
3. 或手动填写 `serverUrl`、`connectorId`、`connectorToken`、`deviceName`，点击「保存并立即连接」。
4. 状态变为「在线」即连接成功。

默认 `serverUrl` 为 `https://web.agents-anywhere.com`。

## 权限与数据流 / Permissions and data flow

| 项 | 说明 |
| --- | --- |
| `ui.panel` | 打开配置面板 |
| `ui.view` | 侧边栏「远程助手」入口 |
| 出网实现 | Node 内置 `https`，不调用 `pi.net.fetch`；`net.domains` 声明目标域名 |
| `desktop.control` | 调用 `session/collaboration/*` 桥接会话操作 |
| 网络目标 | 仅 `web.agents-anywhere.com`、`api.agents-anywhere.com` |
| 凭据 | `serverUrl` / `connectorId` / `connectorToken` / `deviceName` 保存在本机插件设置；不进入面板 HTML 之外的日志 |
| 传输 | HTTPS + WSS，客户端帧带掩码 |

远程指令复用本地会话权限，不绕过宿主边界。

## 实现说明 / Implementation

`ws-client.js` 使用 Node 内置 `https` / `crypto` 实现 WebSocket 升级、帧编解码、掩码、心跳与分片，不依赖第三方 `ws` 包或宿主 `pi.net.websocket` 事件契约。

`main.js` 导出 `onLoad` / `onUnload` / `onPanelInvoke`，面板通过 `window.pluginBridge.invoke` 通信。

模型目录（`runtime.modelCatalog`）按 Agent Server 2.2.0 官方线上格式输出：每个模型带 `displayName`、`reasoningItems`（来自宿主的 `thinkingLevels`）、按供应商分组的 `group`，以及与 `protocol_selection_id()` 一致的 `selectionId`。`runtime.discover` 的能力表声明 `modelCatalog: true`，连接建立后通过 `protocol.capabilitiesUpdated` 上报 `catalog.model` / `catalog.effort`，手机端才会显示并拉取模型列表。模型来自 `pi.models.list()` 的真实行结构（`key`/`label`/`alias`/`isDefault`/`thinkingLevels`/`providerName`）；仅缓存非空结果 60 秒，失败回退单个默认条目。

远程会话操作走未门控的 desktop 通道：`session/create` 创建会话（与桌面 UI 相同），`agent/prompt` 投递首个任务和后续消息，`agent/abort` 中止回合，`session/list` 读取会话列表。宿主把 `session/collaboration/spawn` 和 `send` 限制为活跃 Agent 工具调用上下文，远程请求使用它们只会得到 PERMISSION_DENIED，因此不再使用。

## 主题适配 / Theme

`views/panel.html` 使用宿主注入的 `--pi-bg`、`--pi-fg`、`--pi-card-bg`、`--pi-border`、`--pi-muted-fg`、`--pi-font-family` 变量跟随明暗主题，并监听 `appearance:changed` 与 `app.getAppearance` 设置 `data-base`。输入框、日志框、幽灵按钮与状态徽章用 `color-mix()` 从主题色派生，不保留固定深色值。
