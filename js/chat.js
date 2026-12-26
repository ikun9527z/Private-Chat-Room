let ws = null;
let currentUser = null;
let myClientId = null;
let onlineUsers = [];
let connectionState = 'connecting';
let reconnectTimer = null;
let reconnectDelay = 1000;
const renderedIds = new Set();
const MAX_FILE_SIZE = 10 * 1024 * 1024;
const MAX_MESSAGE_LENGTH = 4000;
const MAX_RECORD_SECONDS = 60;
const MAX_VOICE_SECONDS = 60;
const ASR_SAMPLE_RATE = 16000;
let recorder = null;
let voiceRecorder = null;
let currentVoiceAudio = null;

// 页面可能被 cloudflared 等反向代理以公网 HTTPS 域名暴露，接口与 WebSocket 地址
// 统一按当前页面的真实协议推导：https 页面自动使用 wss，路径前缀也一并保留
const PAGE_BASE = new URL('./', document.baseURI);

function apiUrl(target) {
    return new URL(String(target || '').replace(/^\/+/, ''), PAGE_BASE).href;
}

function websocketUrl() {
    const protocol = PAGE_BASE.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${protocol}//${PAGE_BASE.host}${PAGE_BASE.pathname}`;
}

document.addEventListener('DOMContentLoaded', () => {
    document.getElementById('join-btn').addEventListener('click', joinChat);
    document.getElementById('send-btn').addEventListener('click', sendMessage);
    document.getElementById('file-upload').addEventListener('change', handleFileUpload);
    document.getElementById('mic-btn').addEventListener('click', toggleRecording);
    document.getElementById('voice-btn').addEventListener('click', toggleVoiceRecording);
    document.getElementById('voice-cancel-btn').addEventListener('click', () => stopVoiceRecording(true));
    document.getElementById('voice-send-btn').addEventListener('click', () => stopVoiceRecording(false));
    document.getElementById('audio-call-btn').addEventListener('click', () => openCallPicker('audio'));
    document.getElementById('video-call-btn').addEventListener('click', () => openCallPicker('video'));
    document.getElementById('call-picker-close').addEventListener('click', hideCallPicker);
    document.getElementById('incoming-accept').addEventListener('click', acceptIncomingCall);
    document.getElementById('incoming-reject').addEventListener('click', rejectIncomingCall);
    document.getElementById('call-hangup-btn').addEventListener('click', hangupCall);
    document.getElementById('call-mute-btn').addEventListener('click', toggleMute);
    document.getElementById('call-camera-btn').addEventListener('click', toggleCamera);
    document.getElementById('logout-btn').addEventListener('click', logout);

    const nicknameInput = document.getElementById('nickname');
    nicknameInput.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') joinChat();
    });

    const messageInput = document.getElementById('message-input');
    messageInput.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
            event.preventDefault();
            sendMessage();
        }
    });

    const savedUser = localStorage.getItem('chatUser');
    if (savedUser) {
        try {
            const user = JSON.parse(savedUser);
            if (user && typeof user.nickname === 'string' && user.nickname.trim()) {
                currentUser = { nickname: user.nickname.trim() };
                document.querySelector('.profile-section').style.display = 'none';
                showUserBar();
            }
        } catch (err) {
            localStorage.removeItem('chatUser');
        }
    }

    connect();
    loadRtcConfig();
});

// 预加载服务端下发的 ICE 配置（内置 TURN 中继 + STUN）
let rtcConfigPromise = null;

function loadRtcConfig() {
    if (!rtcConfigPromise) {
        rtcConfigPromise = fetch(apiUrl('/rtc-config'), { cache: 'no-store' })
            .then((response) => (response.ok ? response.json() : {}))
            .catch(() => ({}))
            .then((config) => (config && Array.isArray(config.iceServers) ? config.iceServers : []));
    }
    return rtcConfigPromise;
}

function connect() {
    clearTimeout(reconnectTimer);
    setConnectionState('connecting');

    ws = new WebSocket(websocketUrl());

    ws.addEventListener('open', () => {
        reconnectDelay = 1000;
        setConnectionState('online');
        sendHello();
        loadHistory();
    });

    ws.addEventListener('message', (event) => {
        let data;
        try {
            data = JSON.parse(event.data);
        } catch (err) {
            return;
        }
        if (!data || typeof data !== 'object') return;

        switch (data.type) {
            case 'delete':
                removeMessage(data.messageId);
                break;
            case 'clear_all':
                clearMessages();
                break;
            case 'presence':
                onlineUsers = Array.isArray(data.users) ? data.users : [];
                updateOnline(data.online);
                break;
            case 'hello-ack':
                myClientId = data.id;
                break;
            case 'text':
            case 'file':
            case 'voice':
                displayMessage(data);
                break;
            case 'call-incoming':
                onIncomingCall(data);
                break;
            case 'call-accepted':
                onCallAccepted(data);
                break;
            case 'call-rejected':
                onCallRejected(data);
                break;
            case 'call-cancelled':
                onCallCancelled(data);
                break;
            case 'call-ended':
                onCallEnded(data);
                break;
            case 'webrtc-signal':
                onWebrtcSignal(data);
                break;
        }
    });

    ws.addEventListener('close', () => {
        setConnectionState('offline');
        myClientId = null;
        onSocketClosed();
        scheduleReconnect();
    });

    ws.addEventListener('error', () => ws.close());
}

function scheduleReconnect() {
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connect, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, 15000);
}

function setConnectionState(state) {
    connectionState = state;
    const status = document.getElementById('connection-status');
    if (!status) return;
    status.dataset.state = state;
    status.textContent = state === 'online'
        ? '已连接'
        : state === 'connecting'
            ? '连接中…'
            : '已断开，重连中…';
}

