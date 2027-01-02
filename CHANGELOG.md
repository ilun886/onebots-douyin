# 更新记录

## 2027-01-02

### 分享视频/评论卡片识别、图文分离 7523 熔断与换行容错

- **抖音分享卡片清晰标注 (`src/route.mjs`)**：
  - 新增 `formatDouyinShareMessage()`，在 `prepareIncomingMessage()` 中识别 `msgType = 8 / 77`（分享抖音视频/图文）与 `msgType = 105` / `aweType = 10500`（分享抖音评论），自动提取原作者、视频标题与评论内容格式化为 `[分享抖音视频(作者: ...): ...]` / `[分享抖音评论(...): ...]`，避免大模型把转发视频当成用户手打文本并消除原始 JSON 刷屏。
- **图文分离 `7523` 熔断 (`src/route.mjs`, `src/install-manager-hook.mjs`)**：
  - 图片/表情发送命中 `7523`（`restricted`）时，不再触发全局熔断或关闭浏览器，改为仅暂停发图 **10 分钟**（支持 `DOUYIN_IMAGE_7523_COOLDOWN_MS` 配置），确保纯文字聊天全程畅通无阻；仅纯文字命中 `7523` 时走 2 分钟全局冷静，`RISK_CONTROL` / `NEED_LOGIN` 维持永久硬熔断。
- **单段文本换行容错 (`src/text.mjs`)**：
  - `normalizeText()` 将偶发段内 `\r\n` 温和规整为单空格，避免因模型输出 `\n\n……` 触发 `cloud_group_requires_single_text_segment` 导致丢句。
- **单元测试 (`test/routing.test.mjs`)**：
  - 新增分享视频/评论格式化、发图独立 10 分钟 `7523` 冷却与单段换行规整单测（共 25 项全部通过）。

## 2026-12-30

### 抖音群友昵称映射与 `@` 名称补全

- **入站发送者与 `@` 提及人名映射 (`src/config.mjs`, `src/route.mjs`)**：
  - 在 `douyin-web-route.json` 新增可选 `userAliases`（同时兼容 `privatePeers` 兜底），在 `prepareIncomingMessage()` 中将抖音纯数字 `sender.name` 自动替换为可读昵称，并为 `at` 消息段补全 `data.name`（及引用消息纯数字昵称兜底），让下游聊天历史与长期记忆准确区分群成员。
- **单元测试 (`test/routing.test.mjs`)**：
  - 新增 `userAliases` 发送者昵称、`at` 目标人名补全与陌生 UID 透传单测（共 23 项全部通过）。

### 抖音发图 1~2 分钟随机间隔节流

- **抖音发图冷却门 (`src/route.mjs`, `src/install-manager-hook.mjs`)**：
  - 新增 `createImageIntervalGate()`：两次抖音发图之间强制保留 **`1 ~ 2 分钟`** 随机间隔（默认 `60s ~ 120s`，支持 `DOUYIN_IMAGE_MIN_INTERVAL_MS` / `DOUYIN_IMAGE_MAX_INTERVAL_MS` 配置），冷却期内跳过多余表情图并静默放行后续文字，避免频繁发图撞 `7523` 且完全不影响 QQ 表情包频率。
  - 触发发图 `7523` 时同步把下一次允许发图时间延后至 2 分钟冷静期结束后的 `1 ~ 2 分钟`，避免解封瞬间被主动表情工具抢跑再次触发限流。
- **单元测试 (`test/routing.test.mjs`)**：
  - 新增发图 `1 ~ 2 分钟` 冷却门单测（共 22 项全部通过）。

### 7523 固定 2 分钟自动恢复与发图/连发随机缓冲

- **`7523` 固定 2 分钟自动冷静恢复 (`src/route.mjs`, `src/install-manager-hook.mjs`)**：
  - 区分熔断等级：`7523_RESTRICTED` 触发后关浏览器固定冷静 **2 分钟**（不递增，支持 `DOUYIN_7523_COOLDOWN_MS` 配置），到期自动合闸恢复发送；`RISK_CONTROL` 与 `NEED_LOGIN` 维持永久硬熔断等待人工处理。
- **发图 / 背靠背连发随机缓冲 (`src/route.mjs`)**：
  - 新增 `computeSendPaceDelayMs()`：仅在发图片或距上次发送完成不足 2.5 秒的背靠背场景下，随机补足 **`1.5 ~ 2.5 秒`** 间隔，并在 `Send timing` 中打印 `paceWaitMs`；不影响首条消息及已自然停顿的文字分段节奏。
