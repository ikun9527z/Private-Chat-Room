# MyWeChat 聊天室

基于 WebSocket 的实时聊天室，支持群聊、图片/文件分享、语音消息、一对一语音/视频通话、消息持久化、后台管理，以及基于 SenseVoice 的离线语音输入。

## 功能特性

- 实时消息收发与历史消息加载
- 断线自动重连、在线人数与连接状态提示
- 图片与 PDF / Word 文件上传（最大 10MB）
- 语音输入：点击麦克风录音，自动转写为文字填入输入框（单次最长 60 秒）
- 语音消息：点击录音按钮录制，发送后在聊天记录中以语音条展示，可点击播放（单次最长 60 秒）
- 一对一语音通话 / 视频通话：WebSocket 传信令、WebRTC 直连传输音视频
- 基于消息 ID 的实时删除/清空同步
- 管理后台查看、删除、清空聊天记录
- 局域网 HTTPS 访问，桌面与移动端自适应的微信风格界面，跟随系统暗色模式
- 可直接作为 cloudflared 等内网穿透工具的源站：内置不做跳转的明文 HTTP 端口，识别 `X-Forwarded-Proto` / `X-Forwarded-Host` / `Forwarded` 等代理头，公网 HTTPS 下前端自动走 `wss`

## 技术栈

- 前端：原生 JavaScript、WebSocket、WebRTC、AudioWorklet、CSS 变量
- 后端：Node.js、Express、ws、SQLite3
- 通话：WebRTC（P2P 优先，内置 `node-turn` 中继兜底）、WebSocket 信令
- 文件上传：Multer
- 语音识别：SenseVoice（FunASR 模型，经 sherpa-onnx 导出为 ONNX），由 `sherpa-onnx-node` 在本地离线推理，无需 Python 和联网
- HTTPS：`selfsigned` 自动生成本地 CA 与服务端证书

## 快速开始

环境要求：Node.js >= 18

```bash
npm install
```

首次使用语音输入前，需要下载 SenseVoice 模型（约 230MB，只需 `model.int8.onnx` 和 `tokens.txt`）：

```powershell
New-Item -ItemType Directory -Force models
curl.exe -L -o sensevoice.tar.bz2 "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17.tar.bz2"
tar.exe -xjf sensevoice.tar.bz2 -C models
Remove-Item sensevoice.tar.bz2
```

然后启动：

```bash
npm start
```

启动日志会打印本机与局域网访问地址，例如：

```
HTTPS 服务运行在 https://localhost:8443
局域网访问: https://192.168.1.10:8443
明文 HTTP 源站运行在 http://localhost:8761（不跳转，供 cloudflared 等反向代理使用）
HTTP 端口 8080 会自动跳转到 HTTPS（带代理头访问时直接提供服务）
```

- 聊天页面：<https://localhost:8443>
- 管理后台：<https://localhost:8443/admin.html>
- 局域网设备：`https://<本机局域网IP>:8443`（需能访问该端口，必要时放行防火墙）
- 内网穿透源站：`http://localhost:8761`（明文、不跳转，见下一节）

`http://<host>:8080` 会 301 跳转到 HTTPS；但请求里带了反向代理头（`X-Forwarded-Proto` 等）时不再跳转，直接提供页面。语音输入依赖浏览器的安全上下文，直连时必须通过 HTTPS 访问。

## HTTPS 证书

浏览器只允许在 HTTPS 页面调用麦克风，因此服务默认启用 HTTPS。首次启动时会在 `certs/` 下自动生成：

| 文件 | 说明 |
| --- | --- |
| `local-ca.crt` / `local-ca.key` | 本地 CA，用于签发服务端证书，可安装到设备信任列表 |
| `server.crt` / `server.key` | 服务端证书，SAN 覆盖 `localhost`、本机名和当前所有局域网 IPv4 |

处理方式（任选其一）：

1. 直接访问并在浏览器警告页选择"继续前往"（Chrome/Edge 中仍可正常使用麦克风）。
2. 推荐：把 `certs/local-ca.crt` 安装为受信任的根证书，之后同一局域网内的手机/电脑访问都不再提示。
   Windows：双击 `local-ca.crt` → 安装证书 → 本地计算机 → 将证书放入"受信任的根证书颁发机构"。
   Android/iOS：把 `local-ca.crt` 传到设备后安装并信任（iOS 还需在"证书信任设置"中开启完全信任）。
3. 已有自己的证书（如 mkcert 签发）时，通过 `HTTPS_CERT` 和 `HTTPS_KEY` 指定 PEM 文件路径，即可跳过自动生成。

本机 IP 变化后，`server.crt` 会自动按新的 SAN 重新签发，CA 保持不变，无需重新安装信任。删除 `certs/` 目录可强制全部重新生成。