async function loadHistory() {
    try {
        const response = await fetch(apiUrl('/messages'), { cache: 'no-store' });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        const messages = await response.json();
        if (!Array.isArray(messages)) return;

        clearMessages();
        messages.forEach((message) => displayMessage(message));
    } catch (error) {
        console.error('获取历史消息失败:', error);
    }
}

function displayMessage(message) {
    if (!message || typeof message.content !== 'string') return;

    const id = message.id != null ? String(message.id) : null;
    if (id) {
        if (renderedIds.has(id)) return;
        renderedIds.add(id);
    }

    const nickname = typeof message.nickname === 'string' && message.nickname
        ? message.nickname
        : '匿名用户';
    const isSelf = !!currentUser && nickname === currentUser.nickname;
    const isFile = message.type === 'file';
    const isVoice = message.type === 'voice';

    if ((isFile || isVoice) && !message.content.startsWith('/uploads/')) return;

    const messagesContainer = document.getElementById('messages');
    const wrapper = document.createElement('div');
    wrapper.className = 'message' + (isSelf ? ' self' : '');
    wrapper.dataset.nickname = nickname;
    if (id) wrapper.dataset.messageId = id;

    const avatar = document.createElement('div');
    avatar.className = 'message-avatar avatar-letter';
    avatar.textContent = nickname.charAt(0).toUpperCase();
    avatar.style.background = avatarColor(nickname);

    const content = document.createElement('div');
    content.className = 'message-content';

    const meta = document.createElement('div');
    meta.className = 'message-meta';

    const nicknameEl = document.createElement('span');
    nicknameEl.className = 'message-nickname';
    nicknameEl.textContent = nickname;

    const timeEl = document.createElement('span');
    timeEl.className = 'message-time';
    timeEl.textContent = formatTime(message.timestamp);

    meta.append(nicknameEl, timeEl);

    const bubble = document.createElement('div');
    bubble.className = 'message-bubble';

    if (isVoice) {
        bubble.appendChild(createVoicePlayer(apiUrl(message.content)));
    } else if (isFile) {
        if (/\.(jpg|jpeg|png|gif|webp)$/i.test(message.content)) {
            const image = document.createElement('img');
            image.className = 'message-image';
            image.src = apiUrl(message.content);
            image.alt = '图片消息';
            image.loading = 'lazy';
            image.addEventListener('click', () => {
                window.open(apiUrl(message.content), '_blank', 'noopener');
            });
            bubble.appendChild(image);
        } else {
            const link = document.createElement('a');
            link.className = 'message-file-link';
            link.href = apiUrl(message.content);
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            link.textContent = '📎 查看文件';
            bubble.appendChild(link);
        }
    } else {
        const text = document.createElement('div');
        text.className = 'message-text';
        text.textContent = message.content;
        bubble.appendChild(text);
    }

    content.append(meta, bubble);
    wrapper.append(avatar, content);
    messagesContainer.appendChild(wrapper);
    messagesContainer.scrollTop = messagesContainer.scrollHeight;
}

function avatarColor(name) {
    let hash = 0;
    for (let i = 0; i < name.length; i++) {
        hash = (hash * 31 + name.charCodeAt(i)) % 360;
    }
    return `hsl(${hash}, 62%, 52%)`;
}

function formatTime(timestamp) {
    if (!timestamp) return '';
    let value = timestamp;
    if (typeof value === 'string' && !/[zZ]$|[+-]\d{2}:?\d{2}$/.test(value)) {
        value = value.replace(' ', 'T') + 'Z';
    }
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';

    const pad = (num) => String(num).padStart(2, '0');
    const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
    if (date.toDateString() === new Date().toDateString()) {
        return time;
    }
    return `${date.getMonth() + 1}月${date.getDate()}日 ${time}`;
}

function joinChat() {
    const input = document.getElementById('nickname');
    const nickname = input.value.trim();

    if (!nickname) {
        alert('请输入昵称');
        return;
    }
    if (nickname.length > 24) {
        alert('昵称不能超过 24 个字符');
        return;
    }

    currentUser = { nickname };
    localStorage.setItem('chatUser', JSON.stringify(currentUser));

    document.querySelector('.profile-section').style.display = 'none';
    showUserBar();
    markSelfMessages();
    sendHello();
    document.getElementById('message-input').focus();
}

function showUserBar() {
    const userBar = document.getElementById('user-bar');
    if (!userBar || !currentUser) return;

    const avatar = document.getElementById('user-bar-avatar');
    avatar.textContent = currentUser.nickname.charAt(0).toUpperCase();
    avatar.style.background = avatarColor(currentUser.nickname);

    document.getElementById('user-bar-nickname').textContent = currentUser.nickname;
    userBar.style.display = 'flex';
    setConnectionState(connectionState);
}

function markSelfMessages() {
    if (!currentUser) return;
    document.querySelectorAll('#messages .message').forEach((element) => {
        element.classList.toggle('self', element.dataset.nickname === currentUser.nickname);
    });
}

function logout() {
    localStorage.removeItem('chatUser');
    currentUser = null;
    sendHello();

    document.querySelector('.profile-section').style.display = 'flex';
    document.getElementById('user-bar').style.display = 'none';

    const nicknameInput = document.getElementById('nickname');
    nicknameInput.value = '';
    nicknameInput.focus();

    // 退出后不再把自己曾经发送的消息标记为“我”
    document.querySelectorAll('#messages .message.self').forEach((element) => {
        element.classList.remove('self');
    });
}

function sendMessage() {
    if (!currentUser) {
        alert('请先加入聊天');
        return;
    }
    if (!ws || ws.readyState !== WebSocket.OPEN) {
        alert('连接已断开，正在重连，请稍后再试');
        return;
    }

    const input = document.getElementById('message-input');
    const content = input.value.trim();
    if (!content) return;
    if (content.length > MAX_MESSAGE_LENGTH) {
        alert('消息内容不能超过 4000 个字符');
        return;
    }

    ws.send(JSON.stringify({
        type: 'text',
        content,
        nickname: currentUser.nickname
    }));

    input.value = '';
    input.focus();
}

