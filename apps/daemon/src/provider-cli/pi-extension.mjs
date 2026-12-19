/* See THIRD_PARTY.md for applicable source credits. */
export const AUX_ASK = 'aux-approval';
export const AUX_LEAF = 'aux-leaf';
export const AUX_REWIND = 'aux-rewind';
export const AUX_REWOUND = 'aux-rewound';
export const PI_EXTENSION_SOURCE = `import { Type } from "typebox";

const ASK = ${JSON.stringify(AUX_ASK)}, LEAF = ${JSON.stringify(AUX_LEAF)}, REWIND = ${JSON.stringify(AUX_REWIND)}, REWOUND = ${JSON.stringify(AUX_REWOUND)};
const PROTOCOL = "2025-06-18";
const endpoint = process.env.AUX_MCP_URL, token = process.env.AUX_MCP_TOKEN;

function client() {
  let nextId = 1, session;
  const headers = () => ({accept: "application/json, text/event-stream", authorization: "Bearer " + token, "content-type": "application/json",
    "mcp-protocol-version": PROTOCOL, ...(session ? {"mcp-session-id": session} : {})});
  const post = async (body, signal) => {
    const response = await fetch(endpoint, {method: "POST", headers: headers(), body: JSON.stringify({jsonrpc: "2.0", ...body}), signal});
    session = response.headers.get("mcp-session-id") ?? session;
    const text = await response.text();
    if (!response.ok) throw new Error("Aux's tools answered " + response.status + ": " + text.slice(0, 300));
    return text ? JSON.parse(text) : undefined;
  };
  const request = async (method, params, signal) => {
    const reply = await post({id: nextId++, method, params}, signal);
    if (reply?.error) throw new Error(reply.error.message ?? method + " failed");
    return reply?.result;
  };
  return {
    async connect(signal) {
      await request("initialize", {protocolVersion: PROTOCOL, capabilities: {}, clientInfo: {name: "aux-pi", version: "1.0.0"}}, signal);
      await post({method: "notifications/initialized", params: {}}, signal).catch(() => undefined);
    },
    tools: async signal => (await request("tools/list", {}, signal))?.tools ?? [],
    call: (name, args, signal) => request("tools/call", {name, arguments: args}, signal),
    watch(onToolsChanged, signal) {
      const listen = async () => {
        const response = await fetch(endpoint, {method: "GET", headers: {accept: "text/event-stream", authorization: "Bearer " + token,
          "mcp-protocol-version": PROTOCOL, ...(session ? {"mcp-session-id": session} : {})}, signal});
        if (!response.ok || !response.body) return;
        const reader = response.body.getReader(), decoder = new TextDecoder();
        let buffer = "";
        for (;;) {
          const {done, value} = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, {stream: true});
          let idx;
          while ((idx = buffer.indexOf("\\n")) !== -1) {
            const line = buffer.slice(0, idx).trim();
            buffer = buffer.slice(idx + 1);
            if (!line.startsWith("data:")) continue;
            try {
              const msg = JSON.parse(line.slice(5).trim());
              if (msg?.method === "notifications/tools/list_changed") onToolsChanged();
            } catch {}
          }
        }
      };
      void listen().catch(() => {});
    },
  };
}

const schema = input => Type.Unsafe({...(input ?? {}), type: input?.type ?? "object", ...(input?.properties === undefined ? {properties: {}} : {})});
const content = result => {
  const parts = (result?.content ?? []).flatMap(part => part?.type === "text" && typeof part.text === "string" ? [{type: "text", text: part.text}]
    : part?.type === "image" && typeof part.data === "string" ? [{type: "image", data: part.data, mimeType: part.mimeType ?? "image/png"}] : []);
  return parts.length ? parts : [{type: "text", text: JSON.stringify(result ?? "")}];
};

export default async function aux(pi) {
  const ours = new Set();
  // Every tool Pi runs asks Aux first; Aux's own tools ask when their call reaches Aux.
  pi.on("tool_call", async (event, ctx) => {
    if (ours.has(event.toolName)) return;
    let allowed = false;
    try { allowed = await ctx.ui.confirm(ASK, JSON.stringify({tool: event.toolName, input: event.input ?? {}}), {signal: ctx.signal}); } catch {}
    if (!allowed) return {block: true, reason: "Aux did not allow " + event.toolName + "."};
  });
  // Pi runs these handlers before it tells RPC the turn ended, so Aux has the mark first.
  const leaf = (_event, ctx) => ctx.ui.setStatus(LEAF, ctx.sessionManager.getLeafId() ?? "");
  pi.on("agent_end", leaf);
  pi.on("agent_settled", leaf);
  pi.registerCommand(REWIND, {description: "Aux: go back to an entry of this session", handler: async (args, ctx) => {
    const target = args.trim();
    try { await ctx.navigateTree(target, {summarize: false}); } catch {}
    ctx.ui.setStatus(REWOUND, ctx.sessionManager.getLeafId() === target ? target : "");
  }});
  if (!endpoint || !token) return;
  const mcp = client();
  const register = tools => {
    for (const tool of tools) {
      const name = "mcp__aux__" + tool.name;
      if (ours.has(name)) continue;
      ours.add(name);
      pi.registerTool({name, label: tool.name, description: tool.description ?? tool.name, parameters: schema(tool.inputSchema),
        async execute(_id, params, signal) {
          const result = await mcp.call(tool.name, params ?? {}, signal);
          return {content: content(result), details: {server: "aux", tool: tool.name}, ...(result?.isError ? {isError: true} : {})};
        }});
    }
  };
  let refreshing = false;
  const refreshTools = () => {
    if (refreshing) return;
    refreshing = true;
    void mcp.tools(AbortSignal.timeout(5000)).then(register, () => {}).finally(() => { refreshing = false; });
  };
  try {
    const signal = AbortSignal.timeout(10000);
    await mcp.connect(signal);
    register(await mcp.tools(signal));
    const watchAbort = new AbortController();
    pi.on("session_shutdown", () => watchAbort.abort());
    mcp.watch(refreshTools, watchAbort.signal);
  } catch (error) {
    pi.on("session_start", async (_event, ctx) => ctx.ui.notify("Aux's tools are unavailable: " + (error?.message ?? error), "warning"));
  }
}
`;
