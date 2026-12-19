export type Tone = 'light' | 'dark';
export type CaptureTones = {top?: Tone; bottom?: Tone};
type Size = {width: number; height: number};

/** Sample the displayed image’s edges. The pixels stay in the preview. */
export function captureToneSampler(fit: 'contain' | 'cover' = 'contain') {
  const width = 16;
  const brush = typeof OffscreenCanvas === 'undefined' ? null : new OffscreenCanvas(width, 2).getContext('2d', {willReadFrequently: true});
  let previous: CaptureTones = {};
  return (image: CanvasImageSource, source: Size, viewport: Size): CaptureTones => {
    if (!brush || !source.width || !source.height || !viewport.width || !viewport.height) return {};
    const scale = Math.max(viewport.width / source.width, viewport.height / source.height);
    const visibleWidth = fit === 'contain' ? source.width : viewport.width / scale;
    const visibleHeight = fit === 'contain' ? source.height : viewport.height / scale;
    const left = (source.width - visibleWidth) / 2;
    const top = (source.height - visibleHeight) / 2;
    const band = visibleHeight * 0.16;
    try {
      brush.clearRect(0, 0, width, 2);
      brush.drawImage(image, left, top, visibleWidth, band, 0, 0, width, 1);
      brush.drawImage(image, left, top + visibleHeight - band, visibleWidth, band, 0, 1, width, 1);
      const {data} = brush.getImageData(0, 0, width, 2);
      const tone = (row: number, last?: Tone): Tone => {
        let sum = 0;
        const start = row * width * 4;
        for (let at = start; at < start + width * 4; at += 4) sum += 0.2126 * data[at]! + 0.7152 * data[at + 1]! + 0.0722 * data[at + 2]!;
        const brightness = sum / (width * 255);
        if (brightness > 0.44 && brightness < 0.56 && last) return last;
        return brightness >= 0.5 ? 'light' : 'dark';
      };
      previous = {top: tone(0, previous.top), bottom: tone(1, previous.bottom)};
      return previous;
    } catch {
      return {};
    }
  };
}