## 通过 cloudflared 做内网穿透

服务内置了一个**不做跳转的明文 HTTP 源站端口**，默认 `8761`，可在项目内的 `config.json` 里改 `httpPort`，也可以用环境变量 `HTTP_PORT` 临时覆盖。页面、接口、WebSocket 都在这个端口上，专门交给 cloudflared（或 nginx / Caddy）转发。

### 快速隧道（临时公网域名，无需登录）

```powershell
# 项目已在另一个终端 npm start 运行
cloudflared tunnel --url http://localhost:8761
```

命令会打印一个形如 `https://xxx.trycloudflare.com` 的域名，直接在浏览器打开即可。链路里各环节的配合方式：

- cloudflared 在公网侧终止 TLS，请求以明文 HTTP + `X-Forwarded-Proto: https`、`X-Forwarded-Host: xxx.trycloudflare.com` 转发给源站。服务端识别这些代理头（同时兼容 RFC 7239 的 `Forwarded: proto=https;host=...`），因此**不会**把公网 https 页面 301 跳到 `https://域名:8443`（那样会直接打不开）。
- 公网页面是 https，前端按当前页面的真实协议自动把 WebSocket 切到 `wss://xxx.trycloudflare.com`，接口与上传地址也用当前协议和主机名，混合内容不会被浏览器拦截。
- cloudflared 支持 WebSocket 升级转发，所以加入聊天、在线列表、发文字、发语音、语音转写、语音播放都能正常工作。

### 命名隧道（固定域名）

`config.yml`：

```yaml
tunnel: <tunnel-id>
credentials-file: C:\Users\<用户名>\.cloudflared\<tunnel-id>.json
ingress:
  - hostname: chat.example.com
    service: http://localhost:8761
  - service: http_status:404
```

```powershell
cloudflared tunnel run <tunnel-name>
```

### 修改源站端口

编辑 `config.json` 后重启服务即可（优先级：环境变量 > `config.json` > 内置默认值）：

```json
{
  "port": 8080,
  "httpsPort": 8443,
  "httpPort": 8761
}
```

`httpPort` 就是这个不做跳转的明文源站端口；改完把 cloudflared 命令里的端口一起改掉。

### 说明与限制

- 也可以写 `cloudflared tunnel --url http://localhost:8080`：8080 侦测到代理头后会直接提供页面而不再跳转。但 8080 的默认职责仍是给局域网浏览器跳转 HTTPS，推荐统一指向 `8761`。
- 想让 8080 本身就成为源站：把 `httpPort` 改成 `8080`（与 `port` 相同），此时不再启动跳转监听。
- 公网域名是 https，属于浏览器要求的"安全上下文"，麦克风录音、语音转写、语音消息因此在公网域名下同样可用。
- 上传体积远低于 Cloudflare 的请求上限（免费版 100MB）：文件 10MB、语音 25MB。
- **WebRTC 音视频通话无法经 cloudflared 转发**：cloudflared 只转 HTTP/WebSocket，通话的媒体流走 UDP（P2P 直连或内置 TURN 中继），隧道既不能承载 UDP，也不能把内网的 TURN(3478) 暴露到公网。表现是：能弹出呼叫、对方能收到来电并接听，但一直停在"连接中"，直到超时提示无法建立连接。需要通话时，请让双方改用 `https://<本机局域网IP>:8443` 直连，并在服务器上放行 UDP 3478 与中继端口段；或在 `RTC_ICE_SERVERS` 里配置一个公网可访问的 TURN 服务。
- 没有 cloudflared 也能验证代理适配：用任意反向代理/脚本带上 `X-Forwarded-Proto: https`、`X-Forwarded-Host: demo.example.com` 请求 `http://localhost:8761`，应得到 200 的聊天页面而不是 301。

## 配置

端口等设置可写在项目内的 `config.json`（与 `server.js` 同目录），环境变量优先级更高：

| 配置文件字段 | 环境变量 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `port` | `PORT` | `8080` | HTTP 端口，默认只用于跳转到 HTTPS（请求带代理头时直接提供页面） |
| `httpsPort` | `HTTPS_PORT` | `8443` | HTTPS 端口（页面、WebSocket、语音接口） |
| `httpPort` | `HTTP_PORT` | `8761` | 明文 HTTP 源站端口，不做跳转，供 cloudflared / nginx 等反向代理转发 |

