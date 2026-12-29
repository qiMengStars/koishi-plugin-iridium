# koishi-plugin-iridium

> [!NOTE]
> Pure vibe coding.

QQ / OneBot v11 群聊记录持久化与媒体归档服务，向其他 Koishi 插件提供 `ctx.iridium` 查询接口。纯后台运行，不注册群聊指令，也不会主动发送消息。

## 功能

- 记录文本与非文本消息段、引用快照（可调用 `get_msg` 补拉）、撤回标记（查询默认隐藏已撤回消息）
- 展开合并转发及多层嵌套转发（带深度上限与环路保护）
- 记录 Reaction 事件流水与聚合计数
- 记录群名、群头像、成员昵称/群名片/头像的历史快照
- 回填 Bot 自身发送的消息（兼容不推送 `message_sent` 的协议端）
- 媒体按 `SHA-256` 去重存储，图片转码为 WebP；头像豁免清理；按天数（`media_only` / `all`）和容量上限 LRU 清理媒体文件，不删除纯文本记录
- 内置双表 SQLite FTS5（`trigram`）检索，支持组合条件筛选与短词 `LIKE` 回退
- 可选接入 OpenAI 兼容的视觉摘要与云端 ASR 语音转写，均走持久化异步队列

## 环境要求

- Node.js `>= 20`
- Koishi `^4.18.0`
- OneBot v11 适配器
- 可选：`silk-wasm`（用于解码 QQ SILK 语音并调用 ASR）

## 安装

```bash
pnpm add koishi-plugin-iridium
```

## 主要配置

| 配置项 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `scope` | `all` | 采集范围：`all` / `whitelist` / `blacklist` |
| `dbPath` | `data/iridium.db` | SQLite 数据库路径（WAL 模式） |
| `mediaDir` | `data/iridium-media` | 媒体文件目录 |
| `maxDays` | `0` | 媒体保留天数，`0` 表示不限制 |
| `maxSizeMB` | `768` | 媒体目录容量上限（MB），`0` 表示不限制 |
| `cleanupMode` | `media_only` | 过期清理模式：`media_only` / `all` |
| `backfillOnStart` | `true` | 启动时尝试补拉最近群聊历史 |
| `media.downloadVoice` | `true` | 是否下载语音文件 |
| `media.downloadVideo` | `false` | 是否下载视频文件 |
| `media.downloadFiles` | `false` | 是否下载普通群文件 |
| `vision.enabled` | `false` | 是否启用视觉摘要 |
| `asr.enabled` | `false` | 是否启用语音转写 |

## 服务接口（`ctx.iridium`）

下游插件声明 `inject: ['iridium']` 后可调用：

- **查询与统计**：`queryMessages`、`queryLinks`、`searchMessageStats`、`getGuildActivityStats`、`findHotWindows`、`getMessagesAfterSeq`
- **上下文与事件**：`getContextWindow`、`getForwardTree`、`getReplyChain`、`getReactions`、`getGroupEvents`
- **群与成员**：`listGuilds`、`resolveGuildByName`、`resolveUserByName`、`getMemberHistory`、`getGuildHistory`
- **媒体**：`getMediaAsset`、`readMediaBuffer`、`ensureVisionSummary`、`ensureTranscript`

## 开发

```bash
pnpm install
pnpm run typecheck
pnpm run build
pnpm test
```

## 协议

[MIT](./LICENSE)
