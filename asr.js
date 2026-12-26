const fs = require('fs');
const path = require('path');

const MODEL_DIR = process.env.SENSEVOICE_MODEL_DIR
    || path.join(__dirname, 'models', 'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17');
const NUM_THREADS = Math.max(1, Number(process.env.ASR_NUM_THREADS) || 2);
const TARGET_SAMPLE_RATE = 16000;

let recognizerPromise = null;
let sherpa = null;

function resolveModelFiles() {
    const int8 = path.join(MODEL_DIR, 'model.int8.onnx');
    const fp32 = path.join(MODEL_DIR, 'model.onnx');
    const tokens = path.join(MODEL_DIR, 'tokens.txt');
    const model = fs.existsSync(int8) ? int8 : fp32;
    return { model, tokens, available: fs.existsSync(model) && fs.existsSync(tokens) };
}

function getRecognizer() {
    if (!recognizerPromise) {
        recognizerPromise = (async () => {
            const files = resolveModelFiles();
            if (!files.available) {
                throw new Error(
                    `未找到 SenseVoice 模型文件，请将模型放到 ${MODEL_DIR}`
                    + '（需要 model.int8.onnx 或 model.onnx 以及 tokens.txt）'
                );
            }
            sherpa = require('sherpa-onnx-node');
            return sherpa.OfflineRecognizer.createAsync({
                featConfig: { sampleRate: TARGET_SAMPLE_RATE, featureDim: 80 },
                modelConfig: {
                    senseVoice: {
                        model: files.model,
                        useInverseTextNormalization: 1
                    },
                    tokens: files.tokens,
                    numThreads: NUM_THREADS,
                    debug: 0,
                    provider: 'cpu'
                }
            });
        })().catch((err) => {
            recognizerPromise = null;
            throw err;
        });
    }
    return recognizerPromise;
}

function warmup() {
    getRecognizer().catch((err) => {
        console.warn('SenseVoice 模型未就绪:', err.message);
    });
}

function parseWav(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 44) {
        throw new Error('音频数据不完整');
    }
    if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
        throw new Error('仅支持 WAV 格式音频');
    }

    let offset = 12;
    let fmt = null;
    let data = null;

    while (offset + 8 <= buffer.length) {
        const id = buffer.toString('ascii', offset, offset + 4);
        const size = buffer.readUInt32LE(offset + 4);
        const body = offset + 8;
        if (body + size > buffer.length) break;

        if (id === 'fmt ') {
            fmt = {
                audioFormat: buffer.readUInt16LE(body),
                channels: buffer.readUInt16LE(body + 2),
                sampleRate: buffer.readUInt32LE(body + 4),
                bitsPerSample: buffer.readUInt16LE(body + 14)
            };
        } else if (id === 'data') {
            data = buffer.subarray(body, body + size);
        }
        offset = body + size + (size % 2);
    }

    if (!fmt || !data) throw new Error('WAV 文件缺少音频数据');
    if (fmt.audioFormat !== 1 || fmt.bitsPerSample !== 16) {
        throw new Error('仅支持 16 位 PCM 的 WAV 音频');
    }
    if (!fmt.channels || !fmt.sampleRate) throw new Error('WAV 音频参数无效');

    const frameCount = Math.floor(data.length / (2 * fmt.channels));
    const samples = new Float32Array(frameCount);
    for (let i = 0; i < frameCount; i++) {
        let sum = 0;
        for (let c = 0; c < fmt.channels; c++) {
            sum += data.readInt16LE((i * fmt.channels + c) * 2) / 32768;
        }
        samples[i] = sum / fmt.channels;
    }
    return { samples, sampleRate: fmt.sampleRate };
}

function resample(samples, fromRate, toRate) {
    if (fromRate === toRate) return samples;
    const ratio = fromRate / toRate;
    const length = Math.max(1, Math.floor(samples.length / ratio));
    const output = new Float32Array(length);
    for (let i = 0; i < length; i++) {
        const pos = i * ratio;
        const index = Math.floor(pos);
        const frac = pos - index;
        const a = samples[index] || 0;
        const b = samples[index + 1] || 0;
        output[i] = a + (b - a) * frac;
    }
    return output;
}

async function transcribeWav(buffer) {
    const { samples, sampleRate } = parseWav(buffer);
    if (samples.length < TARGET_SAMPLE_RATE * 0.2) {
        return '';
    }
    const recognizer = await getRecognizer();
    const stream = recognizer.createStream();
    stream.acceptWaveform({
        samples: resample(samples, sampleRate, TARGET_SAMPLE_RATE),
        sampleRate: TARGET_SAMPLE_RATE
    });
    const result = await recognizer.decodeAsync(stream);
    return typeof result.text === 'string' ? result.text.trim() : '';
}

module.exports = { transcribeWav, warmup, MODEL_DIR };
