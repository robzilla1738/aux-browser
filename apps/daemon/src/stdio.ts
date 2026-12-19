const broken = new WeakSet<object>();

export function quietStdio(streams: NodeJS.WritableStream[] = [process.stdout, process.stderr]): void {
  for (const stream of streams) stream.on('error', () => void broken.add(stream));
}

/** A console write that never throws and stops once its stream has failed. */
export function consoleWrite(stream: NodeJS.WritableStream, text: string): void {
  if (broken.has(stream) || (stream as {destroyed?: boolean}).destroyed) return;
  try {
    stream.write(text);
  } catch {
    broken.add(stream);
  }
}

export function processHandlers(daemon: {shuttingDown: boolean; logger: {alert(message: string, fields?: Record<string, unknown>): void}},
  {exit = (status: number) => process.exit(status), limit = 100}: {exit?: (status: number) => never | void; limit?: number} = {}) {
  let handling = false, seen = 0;
  const log = (message: string, error: unknown) => {
    try {
      daemon.logger.alert(message, {error});
    } catch { /* a log that fails must not throw into the handler */ }
  };
  return {
    rejection: (error: unknown) => log('unhandled rejection', error),
    exception: (error: unknown) => {
      if (handling) return void exit(1);
      handling = true;
      try {
        seen++;
        if (seen <= limit) log('uncaught exception', error);
        if (!daemon.shuttingDown || seen > limit) exit(1);
      } finally {
        handling = false;
      }
    },
  };
}