async function toggleRecording() {
    if (recorder) {
        stopRecording();
        return;
    }
    await startRecording();
}

async function startRecording() {
    const micBtn = document.getElementById('mic-btn');
    if (!window.isSecureContext || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        alert('语音输入需要 HTTPS 访问，请使用启动日志中的 https:// 局域网地址');
        return;
    }

    micBtn.disabled = true;
    let stream = null;
    try {
        stream = await navigator.mediaDevices.getUserMedia({
            audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true }
        });

        let context;
        try {
            context = new AudioContext({ sampleRate: ASR_SAMPLE_RATE });
        } catch (err) {
            context = new AudioContext();
        }
        if (context.state === 'suspended') await context.resume();
        if (!context.audioWorklet) throw new Error('当前浏览器不支持录音所需的 AudioWorklet');

        await context.audioWorklet.addModule('js/pcm-worklet.js');
        const source = context.createMediaStreamSource(stream);
        const node = new AudioWorkletNode(context, 'pcm-capture', {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            outputChannelCount: [1]
        });
        // 让节点持续被音频图拉取，同时避免把麦克风声音外放
        const mute = context.createGain();
        mute.gain.value = 0;
        source.connect(node);
        node.connect(mute);
        mute.connect(context.destination);

        const input = document.getElementById('message-input');
        recorder = {
            stream,
            context,
            source,
            node,
            mute,
            sampleRate: context.sampleRate,
            chunks: [],
            startedAt: Date.now(),
            originalPlaceholder: input.placeholder,
            timer: null,
            stopTimer: null
        };
        node.port.onmessage = (event) => {
            if (recorder && event.data) recorder.chunks.push(event.data);
        };

        input.placeholder = '录音中… 00:00（再次点击结束）';
        recorder.timer = setInterval(updateRecordingHint, 500);
        recorder.stopTimer = setTimeout(stopRecording, MAX_RECORD_SECONDS * 1000);

        micBtn.classList.add('recording');
        micBtn.textContent = '⏹';
        micBtn.title = '结束录音';
    } catch (error) {
        console.error('启动录音失败:', error);
        if (stream) stream.getTracks().forEach((track) => track.stop());
        if (recorder) {
            clearInterval(recorder.timer);
            clearTimeout(recorder.stopTimer);
            recorder.context.close().catch(() => {});
            recorder = null;
        }
        resetMicButton();
        document.getElementById('message-input').placeholder = '输入消息…';
        alert(error.name === 'NotAllowedError'
            ? '麦克风权限被拒绝，请在浏览器中允许使用麦克风'
            : (error.message || '无法启动录音'));
    } finally {
        micBtn.disabled = false;
    }
}

function updateRecordingHint() {
    if (!recorder) return;
    const seconds = Math.min(MAX_RECORD_SECONDS, Math.floor((Date.now() - recorder.startedAt) / 1000));
    const mm = String(Math.floor(seconds / 60)).padStart(2, '0');
    const ss = String(seconds % 60).padStart(2, '0');
    document.getElementById('message-input').placeholder = `录音中… ${mm}:${ss}（再次点击结束）`;
}

function resetMicButton() {
    const micBtn = document.getElementById('mic-btn');
    micBtn.classList.remove('recording');
    micBtn.textContent = '🎤';
    micBtn.title = '语音输入';
}

async function stopRecording() {
    if (!recorder || recorder.stopping) return;
    recorder.stopping = true;

    const { stream, context, source, node, mute, sampleRate, chunks, originalPlaceholder } = recorder;
    clearInterval(recorder.timer);
    clearTimeout(recorder.stopTimer);
    recorder = null;

    const input = document.getElementById('message-input');
    const micBtn = document.getElementById('mic-btn');
    resetMicButton();
    micBtn.disabled = true;

    try {
        node.port.onmessage = null;
        source.disconnect();
        node.disconnect();
        mute.disconnect();
        stream.getTracks().forEach((track) => track.stop());
        await context.close();

        const samples = resampleTo16k(mergeChunks(chunks), sampleRate);
        if (samples.length < ASR_SAMPLE_RATE * 0.2) {
            alert('录音太短，请重试');
            return;
        }

        input.placeholder = '识别中…';
        const formData = new FormData();
        formData.append('audio', encodeWav(samples, ASR_SAMPLE_RATE), 'recording.wav');

        const response = await fetch(apiUrl('/asr'), { method: 'POST', body: formData });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || '语音识别失败');

        const text = typeof data.text === 'string' ? data.text.trim() : '';
        if (!text) {
            alert('未识别到语音内容，请靠近麦克风重试');
            return;
        }
        input.value = input.value ? `${input.value} ${text}` : text;
        input.focus();
    } catch (error) {
        console.error('语音识别失败:', error);
        alert(error.message || '语音识别失败');
    } finally {
        input.placeholder = originalPlaceholder;
        micBtn.disabled = false;
    }
}

function mergeChunks(chunks) {
    const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const merged = new Float32Array(total);
    let offset = 0;
    chunks.forEach((chunk) => {
        merged.set(chunk, offset);
        offset += chunk.length;
    });
    return merged;
}

function resampleTo16k(samples, sampleRate) {
    if (sampleRate === ASR_SAMPLE_RATE) return samples;
    const ratio = sampleRate / ASR_SAMPLE_RATE;
    const length = Math.max(1, Math.floor(samples.length / ratio));
    const output = new Float32Array(length);
    for (let i = 0; i < length; i++) {
        const position = i * ratio;
        const index = Math.floor(position);
        const fraction = position - index;
        const current = samples[index] || 0;
        const next = samples[index + 1] || 0;
        output[i] = current + (next - current) * fraction;
    }
    return output;
}