- **单元测试 (`test/routing.test.mjs`)**：
  - 补齐 `7523` 固定 2 分钟自愈与随机节流单测（共 21 项全部通过）。

### 入站引用回复、收藏表情识图与空回显过滤修复

- **过滤冗余 `message.update` 通知 (`src/adapter-patch.mjs`, `src/route.mjs`)**：
  - 补丁同步接管 `sdk.on("notice")` 并导出 `allowIncomingNotice()`，丢弃抖音内部同步回执事件 `message.update` 以及非白名单会话通知，彻底消除空内容事件刷屏与长期记忆污染。
- **规范化引用回复消息段 (`src/route.mjs`)**：
  - `prepareIncomingMessage()` 将 `@onebots/adapter-douyin` 输出的 `{ type: "reply", data: { message_id } }` 规范化为标准 OneBot v11 `data.id`，并解析 `referenceInfo.hint` 透传被引用人昵称与原话；若无合法数字 ID 则降级为纯文本引用，彻底解决 AstrBot 报 `Reply.id` 缺失丢消息问题。
- **支持抖音收藏表情包识图与安全降级 (`src/image.mjs`, `src/route.mjs`)**：
  - `imageMime()` 补充识别 `GIF87a`/`GIF89a`；新增 `decodeIncomingEmojiImage()` 从 `msgType=5` 原始 JSON 的 `url.url_list` 安全下载 `.douyinpic.com` 表情图转 `data:` URI 交给大模型识图；无直链的裸路径（如 `ies.fe.effect/...`）优雅降级为 `[表情]` 文本，消除 `FileNotFoundError`。
- **单元测试 (`test/adapter-loader.test.mjs`, `test/routing.test.mjs`)**：
  - 补齐 `notice` 拦截、`reply` 规范化/降级与收藏表情解析单测（共 19 项全部通过）。

## 2026-12-29

### 图片提交弹窗兜底加固与安全重试

- **图片发送加固 (`src/browser.mjs`)**：
  - `shouldAbortRequest` 显式放行 `blob:` 与 `data:` URL，避免资源拦截影响本地图片预览。
  - `submitImage` 补全与 `submitText` 同等级的提交确认：点击前等待「发送（1）」按钮就绪且非禁用并等待 2 个渲染帧；点击后校验弹窗关闭，未关时依次自动切 `js-pointer` 完整指针事件链 → `force-click` → `Enter` 兜底；全部失败时输出按钮诊断、保存 `last-image-submit-fail.png` 并抛出 `image_submit_not_cleared`。
  - 补全 `onSubmitDiag` 上报，日志可完整记录发图复用与兜底信息。
- **发图安全重试与超时抓图 (`src/route.mjs`)**：
  - 捕获 `image_submit_not_cleared`（`modalStillOpen: true`）时先查询 SQLite 回执确认未发出，避免重复发图，确认未发后安全重开页面重试 1 次。
  - 发生回执超时（`Delivery receipt timeout`）时顺手保存 `last-receipt-timeout.png` 现场截图便于定位。
- **回归测试 (`test/browser-smoke.mjs`)**：
  - 新增离线真实 Chromium 场景：验证普通点击被吞时 `submitImage` 自动切 `js-pointer` 关闭弹窗，以及弹窗卡死时准确抛出 `image_submit_not_cleared`。

## 2026-12-28

### 性能优化、风控熔断与生产隔离升级

- **浏览器提速与加固 (`src/browser.mjs`, `src/cli.mjs`)**：
  - 补全 5 项 Chromium 启动参数（`--disable-dev-shm-usage`、`--disable-blink-features=AutomationControlled`、`--disable-gpu`、`--renderer-process-limit=1`、`--mute-audio`）。
  - 发消息模式通过 `context.route` 拦截 `media`、`font`、`image` 及埋点域名；`douyin-web login` 自动关闭图片拦截以正常渲染登录二维码。
  - 新增「是否保存登录信息？」弹窗关闭，以及优先识别风控/滑块（`RISK_CONTROL`）与明确登录框（`NEED_LOGIN`，排除「登录后查看更多」）的阻塞检测。
  - 置顶群点击与发送按钮均补齐 JS 完整指针事件链兜底；移除全页 `querySelectorAll('*')` 扫描，改为仅扫描聊天区底部最近 30 个消息容器并支持本轮热聊盖章免重扫。
  - 单次 `page.evaluate()` 合并发前预检，采用原生 `MutationObserver` 替代 40ms 跨进程轮询，重写清框改用 `editor.fill('')` + `document.execCommand('delete')`。
