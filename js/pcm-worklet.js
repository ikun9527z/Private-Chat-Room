class PcmCaptureProcessor extends AudioWorkletProcessor {
    constructor() {
        super();
        this.chunks = [];
        this.length = 0;
    }

    process(inputs) {
        const input = inputs[0];
        const channel = input && input[0];
        if (!channel) return true;

        this.chunks.push(new Float32Array(channel));
        this.length += channel.length;

        if (this.length >= 4096) {
            const merged = new Float32Array(this.length);
            let offset = 0;
            for (const chunk of this.chunks) {
                merged.set(chunk, offset);
                offset += chunk.length;
            }
            this.port.postMessage(merged, [merged.buffer]);
            this.chunks = [];
            this.length = 0;
        }
        return true;
    }
}

registerProcessor('pcm-capture', PcmCaptureProcessor);