function encodeWav(samples, sampleRate) {
    const buffer = new ArrayBuffer(44 + samples.length * 2);
    const view = new DataView(buffer);
    const writeText = (offset, text) => {
        for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
    };

    writeText(0, 'RIFF');
    view.setUint32(4, 36 + samples.length * 2, true);
    writeText(8, 'WAVE');
    writeText(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeText(36, 'data');
    view.setUint32(40, samples.length * 2, true);

    let offset = 44;
    samples.forEach((sample) => {
        const clamped = Math.max(-1, Math.min(1, sample));
        view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
        offset += 2;
    });
    return new Blob([buffer], { type: 'audio/wav' });
}

async function handleFileUpload(event) {
    const input = event.target;
    const file = input.files && input.files[0];
    if (!file) return;

    if (!currentUser) {
        alert('请先加入聊天');
        input.value = '';
        return;
    }
    if (file.size > MAX_FILE_SIZE) {
        alert('文件大小不能超过 10MB');
        input.value = '';
        return;
    }
    if (!file.type.startsWith('image/') && !/\.(pdf|doc|docx)$/i.test(file.name)) {
        alert('只支持图片、PDF 和 Word 文档');
        input.value = '';
        return;
    }
    if (!ws || ws.readyState !== WebSocket.OPEN) {
        alert('连接已断开，正在重连，请稍后再试');
        input.value = '';
        return;
    }

    const label = document.querySelector('.custom-file-label');
    const originalLabel = label ? label.textContent : '';
    if (label) label.textContent = '上传中…';

    const formData = new FormData();
    formData.append('file', file);

    try {
        const response = await fetch(apiUrl('/upload'), {
            method: 'POST',
            body: formData
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || '上传失败');

        ws.send(JSON.stringify({
            type: 'file',
            content: data.filePath,
            nickname: currentUser.nickname
        }));
    } catch (error) {
        console.error('文件上传失败:', error);
        alert(error.message || '文件上传失败');
    } finally {
        if (label) label.textContent = originalLabel;
        input.value = '';
    }
}

function removeMessage(id) {
    const key = String(id);
    renderedIds.delete(key);
    const element = document.querySelector(`#messages [data-message-id="${key}"]`);
    if (element) element.remove();
}

function clearMessages() {
    document.getElementById('messages').innerHTML = '';
    renderedIds.clear();
}

function updateOnline(count) {
    const element = document.getElementById('online-count');
    if (!element) return;
    element.textContent = Number.isFinite(count) ? `在线 ${count}` : '';
}

/* ------------------------------------------------------------------ */
/* 语音消息                                                            */
/* ------------------------------------------------------------------ */

function sendHello() {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({
        type: 'hello',
        nickname: currentUser ? currentUser.nickname : ''
    }));
}

function formatDuration(seconds) {
    const value = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
    const total = Math.round(value);
    const mm = Math.floor(total / 60);
    const ss = String(total % 60).padStart(2, '0');
    return `${mm}:${ss}`;
}

const VOICE_WAVE_BARS = [
    0.45, 0.7, 0.55, 0.9, 0.65, 0.4, 0.8, 0.6,
    0.95, 0.5, 0.75, 0.45, 0.85, 0.6, 0.5, 0.7
];

// 聊天记录里的语音条：点击播放/暂停，播放时波形有动效
function createVoicePlayer(src) {
    const wrapper = document.createElement('div');
    wrapper.className = 'voice-message';

    const playBtn = document.createElement('button');
    playBtn.type = 'button';
    playBtn.className = 'voice-play';
    playBtn.textContent = '▶';
    playBtn.setAttribute('aria-label', '播放语音');

    const wave = document.createElement('div');
    wave.className = 'voice-wave';
    VOICE_WAVE_BARS.forEach((scale, index) => {
        const bar = document.createElement('span');
        bar.style.height = `${Math.round(4 + scale * 16)}px`;
        bar.style.animationDelay = `${(index % 6) * 0.08}s`;
        wave.appendChild(bar);
    });

    const durationEl = document.createElement('span');
    durationEl.className = 'voice-duration';
    durationEl.textContent = '0:00';

    const audio = document.createElement('audio');
    audio.preload = 'metadata';
    audio.src = src;
    audio.style.display = 'none';

    audio.addEventListener('loadedmetadata', () => {
        durationEl.textContent = formatDuration(audio.duration);
        const seconds = Math.max(1, Math.min(audio.duration || 1, 60));
        wrapper.style.minWidth = `${Math.round(110 + seconds * 2.2)}px`;
    });
    audio.addEventListener('error', () => {
        durationEl.textContent = '无法播放';
    });
    audio.addEventListener('ended', () => {
        wrapper.classList.remove('playing');
        playBtn.textContent = '▶';
        if (currentVoiceAudio === audio) currentVoiceAudio = null;
    });

    const toggle = (event) => {
        if (event) event.stopPropagation();
        if (audio.paused) {
            if (currentVoiceAudio && currentVoiceAudio !== audio) {
                currentVoiceAudio.pause();
                currentVoiceAudio.currentTime = 0;
            }
            currentVoiceAudio = audio;
            audio.play().then(() => {
                wrapper.classList.add('playing');
                playBtn.textContent = '⏸';
            }).catch(() => {
                wrapper.classList.remove('playing');
                playBtn.textContent = '▶';
            });
        } else {
            audio.pause();
            wrapper.classList.remove('playing');
            playBtn.textContent = '▶';
        }
    };

    wrapper.addEventListener('click', toggle);
    wrapper.append(playBtn, wave, durationEl, audio);
    return wrapper;
}

function toggleVoiceRecording() {
    if (voiceRecorder) {
        stopVoiceRecording(false);
        return;
    }
    startVoiceRecording();
}

function updateVoicePanel() {
    if (!voiceRecorder) return;
    const seconds = Math.min(MAX_VOICE_SECONDS, Math.floor((Date.now() - voiceRecorder.startedAt) / 1000));
    document.getElementById('voice-panel-time').textContent = formatDuration(seconds);
}

function hideVoicePanel() {
    document.getElementById('voice-panel').style.display = 'none';
    document.getElementById('voice-panel-time').textContent = '00:00';
}

function resetVoiceButton() {
    const btn = document.getElementById('voice-btn');
    btn.classList.remove('recording');
    btn.textContent = '🎙️';
    btn.title = '发送语音消息';
}

async function startVoiceRecording() {
    if (!currentUser) {
        alert('请先加入聊天');
        return;
    }
    if (!ws || ws.readyState !== WebSocket.OPEN) {
        alert('连接已断开，正在重连，请稍后再试');
        return;
    }
    if (!window.isSecureContext || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        alert('录音需要 HTTPS 访问，请使用启动日志中的 https:// 局域网地址');
        return;
    }
    if (voiceRecorder) return;

    const voiceBtn = document.getElementById('voice-btn');
    voiceBtn.disabled = true;
    let stream = null;
    try {
        stream = await navigator.mediaDevices.getUserMedia({
            audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true }
        });

        let context;
        try {
            context = new AudioContext({ sampleRate: ASR_SAMPLE_RATE });
        } catch (err) {
            context = new AudioContext();
        }
        if (context.state === 'suspended') await context.resume();
        if (!context.audioWorklet) throw new Error('当前浏览器不支持录音所需的 AudioWorklet');

        await context.audioWorklet.addModule('js/pcm-worklet.js');
        const source = context.createMediaStreamSource(stream);
        const node = new AudioWorkletNode(context, 'pcm-capture', {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            outputChannelCount: [1]
        });
        const mute = context.createGain();
        mute.gain.value = 0;
        source.connect(node);
        node.connect(mute);
        mute.connect(context.destination);

        voiceRecorder = {
            stream,
            context,
            source,
            node,
            mute,
            sampleRate: context.sampleRate,
            chunks: [],
            startedAt: Date.now(),
            timer: null,
            stopTimer: null,
            stopping: false
        };
        node.port.onmessage = (event) => {
            if (voiceRecorder && event.data) voiceRecorder.chunks.push(event.data);
        };

        document.getElementById('voice-panel').style.display = 'flex';
        document.getElementById('voice-panel-time').textContent = '00:00';
        voiceRecorder.timer = setInterval(updateVoicePanel, 500);
        voiceRecorder.stopTimer = setTimeout(() => stopVoiceRecording(false), MAX_VOICE_SECONDS * 1000);

        voiceBtn.classList.add('recording');
        voiceBtn.textContent = '⏹';
        voiceBtn.title = '结束并发送';
    } catch (error) {
        console.error('启动语音消息录音失败:', error);
        if (stream) stream.getTracks().forEach((track) => track.stop());
        if (voiceRecorder) {
            clearInterval(voiceRecorder.timer);
            clearTimeout(voiceRecorder.stopTimer);
            voiceRecorder.context.close().catch(() => {});
            voiceRecorder = null;
        }
        hideVoicePanel();
        resetVoiceButton();
        alert(error.name === 'NotAllowedError'
            ? '麦克风权限被拒绝，请在浏览器中允许使用麦克风'
            : (error.message || '无法启动录音'));
    } finally {
        voiceBtn.disabled = false;
    }
}

