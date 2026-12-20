// An AudioWorklet keeps capture cadence independent of chat rendering. One
// mono 20 ms frame per message, averaged down to 16 kHz, no retained recording.
class VoiceCapture extends AudioWorkletProcessor {
  frame = new Int16Array(320);
  index = 0;
  phase = 0;
  sum = 0;
  count = 0;
  process(inputs) {
    const channel = inputs[0]?.[0];
    if (!channel) return true;
    for (const sample of channel) {
      this.sum += sample; this.count++;
      this.phase += 16000;
      if (this.phase < sampleRate) continue;
      this.phase -= sampleRate;
      this.frame[this.index++] = Math.trunc(Math.max(-1, Math.min(1, this.sum / this.count)) * 32767);
      this.sum = 0; this.count = 0;
      if (this.index === 320) {
        this.port.postMessage(this.frame.buffer, [this.frame.buffer]);
        this.frame = new Int16Array(320); this.index = 0;
      }
    }
    return true;
  }
}
registerProcessor('hayate-voice-capture', VoiceCapture);
