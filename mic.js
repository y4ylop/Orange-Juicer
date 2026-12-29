class MicFrames extends AudioWorkletProcessor {
  constructor() {
    super();
    this.frame = new Float32Array(960);
    this.offset = 0;
    this.level = 0;
    this.hold = 0;
    this.count = 0;
  }

  process(inputs) {
    const channel = inputs[0][0];
    if (!channel) return true;
    for (const sample of channel) {
      this.frame[this.offset++] = sample;
      this.level = Math.max(this.level, Math.abs(sample));
      if (this.offset !== this.frame.length) continue;
      if (this.level > 0.002) this.hold = 20;
      const active = this.hold > 0;
      if (active || this.count % 5 === 0) {
        this.port.postMessage({level:this.level, samples:active ? this.frame : null, index:this.count});
      }
      if (active) this.hold--;
      this.count++;
      this.offset = 0;
      this.level = 0;
    }
    return true;
  }
}

registerProcessor("watchroom-mic",MicFrames);