async function stopVoiceRecording(cancel) {
    if (!voiceRecorder || voiceRecorder.stopping) return;
    voiceRecorder.stopping = true;
    const state = voiceRecorder;
    voiceRecorder = null;

    clearInterval(state.timer);
    clearTimeout(state.stopTimer);
    hideVoicePanel();
    resetVoiceButton();

    try {
        state.node.port.onmessage = null;
        state.source.disconnect();
        state.node.disconnect();
        state.mute.disconnect();
        state.stream.getTracks().forEach((track) => track.stop());
        await state.context.close();
    } catch (error) {
        // 释放音频资源失败不影响后续发送
    }

    if (cancel) return;

    const samples = resampleTo16k(mergeChunks(state.chunks), state.sampleRate);
    if (samples.length < ASR_SAMPLE_RATE * 0.3) {
        alert('录音太短，请重试');
        return;
    }

    const voiceBtn = document.getElementById('voice-btn');
    voiceBtn.disabled = true;
    voiceBtn.textContent = '⏳';
    try {
        const formData = new FormData();
        formData.append('audio', encodeWav(samples, ASR_SAMPLE_RATE), 'voice.wav');

        const response = await fetch(apiUrl('/upload/voice'), { method: 'POST', body: formData });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || '语音上传失败');
        if (!ws || ws.readyState !== WebSocket.OPEN) throw new Error('连接已断开，请稍后重试');

        ws.send(JSON.stringify({
            type: 'voice',
            content: data.filePath,
            nickname: currentUser.nickname
        }));
    } catch (error) {
        console.error('发送语音消息失败:', error);
        alert(error.message || '语音消息发送失败');
    } finally {
        voiceBtn.disabled = false;
        resetVoiceButton();
    }
}

/* ------------------------------------------------------------------ */
/* 语音 / 视频通话（WebSocket 信令 + WebRTC）                          */
/* ------------------------------------------------------------------ */

const CALL_TIMEOUT_MS = 30000;
const CALL_RING_TIMEOUT_MS = 30000;

