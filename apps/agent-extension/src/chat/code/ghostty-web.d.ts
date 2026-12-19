// The option Aux's Ghostty build adds to the publisher's (build/ghostty/line-height.patch): the cell's height as a
// multiple of the font's own, at least 1.
import 'ghostty-web';

declare module 'ghostty-web' {
  interface ITerminalOptions {
    lineHeight?: number;
  }
}
