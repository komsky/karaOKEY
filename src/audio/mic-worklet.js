// KaraOKEY mic capture worklet (plain JS, no imports so it loads as-is in dev and build).
// Collects mono input into hops (default 512 samples) and posts each hop with the
// AudioContext time of the sample just after its last sample. Pitch detection runs on
// the main thread (PitchDetectorCore) from these hops.
class KaraokeyMicCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = (options && options.processorOptions) || {};
    this.hop = o.hop || 512;
    this.buf = new Float32Array(this.hop);
    this.n = 0;
    this.alive = true;
    this.port.onmessage = (e) => {
      if (e.data === "stop") this.alive = false;
    };
  }
  process(inputs) {
    const input = inputs[0];
    const ch = input && input[0];
    const len = ch ? ch.length : 128;
    for (let i = 0; i < len; i++) {
      this.buf[this.n++] = ch ? ch[i] : 0;
      if (this.n === this.hop) {
        const endTime = currentTime + (i + 1) / sampleRate;
        this.port.postMessage({ samples: this.buf, endTime }, [this.buf.buffer]);
        this.buf = new Float32Array(this.hop);
        this.n = 0;
      }
    }
    return this.alive;
  }
}
registerProcessor("karaokey-mic-capture", KaraokeyMicCapture);