const call = {
    state: 'idle',
    role: null,
    peerId: null,
    peerName: '',
    callType: null,
    pc: null,
    localStream: null,
    remoteStream: null,
    iceServers: null,
    iceRestarted: false,
    pendingCandidates: [],
    remoteDescriptionSet: false,
    dialTimer: null,
    failureTimer: null,
    incomingTimer: null,
    timerId: null,
    startedAt: 0,
    muted: false,
    cameraOff: false
};

function sendCallSignal(payload) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify(payload));
}

function openCallPicker(callType) {
    if (!currentUser) {
        alert('请先加入聊天');
        return;
    }
    if (call.state !== 'idle') {
        alert('当前正在通话中');
        return;
    }
    if (!ws || ws.readyState !== WebSocket.OPEN) {
        alert('连接已断开，请稍后重试');
        return;
    }

    const picker = document.getElementById('call-picker');
    const list = document.getElementById('call-picker-list');
    document.getElementById('call-picker-title').textContent =
        callType === 'video' ? '选择视频通话对象' : '选择语音通话对象';
    list.innerHTML = '';

    const others = onlineUsers.filter((user) => user.id !== myClientId);
    if (!others.length) {
        const empty = document.createElement('div');
        empty.className = 'call-picker-empty';
        empty.textContent = '当前没有其他在线用户';
        list.appendChild(empty);
    } else {
        others.forEach((user) => {
            const item = document.createElement('button');
            item.type = 'button';
            item.className = 'call-picker-item';

            const avatar = document.createElement('span');
            avatar.className = 'call-picker-avatar avatar-letter';
            avatar.textContent = user.nickname.charAt(0).toUpperCase();
            avatar.style.background = avatarColor(user.nickname);

            const name = document.createElement('span');
            name.textContent = user.nickname;

            item.append(avatar, name);
            item.addEventListener('click', () => {
                hideCallPicker();
                startCall(user, callType);
            });
            list.appendChild(item);
        });
    }
    picker.style.display = 'flex';
}

function hideCallPicker() {
    document.getElementById('call-picker').style.display = 'none';
}

function resetCallControls() {
    const muteBtn = document.getElementById('call-mute-btn');
    muteBtn.classList.remove('off');
    muteBtn.textContent = '🎤';
    muteBtn.title = '静音';

    const cameraBtn = document.getElementById('call-camera-btn');
    cameraBtn.classList.remove('off');
    cameraBtn.textContent = '📷';
    cameraBtn.title = '关闭摄像头';
}

function updateCallStageInfo() {
    const name = call.peerName || '对方';
    document.getElementById('call-remote-name').textContent = name;

    const avatar = document.getElementById('call-remote-avatar');
    avatar.textContent = name.charAt(0).toUpperCase();
    avatar.style.background = avatarColor(name);
}

function setCallStatus(text) {
    const element = document.getElementById('call-status');
    element.textContent = text || '';
    element.style.display = text ? 'block' : 'none';
}

function showCallStage() {
    const stage = document.getElementById('call-stage');
    stage.classList.toggle('video', call.callType === 'video');
    stage.style.display = 'flex';

    document.getElementById('call-camera-btn').style.display =
        call.callType === 'video' ? 'inline-flex' : 'none';
    document.getElementById('call-timer').style.display = call.timerId ? 'block' : 'none';

    const localVideo = document.getElementById('local-video');
    if (call.callType === 'video' && call.localStream) {
        localVideo.srcObject = call.localStream;
    }
    updateCallStageInfo();
}

function startCallTimer() {
    if (call.timerId) return;
    call.startedAt = Date.now();
    const timerEl = document.getElementById('call-timer');
    timerEl.style.display = 'block';
    timerEl.textContent = '00:00';
    call.timerId = setInterval(() => {
        timerEl.textContent = formatDuration((Date.now() - call.startedAt) / 1000);
    }, 1000);
}

async function ensureLocalMedia(callType) {
    if (call.localStream) return call.localStream;
    if (!window.isSecureContext || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error('通话需要 HTTPS 访问');
    }

    const constraints = {
        audio: { echoCancellation: true, noiseSuppression: true },
        video: callType === 'video'
            ? { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' }
            : false
    };

    try {
        call.localStream = await navigator.mediaDevices.getUserMedia(constraints);
    } catch (error) {
        if (error.name === 'NotAllowedError') {
            throw new Error('麦克风或摄像头权限被拒绝');
        }
        if (error.name === 'NotFoundError') {
            throw new Error(callType === 'video' ? '未找到可用的摄像头或麦克风' : '未找到可用的麦克风');
        }
        throw new Error(error.message || '无法获取麦克风/摄像头');
    }
    return call.localStream;
}

function createPeerConnection() {
    if (call.pc) return call.pc;

    // 使用服务端下发的 ICE 配置：内置 TURN 中继，直连不通时自动走中继
    const pc = new RTCPeerConnection({
        iceServers: Array.isArray(call.iceServers) ? call.iceServers : [],
        iceCandidatePoolSize: 4
    });
    call.pc = pc;

    if (call.localStream) {
        call.localStream.getTracks().forEach((track) => pc.addTrack(track, call.localStream));
    }

    pc.onicecandidate = (event) => {
        if (event.candidate && call.peerId) {
            sendCallSignal({
                type: 'webrtc-signal',
                to: call.peerId,
                signal: { candidate: event.candidate }
            });
        }
    };

    pc.onicecandidateerror = (event) => {
        console.warn('ICE 候选获取失败:', event.errorText || event.errorCode || '', event.url || '');
    };

    pc.ontrack = (event) => {
        call.remoteStream = event.streams[0] || new MediaStream([event.track]);
        attachRemoteStream(call.remoteStream);
    };

    pc.oniceconnectionstatechange = () => {
        if (call.pc !== pc) return;
        if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
            markCallConnected();
        } else if (pc.iceConnectionState === 'failed') {
            handleIceFailure();
        }
    };

    pc.onconnectionstatechange = () => {
        if (call.pc !== pc) return;
        if (pc.connectionState === 'connected') {
            markCallConnected();
        } else if (pc.connectionState === 'failed') {
            handleIceFailure();
        }
    };

    return pc;
}

