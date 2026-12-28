# OneBots 抖音云端发送 (`onebots-douyin`)

在一个轻量级 OneBots 容器中实现**「底层协议收消息 + 按需无头 Chromium 网页发消息」**的抖音机器人桥接方案，通过 **OneBot v11 反向 WebSocket** 与 [AstrBot](https://github.com/AstrBotDevs/AstrBot) 对接。

- 固定 OneBots 基础镜像 digest，精准配套 `@onebots/adapter-douyin@1.0.1`。
- 利用 Node.js 24+ 运行时加载钩子（`registerHooks`）热接管收发入口，持久卷内的官方适配器原文件零入侵。
- 支持单个独立抖音账号、置顶目标群聊及可选白名单私聊；每次发送支持纯文字或 JPG/PNG/GIF（GIF 自动抽取首帧转静态 PNG）并核对本地 SQLite 真回执。
- 详细版本演进与交接记录见 [更新记录](CHANGELOG.md)。

---

## 核心架构与工作流程

```mermaid
flowchart LR
    A["抖音协议收消息<br/>(douyin-im)"] --> B["allowIncoming()<br/>白名单与触发词校验"]
    B -->|"并行异步唤醒"| C["prewarmBrowser()<br/>精简 Chromium 进置顶群 + 1次严格检验"]
    B -->|"OneBot v11 反向 WS<br/>ws://astrbot:6200/ws"| D["AstrBot 大脑<br/>大模型思考 + 记忆 + 分段回复"]
    D -->|"下发发送指令"| E["route.mjs 串行队列<br/>复用已盖章标签页"]
    C -.->|"AI 思考期间提前就绪"| E
    E --> F["browser.mjs<br/>合并预检 + MutationObserver<br/>+ JS 指针事件兜底"]
    F --> G["本地 im-state.sqlite<br/>真群号回执核验"]
    G -->|"连续闲置 12 分钟"| H["自动关闭 Chromium<br/>内存回落至 ~170 MiB"]
```

### 核心特性与优化亮点

1. **按需并行唤醒 + 闲置自动休眠**
   - 彻底移除 30 秒后台健康巡检、2 小时强制重启和 250ms 空转 SQLite 轮询。
   - 白名单消息到达瞬间异步触发 `prewarmBrowser()`，与云端大模型思考并行拉起浏览器并完成置顶群校验，抵消冷启动延迟（实测首条发送 `readyMs = 0 ms`）。
   - 连续 12 分钟（`DOUYIN_IDLE_TIMEOUT_MS` 可配）无消息收发自动关闭 Chromium 进程，空载容器内存回落至 `~170 MiB`（零空载浏览器进程）。
2. **精准网络资源拦截与启动加固**
   - 启动参数内置 `--disable-dev-shm-usage`、`--disable-blink-features=AutomationControlled`、`--disable-gpu`、`--renderer-process-limit=1`、`--mute-audio`。
   - 发消息模式下通过 `context.route` 拦截 `media`、`font`、`image`（头像/封面）及统计埋点域名；执行 `douyin-web login` 扫码时自动放行图片以确保二维码正常加载。
3. **置顶群 1 次严格检验 + 热聊高速发送**
   - 浏览器醒来直达 `/chat`，按群名精准定位（防「互动消息 / 抖音小助手」插队），点击受阻自动走完整 JS 指针事件链（`pointerover -> pointerdown -> mousedown -> pointerup -> mouseup -> click`）兜底。
   - 取消全页 `querySelectorAll('*')` 扫描，仅读取聊天区底部最近 30 个消息容器，结合本地 `im-state.sqlite` 真实群号的近期文本锚点完成 1 次严格检验并盖章；本轮热聊免重复扫气泡。
   - 单次 `page.evaluate()` 合并发前预检，采用原生 `MutationObserver` 替代 40ms 跨进程轮询，清框改用 `editor.fill("")` + `document.execCommand('delete')`。
4. **风控熔断与同机资源安全阀**
   - 主动清理「是否保存登录信息？」弹窗；优先识别「安全验证 / 滑块」抛 `RISK_CONTROL`，仅凭明确登录框文案抛 `NEED_LOGIN`（不误伤「登录后查看更多」）。
   - 遇到 `RISK_CONTROL`、`NEED_LOGIN` 或回执 `7523`（可见性受限）立即熔断暂停发送并留存诊断截图，杜绝反复硬撞风控。
   - `compose.yaml` 内置 `mem_limit: 1200m`、`memswap_limit: 2000m`、`cpus: 2`、`NODE_OPTIONS=--max-old-space-size=256` 与日志轮转（`20m × 3`），保障同机其他服务稳定运行。

### 实测性能参考（4C 4G 云服务器）

| 场景 | 空载/预热状态 | `readyMs` | `submitMs` | `totalMs`（含 SQLite 回执） |
| :--- | :--- | :---: | :---: | :---: |
| 空闲休眠态 | 0 Chromium 进程，`~170 MiB` 内存，CPU `< 0.1%` | — | — | — |
| 休眠唤醒首条文字 | 并行预热 `~9.4s`（被 AI 思考覆盖） | **`0 ms`** | **`472 ms`** | `1.57 s` |
| 热聊连续文字 | 复用已盖章标签页，零兜底 | **`0 ms`** | **`189 ~ 206 ms`** | `0.90 ~ 1.30 s` |
| 热聊图片/GIF 表情包 | 首帧自动转 PNG 上传 | **`0 ms`** | **`418 ms`** | `3.11 s` |

---

## 开发中遇到的问题

| 问题 | 处理方式 |
| --- | --- |
| SDK 直接发信易触发 `10509` 或 `7523`（可见性受限）。 | 采用协议收 + 完整版 Chromium 网页发，并按真实群号核对本地 SQLite 回执；命中 `7523` 立即熔断停手，无明确回执不自动重发。 |
| 网页会话定位受同名文本、浮层遮挡和全页 DOM 扫描拖慢影响。 | 置顶目标群 + 底部最近 30 个消息容器锚点检验 + 1 次盖章免重扫 + JS 指针事件链兜底。 |
| 每次发消息冷启动慢、后台常驻又吃内存。 | 改为收消息同毫秒异步并行预热 + 12 分钟闲置自动关闭 Chromium 休眠。 |
| 群聊并发时 AstrBot SpectreCore 可能跳过后续消息。 | 为目标群提供 [SpectreCore 排队补丁](deploy/spectrecore-queue.patch)，按序串行处理触发消息。 |
| 入站抖音图片加密、出站 GIF 兼容受限。 | 自动 `AES-256-GCM` 解密入站图片；出站支持 JPG/PNG（上限 5 MB），GIF（上限 10 MB）提取首帧转静态 PNG。 |

---

## 快速部署指南（Linux + Docker Compose）

### 1. 前置准备
- 准备一台运行 Linux + Docker Compose 的服务器，并确保已存在运行中的 AstrBot（已启用 OneBot v11 反向 WebSocket，如 `6200` 端口）及共用 Docker 网络（如 `snowluma_default`）。
- 在手机或网页抖音里，将目标固定群聊设为**置顶**。

### 2. 准备配置文件

```sh
git clone https://github.com/ilun886/onebots-douyin.git
cd onebots-douyin
mkdir -p data
cp .env.example .env
cp onebots.example.yaml data/config.yaml
cp route.example.json data/douyin-web-route.json
```

1. **编辑 `.env`**：配置 `ONEBOTS_DATA_DIR`、`ONEBOTS_DOCKER_NETWORK`、`DOUYIN_ISOLATED_ACCOUNT` 与 `DOUYIN_IDLE_TIMEOUT_MS`。如在国内服务器构建，可取消注释国内镜像加速参数（`BASE_IMAGE`、`ALPINE_MIRROR`、`NPM_REGISTRY`）。
2. **编辑 `data/config.yaml`**：将 `ws_reverse` 改为同网络 AstrBot 地址（如 `ws://astrbot:6200/ws`）并填写 `access_token`。
3. **编辑 `data/douyin-web-route.json`**：填写目标账号昵称（`accountName`）、主页抖音号（`publicId`）与群名（`group`），先保持 `enabled: false`、`selfEcho.enabled: false`。
4. **构建并启动**：
   ```sh
   docker compose up -d --build
   ```
   > OneBots 管理台严格仅绑定宿主机 `127.0.0.1:6727`，请通过 SSH 隧道（`ssh -N -L 6727:127.0.0.1:6727 <server>`）安全访问，切勿暴露公网。

### 3. 双端登录、校验与启用

1. **协议端扫码登录**：通过 SSH 隧道打开 `http://127.0.0.1:6727`，在「待办」中用目标抖音号扫码登录（如遇抖音二次安全验证，按页面提示链接完成官方验证）。上线后将生成的内部 UID 填入 `douyin-web-route.json` 的 `senderUid`，并填入真实群会话 ID（`thread`）。
2. **网页端扫码登录**：执行 `docker compose exec onebots douyin-web login`，查看持久卷中的 `douyin-web/login.png` 扫码登录。若网页端弹出短信验证/滑块，可通过服务器临时回环 noVNC 可视化窗口拉起同镜像 Chromium 挂载 `/data/douyin-web/profile` 完成人工验证后关闭窗口。
3. **核对群绑定并原子启用**：
   ```sh
   docker compose exec onebots douyin-web status
   docker compose exec onebots douyin-web check-group
   ```
   确认输出「指定账号、群绑定和回执数据库检查通过。」后，将 `data/douyin-web-route.json` 中的 `enabled` 原子切换为 `true` 即可生效。

---

## 本地测试与零风险回滚

### 离线自动化验证（Node.js 24+）

```sh
npm ci --ignore-scripts
npm test
docker build -t onebots-douyin:local .
docker run --rm --network none --entrypoint douyin-web onebots-douyin:local smoke
docker run --rm --network none --user node --shm-size 256m \
  -v "$PWD/test:/opt/onebots-douyin/test:ro" \
  --entrypoint npm onebots-douyin:local run test:browser
```

### 回滚与停机

- **1 秒暂停发送**：将 `data/douyin-web-route.json` 的 `enabled` 改回 `false`。
- **彻底下线零残留**：运行 `docker compose down`（不影响同机运行的 QQ 或 AstrBot）。
- **隐私安全**：`.gitignore` 已严格排除 `.env`、`data/`、`*.sqlite*`、`*.png`、`*.log` 等运行期敏感文件，切勿手动强制提交登录态或令牌。

上游项目：[OneBots](https://github.com/lc-cn/onebots)。