- **按需并行唤醒、闲置休眠与熔断 (`src/route.mjs`, `src/install-manager-hook.mjs`)**：
  - 移除 30s 后台健康巡检、2 小时强重启及默认 250ms `selfEcho` SQLite 轮询。
  - 在 `allowIncoming()` 放行白名单消息同毫秒异步触发 `prewarmBrowser()`，与 AI 思考并行完成浏览器唤醒与 1 次严格检验；闲置 12 分钟（`DOUYIN_IDLE_TIMEOUT_MS`）自动关闭 Chromium 释放内存。
  - 捕获 `RISK_CONTROL`、`NEED_LOGIN`、`7523` 时立即熔断暂停发送并保存诊断截图。
  - 子进程环境变量白名单补充 `NODE_OPTIONS` 与 `DOUYIN_IDLE_TIMEOUT_MS`。
- **容器编排与验证 (`Dockerfile`, `compose.yaml`, `test/`)**：
  - 切换为外部桥接网络与宿主机 `127.0.0.1:6727` 回环绑定，增加内存/CPU 硬安全阀（`1200m` / `2000m` swap / `2 cpus`）与日志轮转，支持国内加速构建参数同时保持上游 CI 默认兼容。
  - 全部 17 项单元测试、离线 Chromium 冒烟与真群端到端验收通过（空载 0 Chromium / `~170 MiB`，热聊 `readyMs = 0 ms`，文字 `submitMs = 189~472 ms`，表情包 `submitMs = 418 ms`）。

## 2026-12-08

### OneBots 抖音适配器

- 群聊和白名单私聊共用 Chromium 发送队列。私聊可按会话要求触发词，兼容全角 `＠`；网页可在同一页面切换会话，并在提交前校验账号和目标会话。
- 支持通过回执数据库监听账号本人手动发送的文字。启动基线防止历史回放，并用已发送消息 ID、在途文本和可配置的外发前缀过滤机器人自己的回复。
- 加固 Slate 编辑器的光标定位、文本写入和提交检查。浏览器启动、页面校验、提交及关闭均有超时，Linux 上可回收卡住的独立浏览器实例。换页重试限于确认提交开始前。
- 图片改走 Chromium 上传，和文字共用队列。JPG、PNG 上传上限为 5,000,000 字节；GIF 输入上限为 10,000,000 字节，提取首帧转成静态 PNG。发送结果以匹配实际上传内容的回执为准，可见性受限单独报错。
- 支持解密符合条件的抖音入站图片。离线测试覆盖路由、适配器加载、回执、输入与提交、会话切换和 GIF 转码。

### AstrBot 交接记录（反重力）

- SpectreCore 增加抖音与 QQ 的平台上下文。抖音目标群先记历史，再按原生提及或文本触发词决定是否回复，并抑制核心的兜底重复回复。
- 目标抖音群的处理和发送串行化。仓库提供[排队补丁](deploy/spectrecore-queue.patch)，应用到匹配版本的 SpectreCore 源码后，用环境变量 `SPECTRECORE_DOUYIN_GROUP_ID` 指定目标群。其余会话走原有处理流程。
- 认主插件增加抖音主人账号、其他平台账号和跨平台熟人名单，补充登记、删除和查看指令，并修复跨平台身份文案和提及格式。默认人格补充平台与身份识别原则，清理冲突条目。
- 交接期间更新了 AstrBot 的模型服务配置，并验证聊天、识图和记忆相关配置的引用及重连。部署侧的插件原文件、模型服务配置、账号名单和人格数据由各部署自行维护。

### 验证范围

- OneBots 的 14 项单测及 Chromium 离线冒烟通过。群聊已验证超过旧 4 MiB 限制的 PNG 和超过 5 MB 的 GIF 首帧转码，均拿到抖音成功回执。
- 白名单私聊已有旧版本成功回执，当前 GIF 转码版本的私聊端到端验证仍待完成。AstrBot 的回复提速方案尚未实施。