function markCallConnected() {
    if (call.state !== 'connecting') return;
    call.state = 'active';
    clearTimeout(call.dialTimer);
    clearTimeout(call.failureTimer);
    setCallStatus('');
    startCallTimer();
}

// 直连不通时：主叫自动做一次 ICE 重启（换取中继候选），被叫给主叫留出重试时间
async function handleIceFailure() {
    if (call.state !== 'connecting' && call.state !== 'calling') return;

    if (call.role === 'caller' && !call.iceRestarted && call.pc) {
        call.iceRestarted = true;
        setCallStatus('直连失败，正在通过中继重试…');
        try {
            call.pc.restartIce();
            const offer = await call.pc.createOffer({ iceRestart: true });
            await call.pc.setLocalDescription(offer);
            sendCallSignal({
                type: 'webrtc-signal',
                to: call.peerId,
                signal: { description: call.pc.localDescription }
            });
            return;
        } catch (error) {
            console.warn('ICE 重启失败:', error);
        }
    }

    if (call.role === 'callee') {
        if (call.failureTimer) return;
        call.failureTimer = setTimeout(() => {
            if (call.state === 'connecting' && call.pc && call.pc.iceConnectionState === 'failed') {
                failCall();
            }
        }, 3000);
        return;
    }

    failCall();
}

function failCall() {
    if (call.state === 'idle') return;
    if (call.peerId) {
        sendCallSignal({ type: 'call-end', to: call.peerId, reason: 'failed' });
    }
    const message = '无法建立音视频连接：设备之间可能被防火墙或路由器隔离。'
        + '请确认双方在同一局域网，并在服务端放行 UDP 3478（TURN 中继）后重试。';
    cleanupCall();
    alert(message);
}

function attachRemoteStream(stream) {
    const remoteVideo = document.getElementById('remote-video');
    const remoteAudio = document.getElementById('remote-audio');

    if (call.callType === 'video' && stream.getVideoTracks().length) {
        // 视频元素同时输出远端声音，避免再叠加一个 audio 造成回声
        remoteVideo.srcObject = stream;
        remoteVideo.play().catch(() => {});
        remoteAudio.srcObject = null;
    } else {
        remoteAudio.srcObject = stream;
        remoteAudio.play().catch(() => {});
        remoteVideo.srcObject = null;
    }
}

async function flushPendingCandidates() {
    if (!call.pc) return;
    const candidates = call.pendingCandidates.splice(0);
    for (const candidate of candidates) {
        try {
            await call.pc.addIceCandidate(candidate);
        } catch (error) {
            // 过期的 ICE 候选可以忽略
        }
    }
}

async function startCall(user, callType) {
    if (call.state !== 'idle') return;

    call.state = 'calling';
    call.role = 'caller';
    call.peerId = user.id;
    call.peerName = user.nickname;
    call.callType = callType;
    call.muted = false;
    call.cameraOff = false;
    call.iceRestarted = false;
    resetCallControls();
    showCallStage();
    setCallStatus(`正在呼叫 ${user.nickname}…`);

    try {
        call.iceServers = await loadRtcConfig();
        await ensureLocalMedia(callType);
    } catch (error) {
        alert(error.message);
        cleanupCall();
        return;
    }
    showCallStage();

    sendCallSignal({ type: 'call-request', to: user.id, callType });

    call.dialTimer = setTimeout(() => {
        if (call.state === 'calling') {
            sendCallSignal({ type: 'call-cancel', to: call.peerId });
            cleanupCall();
            alert('对方无应答');
        }
    }, CALL_TIMEOUT_MS);
}

function startConnectTimeout() {
    clearTimeout(call.dialTimer);
    call.dialTimer = setTimeout(() => {
        if (call.state === 'calling' || call.state === 'connecting') {
            if (call.peerId) {
                sendCallSignal({ type: 'call-end', to: call.peerId, reason: 'timeout' });
            }
            failCall();
        }
    }, CALL_TIMEOUT_MS);
}

async function onCallAccepted(data) {
    if (call.role !== 'caller' || call.state !== 'calling' || data.from !== call.peerId) return;

    call.peerName = data.nickname || call.peerName;
    call.state = 'connecting';
    setCallStatus('连接中…');
    updateCallStageInfo();
    startConnectTimeout();

    try {
        const pc = createPeerConnection();
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        sendCallSignal({
            type: 'webrtc-signal',
            to: call.peerId,
            signal: { description: pc.localDescription }
        });
    } catch (error) {
        console.error('创建通话连接失败:', error);
        sendCallSignal({ type: 'call-end', to: call.peerId, reason: 'error' });
        cleanupCall();
        alert('通话连接失败');
    }
}

function onIncomingCall(data) {
    if (!currentUser || call.state !== 'idle' || !ws || ws.readyState !== WebSocket.OPEN) {
        sendCallSignal({ type: 'call-reject', to: data.from, reason: 'busy' });
        return;
    }

    call.state = 'ringing';
    call.role = 'callee';
    call.peerId = data.from;
    call.peerName = data.fromNickname || '未知用户';
    call.callType = data.callType === 'video' ? 'video' : 'audio';
    call.muted = false;
    call.cameraOff = false;
    call.iceRestarted = false;

    const avatar = document.getElementById('incoming-avatar');
    avatar.textContent = call.peerName.charAt(0).toUpperCase();
    avatar.style.background = avatarColor(call.peerName);
    document.getElementById('incoming-name').textContent = call.peerName;
    document.getElementById('incoming-type').textContent =
        call.callType === 'video' ? '邀请你视频通话' : '邀请你语音通话';
    document.getElementById('incoming-call').style.display = 'flex';

    call.incomingTimer = setTimeout(() => {
        if (call.state === 'ringing') {
            sendCallSignal({ type: 'call-reject', to: call.peerId, reason: 'timeout' });
            cleanupCall();
        }
    }, CALL_RING_TIMEOUT_MS);
}

