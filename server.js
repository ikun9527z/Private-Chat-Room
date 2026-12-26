const express = require('express');
const http = require('http');
const https = require('https');
const os = require('os');
const net = require('net');
const WebSocket = require('ws');
const sqlite3 = require('sqlite3').verbose();
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const selfsigned = require('selfsigned');
const { transcribeWav, warmup: warmupAsr } = require('./asr');

// 项目内配置文件：端口等设置可以写在 config.json 里，环境变量优先级更高
const CONFIG_FILE = path.join(__dirname, 'config.json');

function readConfigFile() {
    try {
        const parsed = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (error) {
        if (error.code !== 'ENOENT') {
            console.warn(`config.json 读取失败，已按默认值启动: ${error.message}`);
        }
        return {};
    }
}

const fileConfig = readConfigFile();

// 端口优先级：环境变量 > config.json > 内置默认值
function resolvePort(envValue, configValue, fallback) {
    for (const candidate of [envValue, configValue]) {
        const port = Number(candidate);
        if (Number.isInteger(port) && port > 0 && port <= 65535) return port;
    }
    return fallback;
}

const PORT = resolvePort(process.env.PORT, fileConfig.port, 8080);
const HTTPS_PORT = resolvePort(process.env.HTTPS_PORT, fileConfig.httpsPort, 8443);
// 供 cloudflared / nginx 等反向代理直接转发使用的明文 HTTP 端口：不做任何跳转
const HTTP_PORT = resolvePort(process.env.HTTP_PORT, fileConfig.httpPort, 8761);
// 可选管理令牌：设置后管理接口需携带 x-admin-token 请求头（或 ?token=）
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
const UPLOAD_DIR = path.join(__dirname, 'uploads');
const CERT_DIR = path.join(__dirname, 'certs');
const MAX_FILE_SIZE = 10 * 1024 * 1024;
const MAX_AUDIO_SIZE = 25 * 1024 * 1024;
const MAX_NICKNAME_LENGTH = 24;
const MAX_MESSAGE_LENGTH = 4000;
const HISTORY_LIMIT = 100;

// 通话 ICE 配置：内置 TURN 中继 + 公网 STUN，解决设备间直连 UDP 被防火墙/路由器隔离的问题
const TURN_PORT = Number(process.env.TURN_PORT) || 3478;
const TURN_MIN_PORT = Number(process.env.TURN_MIN_PORT) || 49152;
const TURN_MAX_PORT = Number(process.env.TURN_MAX_PORT) || 65535;
const TURN_DISABLED = process.env.TURN_DISABLED === '1';
const TURN_USERNAME = 'mywechat';
const TURN_CREDENTIAL = crypto.randomBytes(12).toString('hex');
const DEFAULT_STUN_SERVERS = [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }
];
let turnServer = null;

function extraIceServers() {
    if (!process.env.RTC_ICE_SERVERS) return [];
    try {
        const parsed = JSON.parse(process.env.RTC_ICE_SERVERS);
        return Array.isArray(parsed) ? parsed : [];
    } catch (err) {
        console.warn('RTC_ICE_SERVERS 不是合法的 JSON，已忽略');
        return [];
    }
}

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// 生成 / 复用本地证书，让局域网内也能通过 HTTPS 访问（浏览器录音需要安全上下文）
function localAddresses() {
    const addresses = new Set();
    Object.values(os.networkInterfaces()).forEach((list) => {
        (list || []).forEach((item) => {
            if (item && item.family === 'IPv4' && !item.internal) {
                addresses.add(item.address);
            }
        });
    });
    return [...addresses];
}

function certificateTargets() {
    return ['localhost', '127.0.0.1', '::1', os.hostname(), ...localAddresses()];
}

function certificateCovers(certText, targets) {
    try {
        const cert = new crypto.X509Certificate(certText);
        if (new Date(cert.validTo).getTime() < Date.now() + 7 * 24 * 3600 * 1000) {
            return false;
        }
        return targets.every((target) => (
            net.isIP(target) ? !!cert.checkIP(target) : !!cert.checkHost(target)
        ));
    } catch (err) {
        return false;
    }
}

