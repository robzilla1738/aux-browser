// The audio rendering thread owns the input buffers. Transfer a copy to the recorder.
class AuxDictationCapture extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0]?.[0];
    if (channel?.length) {
      const copy = new Float32Array(channel);
      this.port.postMessage(copy, [copy.buffer]);
    }
    return true;
  }
}
registerProcessor('aux-dictation-capture', AuxDictationCapture);