async function acceptIncomingCall() {
    if (call.state !== 'ringing') return;

    clearTimeout(call.incomingTimer);
    document.getElementById('incoming-call').style.display = 'none';
    call.state = 'connecting';
    showCallStage();
    setCallStatus('连接中…');

    try {
        call.iceServers = await loadRtcConfig();
        await ensureLocalMedia(call.callType);
    } catch (error) {
        alert(error.message);
        sendCallSignal({ type: 'call-reject', to: call.peerId });
        cleanupCall();
        return;
    }
    showCallStage();

    sendCallSignal({ type: 'call-accept', to: call.peerId });
    createPeerConnection();
    startConnectTimeout();
}

function rejectIncomingCall() {
    if (call.state !== 'ringing') return;
    clearTimeout(call.incomingTimer);
    sendCallSignal({ type: 'call-reject', to: call.peerId });
    cleanupCall();
}

function onCallRejected(data) {
    if (!call.peerId || data.from !== call.peerId) return;
    clearTimeout(call.dialTimer);

    const reasonText = data.reason === 'busy' ? '对方正在通话中'
        : data.reason === 'offline' ? '对方已离线'
            : data.reason === 'timeout' ? '对方无应答'
                : '对方拒绝了通话';
    cleanupCall();
    alert(reasonText);
}

function onCallCancelled(data) {
    if (!call.peerId || data.from !== call.peerId) return;
    cleanupCall();
    alert('对方取消了呼叫');
}

function onCallEnded(data) {
    if (!call.peerId || data.from !== call.peerId) return;
    const wasActive = call.state === 'active';
    cleanupCall();
    if (wasActive) alert('对方已挂断');
}

async function onWebrtcSignal(data) {
    if (!call.peerId || data.from !== call.peerId) return;
    const signal = data.signal;
    if (!signal || typeof signal !== 'object') return;

    try {
        const pc = createPeerConnection();
        if (signal.description) {
            await pc.setRemoteDescription(signal.description);
            call.remoteDescriptionSet = true;
            await flushPendingCandidates();

            if (signal.description.type === 'offer') {
                const answer = await pc.createAnswer();
                await pc.setLocalDescription(answer);
                sendCallSignal({
                    type: 'webrtc-signal',
                    to: call.peerId,
                    signal: { description: pc.localDescription }
                });
            }
        } else if (signal.candidate) {
            if (call.remoteDescriptionSet) {
                await pc.addIceCandidate(signal.candidate);
            } else {
                call.pendingCandidates.push(signal.candidate);
            }
        }
    } catch (error) {
        console.error('处理通话信令失败:', error);
    }
}

function toggleMute() {
    if (!call.localStream) return;
    const tracks = call.localStream.getAudioTracks();
    if (!tracks.length) return;

    call.muted = !call.muted;
    tracks.forEach((track) => {
        track.enabled = !call.muted;
    });

    const btn = document.getElementById('call-mute-btn');
    btn.classList.toggle('off', call.muted);
    btn.textContent = call.muted ? '🔇' : '🎤';
    btn.title = call.muted ? '取消静音' : '静音';
}

function toggleCamera() {
    if (call.callType !== 'video' || !call.localStream) return;
    const tracks = call.localStream.getVideoTracks();
    if (!tracks.length) return;

    call.cameraOff = !call.cameraOff;
    tracks.forEach((track) => {
        track.enabled = !call.cameraOff;
    });

    const btn = document.getElementById('call-camera-btn');
    btn.classList.toggle('off', call.cameraOff);
    btn.textContent = call.cameraOff ? '🚫' : '📷';
    btn.title = call.cameraOff ? '打开摄像头' : '关闭摄像头';
}

function hangupCall() {
    if (call.state === 'idle') return;
    if (call.peerId) {
        const type = call.state === 'calling' && call.role === 'caller' ? 'call-cancel' : 'call-end';
        sendCallSignal({ type, to: call.peerId, reason: 'hangup' });
    }
    cleanupCall();
}

function cleanupCall() {
    clearTimeout(call.dialTimer);
    clearTimeout(call.failureTimer);
    clearTimeout(call.incomingTimer);
    if (call.timerId) {
        clearInterval(call.timerId);
        call.timerId = null;
    }

    if (call.pc) {
        try {
            call.pc.close();
        } catch (error) {
            // 忽略关闭异常
        }
        call.pc = null;
    }
    if (call.localStream) {
        call.localStream.getTracks().forEach((track) => track.stop());
        call.localStream = null;
    }

    call.remoteStream = null;
    call.pendingCandidates = [];
    call.remoteDescriptionSet = false;
    call.iceServers = null;
    call.iceRestarted = false;
    call.state = 'idle';
    call.role = null;
    call.peerId = null;
    call.peerName = '';
    call.callType = null;
    call.startedAt = 0;
    call.muted = false;
    call.cameraOff = false;

    const stage = document.getElementById('call-stage');
    stage.style.display = 'none';
    stage.classList.remove('video');
    document.getElementById('incoming-call').style.display = 'none';
    hideCallPicker();
    document.getElementById('remote-video').srcObject = null;
    document.getElementById('remote-audio').srcObject = null;
    document.getElementById('local-video').srcObject = null;

    const timerEl = document.getElementById('call-timer');
    timerEl.style.display = 'none';
    timerEl.textContent = '00:00';

    setCallStatus('');
    resetCallControls();
}

function onSocketClosed() {
    if (call.state !== 'idle') cleanupCall();
    if (voiceRecorder) stopVoiceRecording(true);
}