其余配置通过环境变量：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `ADMIN_TOKEN` | 空 | 管理令牌。设置后访问管理接口需携带 `x-admin-token` 请求头，管理页面会提示输入 |
| `HTTPS_CERT` | 空 | 自定义证书 PEM 路径，与 `HTTPS_KEY` 同时设置时生效 |
| `HTTPS_KEY` | 空 | 自定义私钥 PEM 路径 |
| `SENSEVOICE_MODEL_DIR` | `models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17` | SenseVoice 模型目录 |
| `ASR_NUM_THREADS` | `2` | 语音识别推理线程数 |
| `TURN_PORT` | `3478` | 内置 TURN 中继的 UDP 端口 |
| `TURN_DISABLED` | 空 | 设为 `1` 可关闭内置 TURN，只做 P2P 直连 |
| `TURN_RELAY_IPS` | 首个局域网 IPv4 | 中继使用的本机地址，多个用逗号分隔 |
| `TURN_MIN_PORT` / `TURN_MAX_PORT` | `49152` / `65535` | 中继分配的端口范围，可按防火墙规则收窄 |
| `TURN_DEBUG` | `ERROR` | TURN 日志级别（`INFO` 可排查中继问题） |
| `RTC_ICE_SERVERS` | 空 | JSON 数组，覆盖默认 STUN 配置，例如 `[{"urls":"stun:stun.example.com:3478"}]`；仍会附加内置 TURN |

示例（PowerShell）：

```powershell
$env:HTTPS_PORT=9443
$env:ADMIN_TOKEN="your-secret"
npm start
```

## 语音输入说明

1. 通过 HTTPS 打开聊天页，点击输入框左侧的麦克风按钮开始录音，按钮变为红色并显示计时。
2. 再次点击结束，录音以 16kHz 单声道 WAV 上传到 `/asr`，服务端用 SenseVoice 离线转写。
3. 转写文本会追加到输入框，可编辑后发送；未加入聊天时也可先转写。
4. 单次录音最长 60 秒，超时自动结束；模型首次使用会加载，耗时稍长。

## 语音消息说明

1. 加入聊天后，点击 🎙️ 按钮开始录音，输入区上方出现计时面板。
2. 点击“发送”结束并发送（再次点击 🎙️ 也会结束并发送），点击“取消”放弃本次录音。
3. 录音以 16kHz 单声道 WAV 上传到 `/upload/voice`，随后通过 WebSocket 广播为 `voice` 类型消息。
4. 聊天记录中的语音条可直接点击播放/暂停，显示时长；同一时间只播放一条语音。
5. 单次最长 60 秒，超时自动结束并发送。

## 语音 / 视频通话说明

发起方式（一对一）：

1. 双方都通过 HTTPS 打开聊天页并输入昵称加入聊天。
2. 在任一方的顶部用户栏点击 📞（语音通话）或 📹（视频通话）。
3. 在弹出的在线用户列表中选择对方，等待对方接听。
4. 对方页面出现来电提示，点击“接听”后建立 WebRTC 连接；点击“拒绝”则结束呼叫。
5. 通话中可静音麦克风；视频通话还可关闭摄像头、看到本地小窗；点击“挂断”结束通话。

实现方式：呼叫、接听、拒绝、挂断和 SDP/ICE 信令全部复用现有 WebSocket（`wss`）转发，音视频由浏览器 WebRTC 传输。服务端会启动内置 TURN 中继（`node-turn`，UDP 3478）并通过 `/rtc-config` 下发 ICE 配置：优先 P2P 直连，直连被防火墙/路由器隔离时自动切换中继，媒体在必要时经服务端转发。

为什么需要 TURN：两台设备即使在同一局域网，也可能因 Windows 防火墙、路由器 AP 隔离、不同子网或虚拟网卡导致互相的 UDP 包不可达。此时只看得到「连接中…」，ICE 一直停在 `checking`／`new`。内置 TURN 让双方都能主动连到聊天服务器，由服务器转发媒体。

已知限制：

- 仅支持一对一通话；通话双方必须都在线且停留在聊天页面，关闭页面即挂断。
- 中继需要服务端放行 **UDP 3478** 以及中继端口段（默认 `49152-65535`，可用 `TURN_MIN_PORT`/`TURN_MAX_PORT` 收窄）。若 UDP 被完全封锁，通话仍会失败。
- 直连不通时会占用服务器的上下行带宽做中继，弱设备上视频建议使用较低分辨率。
- 必须通过 HTTPS 访问（浏览器要求安全上下文才能使用麦克风/摄像头）。
- 使用自签证书时，建议先安装并信任 `certs/local-ca.crt`；直接忽略证书警告时，部分浏览器可能禁止调用麦克风/摄像头。
- 移动端浏览器切到后台或锁屏后，通话可能被系统中断。
- 通话信令不做持久化，服务端重启会中断所有进行中的通话。

排查「一直显示连接中」：