async function ensureCertificates() {
    const customCert = process.env.HTTPS_CERT;
    const customKey = process.env.HTTPS_KEY;
    if (customCert && customKey) {
        return {
            key: fs.readFileSync(customKey),
            cert: fs.readFileSync(customCert),
            caPath: null
        };
    }

    fs.mkdirSync(CERT_DIR, { recursive: true });
    const caCertPath = path.join(CERT_DIR, 'local-ca.crt');
    const caKeyPath = path.join(CERT_DIR, 'local-ca.key');
    const certPath = path.join(CERT_DIR, 'server.crt');
    const keyPath = path.join(CERT_DIR, 'server.key');

    let ca = null;
    if (fs.existsSync(caCertPath) && fs.existsSync(caKeyPath)) {
        ca = {
            cert: fs.readFileSync(caCertPath, 'utf8'),
            key: fs.readFileSync(caKeyPath, 'utf8')
        };
    } else {
        const pems = await selfsigned.generate(
            [{ name: 'commonName', value: 'MyWeChat Local CA' }],
            {
                keySize: 2048,
                algorithm: 'sha256',
                notAfterDate: new Date(Date.now() + 3650 * 24 * 3600 * 1000),
                extensions: [
                    { name: 'basicConstraints', cA: true },
                    { name: 'keyUsage', keyCertSign: true, cRLSign: true, digitalSignature: true }
                ]
            }
        );
        ca = { cert: pems.cert, key: pems.private };
        fs.writeFileSync(caCertPath, ca.cert);
        fs.writeFileSync(caKeyPath, ca.key);
    }

    const targets = certificateTargets();
    const altNames = targets.map((target) => (
        net.isIP(target) ? { type: 7, ip: target } : { type: 2, value: target }
    ));

    if (!fs.existsSync(certPath) || !fs.existsSync(keyPath)
        || !certificateCovers(fs.readFileSync(certPath, 'utf8'), targets)) {
        const pems = await selfsigned.generate(
            [{ name: 'commonName', value: os.hostname() || 'localhost' }],
            {
                keySize: 2048,
                algorithm: 'sha256',
                notAfterDate: new Date(Date.now() + 825 * 24 * 3600 * 1000),
                ca,
                extensions: [
                    { name: 'basicConstraints', cA: false },
                    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
                    { name: 'extKeyUsage', serverAuth: true },
                    { name: 'subjectAltName', altNames }
                ]
            }
        );
        fs.writeFileSync(certPath, pems.cert);
        fs.writeFileSync(keyPath, pems.private);
    }

    return {
        key: fs.readFileSync(keyPath),
        cert: fs.readFileSync(certPath),
        caPath: caCertPath
    };
}

const app = express();
// WebRTC 的 SDP 可能比较长，为信令预留更大的帧上限
const wss = new WebSocket.Server({ noServer: true, maxPayload: 256 * 1024 });

// 在线连接与进行中的通话（clientId -> 对端 clientId）
const clients = new Map();
const callPairs = new Map();

