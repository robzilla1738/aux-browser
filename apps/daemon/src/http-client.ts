import {lazy} from './lazy.ts';

const install = lazy('http-client', async () => {
  // undici is CommonJS: bundled, its exports arrive as the module's default.
  const loaded = await import('undici') as typeof import('undici') & {default?: typeof import('undici')};
  const {Agent, setGlobalDispatcher, fetch: clientFetch, Request: ClientRequest, FormData: ClientFormData} = loaded.default ?? loaded;
  setGlobalDispatcher(new Agent({allowH2: false}));
  // The bundled Node's fetch still has its own older response parser. Updating only its dispatcher
  // leaves CVE-2026-109869 reachable. Use the patched parser too, preserving existing Request inputs.
  // Leave the server's global Request/Response constructors alone.
  // A form built with the global FormData is another class to this client, which would send it as the text
  // "[object FormData]" (a chat's /feedback and the profile picture reached the service unreadable): it goes as this
  // client's own FormData, entry by entry, files with their names.
  const formFor = (form: FormData) => {
    const sent = new ClientFormData();
    for (const [name, value] of form) {
      if (typeof value === 'string') sent.append(name, value);
      else sent.append(name, value, value.name);
    }
    return sent;
  };
  const patched: typeof fetch = (input, init) => {
    const request = input instanceof Request && !(input instanceof ClientRequest)
      ? new ClientRequest(input.url, input as unknown as import('undici').RequestInit) : input;
    const body = init?.body instanceof FormData && !(init.body instanceof ClientFormData) ? {...init, body: formFor(init.body)} : init;
    return clientFetch(request as Parameters<typeof clientFetch>[0], body as import('undici').RequestInit) as unknown as Promise<Response>;
  };
  return patched;
});
let installer: (() => Promise<void>) | undefined;

/** Holds outbound fetches until the HTTP/2-off pool is installed; returns the call that installs it. */
export function holdFetchUntilHttp1(transport?: typeof fetch): () => Promise<void> {
  if (installer) return installer;
  const held: typeof fetch = async (...args) => {
    await installed();
    return (transport ?? await install())(...args);
  };
  const installed = installer = () => install().then(patched => {
    // A replacement made meanwhile (a test's stand-in) is left in place.
    if (globalThis.fetch === held) globalThis.fetch = transport ?? patched;
  });
  globalThis.fetch = held;
  return installed;
}
