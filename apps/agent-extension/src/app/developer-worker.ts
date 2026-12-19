type Runtime = {
  id: string;
  getURL(path: string): string;
  getManifest?(): {background?: {service_worker?: string}};
};

// Packaging includes the extension revision in the worker filename.
export function fromDeveloperWorker(runtime: Runtime, sender: {id?: string; url?: string; tab?: unknown}) {
  if (sender.id !== runtime.id || sender.tab) return false;
  const worker = runtime.getManifest?.().background?.service_worker;
  return !sender.url || (!!worker && sender.url === runtime.getURL(worker));
}