const db = new sqlite3.Database(path.join(__dirname, 'chat.db'));
db.serialize(() => {
    db.run(`CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        nickname TEXT,
        content TEXT,
        type TEXT,
        timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);
    db.run('CREATE INDEX IF NOT EXISTS idx_messages_timestamp ON messages (timestamp)');
});

// 统一安全响应头
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
});

// 禁止通过静态目录访问数据库、源码、模型和依赖
const BLOCKED_PATHS = /^\/(?:chat\.db|server\.js|asr\.js|config\.json|package(?:-lock)?\.json|start\.bat|README\.md|\.env|\.git(?:\/|$)|node_modules(?:\/|$)|models(?:\/|$)|certs(?:\/|$)|tmp(?:\/|$))/i;
app.use((req, res, next) => {
    if (BLOCKED_PATHS.test(req.path)) {
        return res.status(403).json({ error: '禁止访问' });
    }
    next();
});

app.use(express.static(__dirname));

// 数据库中的旧记录是 UTC 的 "YYYY-MM-DD HH:MM:SS"，统一补成带时区的 ISO 字符串
function normalizeTimestamp(row) {
    const ts = row.timestamp;
    if (typeof ts === 'string' && !/[zZ]$|[+-]\d{2}:?\d{2}$/.test(ts)) {
        row.timestamp = ts.replace(' ', 'T') + 'Z';
    }
    return row;
}

function removeUploadedFile(publicPath) {
    if (typeof publicPath !== 'string' || !publicPath.startsWith('/uploads/')) return;
    fs.unlink(path.join(UPLOAD_DIR, path.basename(publicPath)), () => {});
}

function broadcast(payload) {
    const data = JSON.stringify(payload);
    wss.clients.forEach((client) => {
        if (client.readyState === WebSocket.OPEN) {
            client.send(data);
        }
    });
}

function broadcastPresence() {
    const users = [];
    clients.forEach((client) => {
        if (client.nickname) users.push({ id: client.clientId, nickname: client.nickname });
    });
    broadcast({ type: 'presence', online: wss.clients.size, users });
}

function sendTo(clientId, payload) {
    const target = clients.get(clientId);
    if (target && target.readyState === WebSocket.OPEN) {
        target.send(JSON.stringify(payload));
    }
}

function sanitizeNickname(value) {
    return typeof value === 'string' ? value.trim().slice(0, MAX_NICKNAME_LENGTH) : '';
}

function releaseCallPair(a, b) {
    if (a && callPairs.get(a) === b) callPairs.delete(a);
    if (b && callPairs.get(b) === a) callPairs.delete(b);
}

function endCallPair(a, b) {
    releaseCallPair(a, b);
    releaseCallPair(b, a);
}

function requireAdmin(req, res, next) {
    if (!ADMIN_TOKEN) return next();
    const token = req.get('x-admin-token') || req.query.token;
    if (token === ADMIN_TOKEN) return next();
    res.status(401).json({ error: '未授权，请提供管理令牌' });
}

// 文件上传：随机文件名避免路径穿越和重名覆盖
const ALLOWED_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.pdf', '.doc', '.docx']);

const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOAD_DIR),
    filename: (req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();
        cb(null, crypto.randomBytes(12).toString('hex') + ext);
    }
});

const upload = multer({
    storage,
    limits: { fileSize: MAX_FILE_SIZE, files: 1 },
    fileFilter: (req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();
        if (!ALLOWED_EXTENSIONS.has(ext)) {
            const error = new Error('不支持的文件类型');
            error.code = 'UNSUPPORTED_FILE_TYPE';
            return cb(error);
        }
        cb(null, true);
    }
});

app.post('/upload', (req, res) => {
    upload.single('file')(req, res, (err) => {
        if (err) {
            if (err.code === 'LIMIT_FILE_SIZE') {
                return res.status(400).json({ error: '文件大小不能超过 10MB' });
            }
            if (err.code === 'UNSUPPORTED_FILE_TYPE') {
                return res.status(400).json({ error: '只支持图片、PDF 和 Word 文档' });
            }
            console.error('文件上传失败:', err);
            return res.status(400).json({ error: '文件上传失败' });
        }
        if (!req.file) {
            return res.status(400).json({ error: '没有文件上传' });
        }
        res.json({ filePath: '/uploads/' + req.file.filename });
    });
});

// 语音转写：接收浏览器录制的 WAV（16k 单声道 16 位），用 SenseVoice 离线识别
const audioUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_AUDIO_SIZE, files: 1 },
    fileFilter: (req, file, cb) => {
        if (path.extname(file.originalname).toLowerCase() !== '.wav') {
            const error = new Error('仅支持 WAV 音频');
            error.code = 'UNSUPPORTED_AUDIO_TYPE';
            return cb(error);
        }
        cb(null, true);
    }
});

app.post('/asr', (req, res) => {
    audioUpload.single('audio')(req, res, async (err) => {
        if (err) {
            if (err.code === 'LIMIT_FILE_SIZE') {
                return res.status(400).json({ error: '录音不能超过 25MB' });
            }
            if (err.code === 'UNSUPPORTED_AUDIO_TYPE') {
                return res.status(400).json({ error: '仅支持 WAV 音频' });
            }
            return res.status(400).json({ error: '音频上传失败' });
        }
        if (!req.file || !req.file.buffer || !req.file.buffer.length) {
            return res.status(400).json({ error: '没有音频数据' });
        }

        try {
            const text = await transcribeWav(req.file.buffer);
            res.json({ text });
        } catch (error) {
            console.error('语音识别失败:', error.message);
            const modelMissing = /未找到 SenseVoice 模型/.test(error.message);
            res.status(modelMissing ? 503 : 500).json({
                error: modelMissing ? error.message : '语音识别失败'
            });
        }
    });
});

// 语音消息：浏览器录制的 WAV 直接落盘，聊天记录里通过 <audio> 播放
const voiceUpload = multer({
    storage: multer.diskStorage({
        destination: (req, file, cb) => cb(null, UPLOAD_DIR),
        filename: (req, file, cb) => {
            cb(null, crypto.randomBytes(12).toString('hex') + '.wav');
        }
    }),
    limits: { fileSize: MAX_AUDIO_SIZE, files: 1 },
    fileFilter: (req, file, cb) => {
        if (path.extname(file.originalname).toLowerCase() !== '.wav') {
            const error = new Error('仅支持 WAV 音频');
            error.code = 'UNSUPPORTED_AUDIO_TYPE';
            return cb(error);
        }
        cb(null, true);
    }
});

app.post('/upload/voice', (req, res) => {
    voiceUpload.single('audio')(req, res, (err) => {
        if (err) {
            if (err.code === 'LIMIT_FILE_SIZE') {
                return res.status(400).json({ error: '语音消息不能超过 25MB' });
            }
            if (err.code === 'UNSUPPORTED_AUDIO_TYPE') {
                return res.status(400).json({ error: '仅支持 WAV 音频' });
            }
            return res.status(400).json({ error: '语音上传失败' });
        }
        if (!req.file) {
            return res.status(400).json({ error: '没有音频数据' });
        }

        // 校验 WAV 头，避免把任意文件伪装成 .wav 存进上传目录
        let header = Buffer.alloc(0);
        try {
            const fd = fs.openSync(req.file.path, 'r');
            header = Buffer.alloc(12);
            fs.readSync(fd, header, 0, 12, 0);
            fs.closeSync(fd);
        } catch (error) {
            header = Buffer.alloc(0);
        }
        if (header.toString('ascii', 0, 4) !== 'RIFF' || header.toString('ascii', 8, 12) !== 'WAVE') {
            fs.unlink(req.file.path, () => {});
            return res.status(400).json({ error: '音频格式无效' });
        }

        res.json({ filePath: '/uploads/' + req.file.filename });
    });
});

// 通话用的 ICE 服务器配置：内置 TURN 中继 + STUN（可用 RTC_ICE_SERVERS 覆盖）
function rtcIceServersFor(req) {
    const custom = extraIceServers();
    const servers = custom.length ? [...custom] : [...DEFAULT_STUN_SERVERS];
    if (turnServer) {
        let address = req.socket.localAddress || hostnameOf(req.headers.host);
        // 本机通过 localhost 访问时，TURN 地址换成可路由的局域网地址
        if (!address || address === '::1' || address.startsWith('127.')) {
            address = localAddresses()[0] || address;
        }
        const host = net.isIPv6(address) ? `[${address}]` : address;
        servers.push({
            urls: [`turn:${host}:${TURN_PORT}?transport=udp`],
            username: TURN_USERNAME,
            credential: TURN_CREDENTIAL
        });
    }
    return servers;
}

app.get('/rtc-config', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ iceServers: rtcIceServersFor(req) });
});

app.get('/messages', (req, res) => {
    db.all(
        'SELECT id, nickname, content, type, timestamp FROM messages ORDER BY id DESC LIMIT ?',
        [HISTORY_LIMIT],
        (err, rows) => {
            if (err) {
                return res.status(500).json({ error: '读取消息失败' });
            }
            res.json(rows.reverse().map(normalizeTimestamp));
        }
    );
});

app.get('/admin/messages', requireAdmin, (req, res) => {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 500, 1), 2000);
    db.all(
        'SELECT id, nickname, content, type, timestamp FROM messages ORDER BY id DESC LIMIT ?',
        [limit],
        (err, rows) => {
            if (err) {
                return res.status(500).json({ error: '读取消息失败' });
            }
            res.json(rows.map(normalizeTimestamp));
        }
    );
});

app.delete('/admin/messages/all', requireAdmin, (req, res) => {
    db.all("SELECT content FROM messages WHERE type IN ('file', 'voice')", (err, rows) => {
        if (err) {
            return res.status(500).json({ error: '删除失败' });
        }
        rows.forEach((row) => removeUploadedFile(row.content));

        db.run('DELETE FROM messages', (err) => {
            if (err) {
                return res.status(500).json({ error: '删除失败' });
            }
            broadcast({ type: 'clear_all' });
            res.json({ message: 'all messages deleted' });
        });
    });
});

app.delete('/admin/messages/:id', requireAdmin, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ error: '无效的消息 ID' });
    }

    db.get('SELECT * FROM messages WHERE id = ?', [id], (err, message) => {
        if (err) {
            return res.status(500).json({ error: '删除失败' });
        }
        if (!message) {
            return res.status(404).json({ error: '消息不存在' });
        }

        db.run('DELETE FROM messages WHERE id = ?', [id], (err) => {
            if (err) {
                return res.status(500).json({ error: '删除失败' });
            }
            if (message.type === 'file' || message.type === 'voice') {
                removeUploadedFile(message.content);
            }
            broadcast({ type: 'delete', messageId: id });
            res.json({ message: 'deleted' });
        });
    });
});

wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.clientId = crypto.randomUUID();
    ws.nickname = '';
    clients.set(ws.clientId, ws);

    ws.on('pong', () => {
        ws.isAlive = true;
    });

    broadcastPresence();

    // 聊天消息：文本 / 文件 / 语音，落库后广播
    function saveAndBroadcast(data) {
        const nickname = ws.nickname || sanitizeNickname(data.nickname);
        const content = typeof data.content === 'string' ? data.content.trim() : '';

        if (!nickname || !content || content.length > MAX_MESSAGE_LENGTH) return;
        // 文件和语音只接受服务端自己签发的上传路径
        if (data.type !== 'text' && !/^\/uploads\/[A-Za-z0-9._-]+$/.test(content)) return;

        const timestamp = new Date().toISOString();
        db.run(
            'INSERT INTO messages (nickname, content, type, timestamp) VALUES (?, ?, ?, ?)',
            [nickname, content, data.type, timestamp],
            function (err) {
                if (err) {
                    console.error('保存消息失败:', err);
                    return;
                }
                broadcast({
                    id: this.lastID,
                    nickname,
                    content,
                    type: data.type,
                    timestamp
                });
            }
        );
    }

    // 通话信令：只在已建立呼叫关系的两个连接之间转发，不落库
    function handleCallSignal(data) {
        const targetId = typeof data.to === 'string' ? data.to : '';
        const target = clients.get(targetId);
        if (!target || target.readyState !== WebSocket.OPEN) {
            if (data.type === 'call-request') {
                sendTo(ws.clientId, { type: 'call-rejected', from: targetId, reason: 'offline' });
            }
            return;
        }

        const callType = data.callType === 'video' ? 'video' : data.callType === 'audio' ? 'audio' : null;

        switch (data.type) {
            case 'call-request': {
                if (!callType || !ws.nickname || !target.nickname) return;
                if (callPairs.has(ws.clientId) || callPairs.has(target.clientId)) {
                    sendTo(ws.clientId, { type: 'call-rejected', from: target.clientId, reason: 'busy' });
                    return;
                }
                callPairs.set(ws.clientId, target.clientId);
                callPairs.set(target.clientId, ws.clientId);
                sendTo(target.clientId, {
                    type: 'call-incoming',
                    from: ws.clientId,
                    fromNickname: ws.nickname,
                    callType
                });
                return;
            }
            case 'call-accept':
                if (callPairs.get(ws.clientId) !== target.clientId) return;
                sendTo(target.clientId, {
                    type: 'call-accepted',
                    from: ws.clientId,
                    nickname: ws.nickname
                });
                return;
            case 'call-reject':
                if (callPairs.get(ws.clientId) !== target.clientId) return;
                endCallPair(ws.clientId, target.clientId);
                sendTo(target.clientId, {
                    type: 'call-rejected',
                    from: ws.clientId,
                    reason: typeof data.reason === 'string' ? data.reason.slice(0, 32) : 'rejected'
                });
                return;
            case 'call-cancel':
                if (callPairs.get(ws.clientId) !== target.clientId) return;
                endCallPair(ws.clientId, target.clientId);
                sendTo(target.clientId, { type: 'call-cancelled', from: ws.clientId });
                return;
            case 'call-end':
                if (callPairs.get(ws.clientId) !== target.clientId) return;
                endCallPair(ws.clientId, target.clientId);
                sendTo(target.clientId, {
                    type: 'call-ended',
                    from: ws.clientId,
                    reason: typeof data.reason === 'string' ? data.reason.slice(0, 32) : 'hangup'
                });
                return;
            case 'webrtc-signal': {
                if (callPairs.get(ws.clientId) !== target.clientId) return;
                const signal = data.signal;
                if (!signal || typeof signal !== 'object') return;
                sendTo(target.clientId, {
                    type: 'webrtc-signal',
                    from: ws.clientId,
                    signal
                });
                return;
            }
            default:
                return;
        }
    }

    ws.on('message', (raw) => {
        let data;
        try {
            data = JSON.parse(raw.toString());
        } catch (err) {
            return;
        }
        if (!data || typeof data !== 'object') return;

        switch (data.type) {
            case 'hello':
                ws.nickname = sanitizeNickname(data.nickname);
                sendTo(ws.clientId, { type: 'hello-ack', id: ws.clientId });
                broadcastPresence();
                return;
            case 'text':
            case 'file':
            case 'voice':
                saveAndBroadcast(data);
                return;
            case 'call-request':
            case 'call-accept':
            case 'call-reject':
            case 'call-cancel':
            case 'call-end':
            case 'webrtc-signal':
                handleCallSignal(data);
                return;
            default:
                return;
        }
    });

    ws.on('close', () => {
        const peer = callPairs.get(ws.clientId);
        if (peer) {
            sendTo(peer, { type: 'call-ended', from: ws.clientId, reason: 'peer-left' });
            endCallPair(ws.clientId, peer);
        }
        clients.delete(ws.clientId);
        broadcastPresence();
    });
    ws.on('error', () => {});
});

// 清理失活连接
const heartbeat = setInterval(() => {
    wss.clients.forEach((ws) => {
        if (ws.isAlive === false) return ws.terminate();
        ws.isAlive = false;
        ws.ping();
    });
}, 30000);

wss.on('close', () => clearInterval(heartbeat));

function hostnameOf(hostHeader) {
    const host = String(hostHeader || 'localhost').trim();
    if (host.startsWith('[')) {
        const end = host.indexOf(']');
        return end === -1 ? host : host.slice(0, end + 1);
    }
    return host.split(':')[0];
}

/* ------------------------------------------------------------------ */
/* 反向代理（cloudflared / nginx / Caddy 等）请求头解析                  */
/* ------------------------------------------------------------------ */

// 取逗号分隔请求头的第一个值，例如 `https, http` -> `https`
function firstHeaderValue(value) {
    const raw = Array.isArray(value) ? value[0] : value;
    return typeof raw === 'string' ? raw.split(',')[0].trim() : '';
}

// RFC 7239: Forwarded: for=203.0.113.7;proto=https;host=chat.example.com
function parsedForwarded(req) {
    const params = {};
    const header = Array.isArray(req.headers.forwarded) ? req.headers.forwarded[0] : req.headers.forwarded;
    if (typeof header !== 'string') return params;

    firstHeaderValue(header).split(';').forEach((pair) => {
        const index = pair.indexOf('=');
        if (index === -1) return;
        const key = pair.slice(0, index).trim().toLowerCase();
        let value = pair.slice(index + 1).trim();
        if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
        // 同一请求可能被多级代理追加，第一个才是客户端侧的真实值
        if (key && value && !(key in params)) params[key] = value;
    });
    return params;
}

function hasProxyHeaders(req) {
    const headers = req.headers;
    return Boolean(
        headers['x-forwarded-proto'] || headers['x-forwarded-host'] || headers.forwarded
        || headers['x-forwarded-for'] || headers['x-real-ip'] || headers['cf-connecting-ip']
    );
}

// 浏览器地址栏里真实的协议：HTTPS 直连或反向代理终止 TLS 后，都算 https
function clientIsSecure(req) {
    const proto = (firstHeaderValue(req.headers['x-forwarded-proto']) || parsedForwarded(req).proto || '')
        .toLowerCase();
    if (proto === 'https') return true;
    if (proto === 'http') return false;
    // 只带其它代理头时，TLS 由前级代理负责，按安全连接处理，避免产生无效跳转
    if (hasProxyHeaders(req)) return true;
    return Boolean(req.socket && req.socket.encrypted);
}

// 浏览器侧访问的主机（可能带端口），优先取代理透传的域名
function clientHostHeader(req) {
    return firstHeaderValue(req.headers['x-forwarded-host'])
        || parsedForwarded(req).host
        || req.headers.host
        || 'localhost';
}

function startTurnServer() {
    if (TURN_DISABLED) {
        console.log('TURN 中继已禁用（TURN_DISABLED=1），通话仅尝试 P2P 直连');
        return;
    }
    try {
        const Turn = require('node-turn');
        // 优先只用一个主局域网地址做中继，避免多网卡（如 Hyper-V 虚拟网卡）路由不通
        const relayIps = process.env.TURN_RELAY_IPS
            ? process.env.TURN_RELAY_IPS.split(',').map((ip) => ip.trim()).filter(Boolean)
            : localAddresses().slice(0, 1);
        turnServer = new Turn({
            authMech: 'long-term',
            credentials: { [TURN_USERNAME]: TURN_CREDENTIAL },
            realm: 'mywechat.local',
            listeningPort: TURN_PORT,
            listeningIps: ['0.0.0.0'],
            minPort: TURN_MIN_PORT,
            maxPort: TURN_MAX_PORT,
            ...(relayIps.length ? { relayIps } : {}),
            debugLevel: process.env.TURN_DEBUG || 'ERROR'
        });
        turnServer.start();
        console.log(`TURN 中继服务运行在 udp://0.0.0.0:${TURN_PORT}`);
    } catch (error) {
        turnServer = null;
        console.warn('TURN 中继启动失败，通话将仅尝试 P2P 直连:', error.message);
    }
}

function handleUpgrade(req, socket, head) {
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
}

function listen(server, port) {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '0.0.0.0', resolve);
    });
}

