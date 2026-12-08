# OneBots 抖音云端发送

在一个 OneBots 容器里运行抖音接收和 Chromium 网页发送，AstrBot 负责生成回复。支持一个独立抖音账号、一个指定群和可选的白名单私聊。每次发送接受一段文字或一张图片，GIF 会以静态 PNG 发出。固定的 OneBots 镜像与 `@onebots/adapter-douyin` 1.0.1 配套。派生镜像为网关注册加载器，运行时加载适配器补丁，持久卷里的适配器文件不变。功能变更和 AstrBot 部署交接见[更新记录](CHANGELOG.md)。

## 准备工作区

1. 复制 `.env.example` 为 `.env`，将 `ONEBOTS_DATA_DIR` 指向独立的部署数据目录。Linux 需要 Docker Compose。示例使用主机网络，OneBots 管理台只监听服务器的回环地址。已有 OneBots 在运行时，为测试实例选择不同的 `ONEBOTS_MANAGEMENT_PORT`。
2. 将 [OneBots 配置示例](onebots.example.yaml) 复制到该目录下的 `config.yaml`。填写 AstrBot 的实际 OneBot v11 反向 WebSocket 地址和鉴权令牌。容器外的私有地址以实际部署为准。
3. 将 [发送规则示例](route.example.json) 复制到该目录下的 `douyin-web-route.json`，填写目标账号、抖音昵称及抖音主页显示的抖音号。先保留 `enabled: false`。账号别名须与 `DOUYIN_ISOLATED_ACCOUNT` 一致。
4. 使用 `docker compose up -d --build` 启动。在 OneBots 管理台安装抖音适配器和 OneBot v11，核对活动的抖音适配器版本为 1.0.1。已有部署如改过运行目录里的适配器代码，应在独立数据目录使用干净的扩展版本来验证。

## 登录、检查和启用

1. 在 OneBots 的「待办」里，用目标抖音账号扫码登录。该账号使用自己的登录目录。填写 `senderUid`，即 OneBots 中的抖音用户内部 UID。它与主页显示的 `publicId` 是两个字段。
2. 在服务器终端执行 `docker compose exec onebots douyin-web login`。命令会在持久卷的 `douyin-web/login.png` 更新登录界面。通过已有的私有文件通道查看该图片，在抖音 App 扫码并确认。登录窗口等待约三分钟，结束时会清除图片。如抖音要求在网页里操作额外验证，需要通过服务器的可交互浏览器完成。
3. 填写群名、OneBots 获取的稳定群会话 ID，以及群中新近的一条唯一纯文字。标记用于对照网页中实际选中的群页，初始校验时须能在该群打开时的消息列表找到；群聊推进后也会结合 `im-state.sqlite` 中该群近期消息做动态锚点核对。
4. 运行 `docker compose exec onebots douyin-web check-group`。核对成功后，把 `enabled` 改为 `true`（建议写入临时文件后通过 `mv` 原子替换 `douyin-web-route.json`）。仅指定账号会收到该群事件并发送回复。其他账号在这个群的回复会拦截，个人账号的其他会话也不会交给 AstrBot。

`douyin-web status` 可检查浏览器登录身份。两个账号参与过群测试时，用另一个群成员账号核对送达。抖音返回 `7523` 或可见性受限时，路由会返回失败。未拿到明确回执时会返回结果未知，程序不会自动重发。

## 验证和回滚

```sh
npm ci --ignore-scripts
npm test
docker build -t onebots-douyin:local .
docker run --rm --network none --entrypoint douyin-web onebots-douyin:local smoke
```

如服务器下载 Alpine 软件包较慢，可给镜像构建传入可信仓库的 `ALPINE_MIRROR` 参数。默认使用 Alpine 官方源。

把 `enabled` 改回 `false` 即可暂停这个账号的群收发。镜像切换前先记录当前镜像 digest，并备份部署数据目录。登录态、聊天数据库、令牌和二维码只留在部署目录中。

上游项目：[OneBots](https://github.com/lc-cn/onebots)。