1. 确认服务端已重启到最新代码（旧进程不会提供 `/rtc-config`，只能用 host 直连）。
2. 在浏览器打开 `https://<服务器IP>:8443/rtc-config`，应能看到带 `turn:...` 的配置。
3. 在服务器上放行 Windows 防火墙的 **UDP 3478** 和 `TURN_MIN_PORT`~`TURN_MAX_PORT`；可用 `TURN_DEBUG=INFO` 观察中继日志。
4. 若仍失败，说明设备到服务器的 UDP 也被封锁，可在 `RTC_ICE_SERVERS` 中配置 TCP/TLS 的 TURN 服务。

## 项目结构

```
MyWeChat/
├── server.js           # 服务端入口（HTTPS + 明文 HTTP 源站 + HTTP 跳转 + WebSocket）
├── config.json         # 端口等配置（环境变量可覆盖）
├── asr.js              # SenseVoice 模型加载与 WAV 转写
├── index.html          # 聊天主界面
├── admin.html          # 管理后台
├── css/style.css       # 聊天页样式
├── js/chat.js          # 聊天页逻辑（含录音与转写）
├── js/pcm-worklet.js   # AudioWorklet 采集 PCM 音频
├── js/admin.js         # 管理后台逻辑
├── models/             # SenseVoice 模型目录（需自行下载，已 gitignore）
├── certs/              # 自动生成的 HTTPS 证书（已 gitignore）
├── uploads/            # 上传文件目录（自动创建）
└── chat.db             # SQLite 数据库（首次启动自动创建）
```

## 接口说明

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/messages` | 最近 100 条消息 |
| POST | `/upload` | 上传文件（字段名 `file`） |
| POST | `/upload/voice` | 上传语音消息 WAV（字段名 `audio`，16 位 PCM WAV，最大 25MB），返回 `{ "filePath": "/uploads/..." }` |
| POST | `/asr` | 语音转写（字段名 `audio`，16 位 PCM WAV，最大 25MB），返回 `{ "text": "..." }` |
| GET | `/rtc-config` | 通话 ICE 配置，返回 `{ "iceServers": [...] }`（STUN + 内置 TURN，凭据每次启动随机生成） |
| GET | `/admin/messages` | 管理端消息列表（默认 500 条，可用 `?limit=` 调整） |
| DELETE | `/admin/messages/:id` | 删除单条消息及其文件/语音 |
| DELETE | `/admin/messages/all` | 清空全部消息 |

聊天 WebSocket 消息格式：

```json
{ "type": "hello", "nickname": "小明" }
{ "type": "text", "nickname": "小明", "content": "你好" }
{ "type": "file", "nickname": "小明", "content": "/uploads/xxxx.png" }
{ "type": "voice", "nickname": "小明", "content": "/uploads/xxxx.wav" }
```

服务端推送：

```json
{ "type": "presence", "online": 2, "users": [{ "id": "...", "nickname": "小明" }] }
{ "type": "hello-ack", "id": "本连接 ID" }
{ "type": "text" | "file" | "voice", "id": 1, "nickname": "小明", "content": "...", "timestamp": "..." }
```

通话信令（仅在一对已配对的连接间转发，不落库）：

```json
{ "type": "call-request", "to": "对方连接 ID", "callType": "audio" | "video" }
{ "type": "call-accept", "to": "对方连接 ID" }
{ "type": "call-reject", "to": "对方连接 ID", "reason": "rejected" }
{ "type": "call-cancel", "to": "对方连接 ID" }
{ "type": "call-end", "to": "对方连接 ID", "reason": "hangup" }
{ "type": "webrtc-signal", "to": "对方连接 ID", "signal": { "description": { } } }
{ "type": "webrtc-signal", "to": "对方连接 ID", "signal": { "candidate": { } } }
```

服务端推送给对方的类型为 `call-incoming`、`call-accepted`、`call-rejected`、`call-cancelled`、`call-ended`、`webrtc-signal`。

## 安全说明

- 前端使用 `textContent` 渲染消息，避免 XSS
- 上传文件使用随机文件名并校验扩展名，防止路径穿越；语音上传额外校验 WAV 文件头
- 文件和语音消息只接受服务端签发的 `/uploads/` 路径
- 通话信令只在已配对的连接之间转发，拒绝呼叫不在线/忙线用户
- 内置 TURN 凭据每次启动随机生成，仅通过 HTTPS 页面下发；中继端口建议只对局域网开放
- 静态目录禁止访问 `chat.db`、源码、`models/`、`certs/`、依赖等敏感文件
- 明文 HTTP 源站端口（`HTTP_PORT`）不做跳转，供本机反向代理使用；如需对外开放，建议用防火墙限制来源，或改用 HTTPS 域名访问
- `certs/local-ca.key` 和 `server.key` 是私钥，不要对外分发；仅在可信局域网中使用自签证书
- 生产环境建议使用受信任 CA 签发的证书，并设置 `ADMIN_TOKEN`

## 许可证

MIT