async function main() {
    const { key, cert, caPath } = await ensureCertificates();
    startTurnServer();

    const httpsServer = https.createServer({ key, cert }, app);
    httpsServer.on('upgrade', handleUpgrade);

    // 明文 HTTP 源站：不跳转，直接提供页面、接口和 WebSocket，供 cloudflared 等反向代理转发
    const proxyServer = http.createServer(app);
    proxyServer.on('upgrade', handleUpgrade);

    await listen(httpsServer, HTTPS_PORT);
    await listen(proxyServer, HTTP_PORT);

    let redirectServer = null;
    if (PORT !== HTTP_PORT) {
        redirectServer = http.createServer((req, res) => {
            // 经反向代理访问时浏览器侧已经是 HTTPS（或由代理负责 TLS），再跳转会让公网域名失效
            if (clientIsSecure(req)) {
                app(req, res);
                return;
            }
            const suffix = HTTPS_PORT === 443 ? '' : `:${HTTPS_PORT}`;
            res.writeHead(301, { Location: `https://${hostnameOf(clientHostHeader(req))}${suffix}${req.url}` });
            res.end();
        });
        redirectServer.on('upgrade', handleUpgrade);
        await listen(redirectServer, PORT);
    }

    console.log(`HTTPS 服务运行在 https://localhost:${HTTPS_PORT}`);
    localAddresses().forEach((ip) => {
        console.log(`局域网访问: https://${ip}:${HTTPS_PORT}`);
    });
    console.log(`明文 HTTP 源站运行在 http://localhost:${HTTP_PORT}（不跳转，供 cloudflared 等反向代理使用）`);
    if (redirectServer) {
        console.log(`HTTP 端口 ${PORT} 会自动跳转到 HTTPS（带代理头访问时直接提供服务）`);
    } else {
        console.log(`HTTP 端口 ${PORT} 已用作明文源站，不再自动跳转到 HTTPS`);
    }
    if (caPath) {
        console.log(`本地 CA 证书: ${caPath}（安装并信任后可消除浏览器警告）`);
    }
    console.log('首次语音识别会加载 SenseVoice 模型，请稍候…');
    warmupAsr();
}

main().catch((err) => {
    console.error('服务启动失败:', err);
    process.exit(1);
});
