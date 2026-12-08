# OneBots 抖音云端发送

在一个 OneBots 容器里运行抖音接收和 Chromium 网页发送，AstrBot 负责生成回复。支持一个独立抖音账号、一个指定群和可选的白名单私聊。每次发送接受一段文字或一张图片，GIF 会以静态 PNG 发出。固定的 OneBots 镜像与 `@onebots/adapter-douyin` 1.0.1 配套。派生镜像为网关注册加载器，运行时加载适配器补丁，持久卷里的适配器文件不变。功能变更和 AstrBot 部署交接见[更新记录](CHANGELOG.md)。

## 开发中遇到的问题

| 问题 | 处理方式 |
| --- | --- |
| SDK 发信曾返回 `10509`，提示升级抖音聊天客户端。网页发图也曾返回 `7523`，表示可见性受限。 | 当前由 Chromium 发送文字和图片，并核对与本次内容、会话和发送方匹配的回执。可见性受限时返回失败，缺少明确回执时返回结果未知，避免自动重发造成重复消息。 |
| 网页会话定位容易受同名文字和页面加载延迟影响，编辑器偶尔无法正确聚焦。 | 提交前校验登录账号和目标会话，用近期消息辅助核对群聊，并检查编辑器中的文本写入和提交状态。 |
| 群聊里已有模型请求时，AstrBot 的 SpectreCore 可能跳过后续消息。 | 为指定群提供 [SpectreCore 排队补丁](deploy/spectrecore-queue.patch)。启用后按顺序处理符合回复条件的消息。 |
| 收到的部分图片需要解密，发图还遇到过大小限制和 GIF 兼容问题。 | 支持符合条件的入站图片解密。出站通过 Chromium 上传 JPG 或 PNG，GIF 提取首帧后转成静态 PNG。 |
| 每次发送都启动浏览器会增加延迟，网页登录也可能过期。 | 复用已校验的群页，并给浏览器操作设置超时。登录过期后可以重新扫码。 |

## 在另一台电脑复现

完整部署以 **Linux 和 Docker Compose** 为准。仓库提供 OneBots 容器的构建文件、依赖锁和配置示例。需要机器人自动回复时，请准备一个可访问的 AstrBot 实例，并配置 OneBot v11 反向 WebSocket 连接。需要复现原部署的自定义人格、记忆或插件行为时，请另行准备对应的 AstrBot 数据和配置。

### 准备工作区

克隆本仓库的默认分支并进入仓库目录。以下是使用默认数据目录的示例。

```sh
mkdir -p data
cp .env.example .env
cp onebots.example.yaml data/config.yaml
cp route.example.json data/douyin-web-route.json
```

1. 在 `.env` 中将 `ONEBOTS_DATA_DIR` 指向部署数据目录。若改用了其他目录，把上面生成的两个配置文件放到该目录。示例使用主机网络，OneBots 管理台只监听服务器的回环地址。已有 OneBots 在运行时，为测试实例选择不同的 `ONEBOTS_MANAGEMENT_PORT`。
2. 在 `config.yaml` 中按 [OneBots 配置示例](onebots.example.yaml) 填写 AstrBot 的 OneBot v11 反向 WebSocket 地址和鉴权令牌。AstrBot 在另一台机器运行时，填写新部署能够访问的地址。
3. 在 `douyin-web-route.json` 中按 [发送规则示例](route.example.json) 填写目标账号、抖音昵称及抖音主页显示的抖音号。先保留 `enabled: false`。账号别名须与 `DOUYIN_ISOLATED_ACCOUNT` 一致。
4. 使用 `docker compose up -d --build` 启动。在 OneBots 管理台安装抖音适配器和 OneBot v11，核对活动的抖音适配器版本为 1.0.1。已有部署如改过运行目录里的适配器代码，应在独立数据目录使用干净的扩展版本来验证。

### 登录、检查和启用

1. 在 OneBots 的「待办」里，用目标抖音账号扫码登录。该账号使用自己的登录目录。填写 `senderUid`，即 OneBots 中的抖音用户内部 UID。它与主页显示的 `publicId` 是两个字段。
2. 在服务器终端执行 `docker compose exec onebots douyin-web login`。命令会在持久卷的 `douyin-web/login.png` 更新登录界面。通过已有的私有文件通道查看该图片，在抖音 App 扫码并确认。登录窗口等待约三分钟，结束时会清除图片。如抖音要求在网页里操作额外验证，需要通过服务器的可交互浏览器完成。
3. 填写群名、OneBots 获取的稳定群会话 ID，以及群中新近的一条唯一纯文字。标记用于对照网页中实际选中的群页，初始校验时须能在该群打开时的消息列表找到；群聊推进后也会结合 `im-state.sqlite` 中该群近期消息做动态锚点核对。
4. 运行 `docker compose exec onebots douyin-web check-group`。核对成功后，把 `enabled` 改为 `true`（建议写入临时文件后通过 `mv` 原子替换 `douyin-web-route.json`）。仅指定账号会收到该群事件并发送回复。其他账号在这个群的回复会拦截，个人账号的其他会话也不会交给 AstrBot。

`douyin-web status` 可检查浏览器登录身份。两个账号参与过群测试时，用另一个群成员账号核对送达。抖音返回 `7523` 或可见性受限时，路由会返回失败。未拿到明确回执时会返回结果未知，程序不会自动重发。

### 检查复现结果

在测试群发一条符合触发规则的消息，依次确认 OneBots 收到事件、AstrBot 生成回复、抖音返回成功回执，以及另一名群成员能看到回复。需要发图时，用一张无个人信息的测试图片重复以上检查。启用白名单私聊后，用测试账号单独核对。已验证过的图片场景见[更新记录](CHANGELOG.md#验证范围)。

## 验证和回滚

本地运行单测需要 Node.js 24 或更新版本。容器冒烟可离线运行，无需抖音登录或 AstrBot。

```sh
npm ci --ignore-scripts
npm test
docker build -t onebots-douyin:local .
docker run --rm --network none --entrypoint douyin-web onebots-douyin:local smoke
```

如服务器下载 Alpine 软件包较慢，可给镜像构建传入可信仓库的 `ALPINE_MIRROR` 参数。默认使用 Alpine 官方源。

把 `enabled` 改回 `false` 即可暂停这个账号的群收发。镜像切换前先记录当前镜像 digest，并备份部署数据目录。登录态、聊天数据库、令牌和二维码只留在部署目录中。

上游项目：[OneBots](https://github.com/lc-cn/onebots)。
