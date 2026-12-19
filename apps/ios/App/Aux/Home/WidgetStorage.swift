import AuxRemote
import SwiftUI

struct WidgetSnapshot: Equatable {
    typealias Values = [String: String]
    let version: Int
    let values: Values

    init(version: Int, values: Values) {
        self.version = version
        self.values = values
    }

    init(response: JSONValue) throws {
        guard let version = response["version"]?.int, version >= 0,
              let values = Self.values(response["values"]) else {
            throw RemoteError(code: "BAD_RESPONSE", message: "Couldn’t read this widget’s data.")
        }
        self.init(version: version, values: values)
    }

    static func values(_ value: JSONValue?) -> Values? {
        guard let fields = value?.object else { return nil }
        let values = fields.compactMapValues(\.string)
        return values.count == fields.count ? values : nil
    }

    /// Local edits win provisionally. Never send an overlapping change until
    /// the person picks a version. A missing key is a deletion, not a blank.
    func merge(draft: Values, onto remote: Values) -> (merged: Values, conflicts: Set<String>) {
        var conflicts = Set<String>()
        var merged = remote
        for key in Set(values.keys).union(draft.keys) where draft[key] != values[key] {
            if remote[key] != values[key], remote[key] != draft[key] { conflicts.insert(key) }
            merged[key] = draft[key]
        }
        return (merged, conflicts)
    }
}

/// Shared by a widget's read-only gallery preview and interactive detail. Storage
/// is scoped to this widget and paired account. No state goes into widget specs,
/// shared templates, chat, UserDefaults or a persistent WebKit data store.
@MainActor @Observable
final class WidgetStorage {
    typealias Values = WidgetSnapshot.Values
    typealias Exchange = @MainActor (_ change: WidgetSnapshot?) async throws -> WidgetSnapshot

    private let exchange: Exchange
    private(set) var base: WidgetSnapshot?
    private(set) var draft: Values = [:]
    private(set) var conflicts: Set<String> = []
    private(set) var problem: String?
    private(set) var working = false
    private var needsRead = false

    init(exchange: @escaping Exchange) { self.exchange = exchange }

    convenience init(remote: RemoteStore, owner: MacSpaceOwner, id: String) {
        #if DEBUG
        var demo = WidgetSnapshot(version: 0, values: [:])
        #endif
        self.init { [weak remote] change in
            guard let remote, remote.spaceOwner == owner, remote.isReady else { throw CancellationError() }
            #if DEBUG
            if remote.isDemo {
                if let change { demo = WidgetSnapshot(version: change.version + 1, values: change.values) }
                return demo
            }
            #endif
            var input: [String: JSONValue] = ["id": .string(id)]
            if let change {
                input["version"] = .number(Double(change.version))
                input["values"] = .object(change.values.mapValues(JSONValue.string))
            }
            let result = try await remote.client.call(change == nil ? "widgets.state" : "widgets.updateState",
                                                      host: owner.host, input: .object(input), requiring: .widgetState)
            guard remote.spaceOwner == owner else { throw CancellationError() }
            return try WidgetSnapshot(response: result)
        }
    }

    func refresh(to version: Int? = nil) {
        if let version, let base, version <= base.version, problem == nil { return }
        needsRead = true
        problem = nil
        start()
    }

    func edit(_ values: Values) {
        guard base != nil, draft != values else { return }
        draft = values
        conflicts = conflicts.filter { base?.values[$0] != draft[$0] }
        if problem == nil { start() }
    }

    func resolve(keepMine: Bool) {
        if !keepMine {
            for key in conflicts { draft[key] = base?.values[key] }
        }
        conflicts.removeAll()
        start()
    }

    private func start() {
        guard !working else { return }
        working = true
        Task {
            defer { working = false }
            do {
                while true {
                    if needsRead {
                        needsRead = false
                        let latest = try await exchange(nil)
                        if let base {
                            let result = base.merge(draft: draft, onto: latest.values)
                            draft = result.merged
                            conflicts.formUnion(result.conflicts)
                            conflicts = conflicts.filter { draft[$0] != latest.values[$0] }
                        } else { draft = latest.values }
                        base = latest
                        if needsRead { continue }
                    }
                    guard let base, draft != base.values, conflicts.isEmpty else { return }
                    let change = WidgetSnapshot(version: base.version, values: draft)
                    do {
                        self.base = try await exchange(change)
                    } catch let error as RemoteError where error.code == "CONFLICT" {
                        needsRead = true
                    }
                }
            } catch {
                problem = error is CancellationError ? "Reconnect to save changes." : error.localizedDescription
            }
        }
    }
}

enum WidgetDocument {
    static func html(_ html: String, values: WidgetSnapshot.Values) -> String {
        let encoded = (try? JSONEncoder().encode(values)) ?? Data("{}".utf8)
        let quoted = (try? JSONEncoder().encode(String(decoding: encoded, as: UTF8.self))) ?? Data("\"{}\"".utf8)
        let json = String(decoding: quoted, as: UTF8.self).replacingOccurrences(of: "<", with: #"\u003c"#)
        return """
        <script>(() => {
        \(installStorage)
        const tell = (method, params) => parent.postMessage({jsonrpc:'2.0',method,params},'*');
        installWidgetStorage(JSON.parse(\(json)), message => tell(message.type, message.values),
          receive => addEventListener('message', event => { if (event.source === parent) receive(event.data) }));
        tell('aux-widget-storage-ready-v1');
        })()</script>
        """ + html
    }

    // Same isolated Storage implementation as Aux Mac's widgets/install-storage.js.
    private static let installStorage = #"""
    /**
     * Runs before the widget's own script in an opaque, offline frame. Keep this
     * function self-contained: Mac serializes its source and iOS runs the same code.
     * Only the host knows the widget id and has access to the daemon.
     */
    function installWidgetStorage(initial, send, subscribe) {
      const values = new Map(Object.entries(initial));
      function change(key, value) {
        if (value === null) {
          if (!values.delete(key)) return;
        } else {
          if (values.get(key) === value) return;
          values.set(key, value);
        }
        send({type: 'aux-widget-storage-v1', values: Object.fromEntries(values)});
      }
      const methods = {
        get length() { return values.size; },
        key(index) { return Array.from(values.keys())[index >>> 0] ?? null; },
        getItem(key) { return values.get(String(key)) ?? null; },
        setItem(key, value) { change(String(key), String(value)); },
        removeItem(key) { change(String(key), null); },
        clear() {
          if (!values.size) return;
          values.clear();
          send({type: 'aux-widget-storage-v1', values: {}});
        },
      };
      // Named access (store.note = "...") and Object.keys(store) work as they
      // do for Storage. A key named "getItem" never shadows the method itself.
      const storage = new Proxy(Object.create(null), {
        get(_, key) {
          if (key === Symbol.toStringTag) return 'Storage';
          return Object.hasOwn(methods, key) ? methods[key] : values.get(key);
        },
        set(_, key, value) { methods.setItem(key, value); return true; },
        deleteProperty(_, key) { methods.removeItem(key); return true; },
        ownKeys() { return Array.from(values.keys()); },
        has(_, key) { return Object.hasOwn(methods, key) || values.has(key); },
        getOwnPropertyDescriptor(_, key) {
          if (values.has(key)) return {value: values.get(key), enumerable: true, configurable: true, writable: true};
        },
      });
      Object.defineProperty(window, 'widgetStorage', {value: storage});
      Object.defineProperty(window, 'localStorage', {value: storage});
      subscribe(message => {
        if (message?.type !== 'aux-widget-storage-update-v1') return;
        const previous = new Map(values);
        values.clear();
        for (const [key, value] of Object.entries(message.values)) values.set(key, value);
        for (const key of new Set([...previous.keys(), ...values.keys()])) {
          const oldValue = previous.get(key) ?? null, newValue = values.get(key) ?? null;
          if (newValue === oldValue) continue;
          const event = new StorageEvent('storage', {key, oldValue, newValue});
          Object.defineProperty(event, 'storageArea', {value: storage});
          window.dispatchEvent(event);
        }
      });
    }
    """#
}

@MainActor
private final class WidgetFrame {
    weak var source: McpAppWebView.Frame?
    var displayed: WidgetSnapshot.Values?
}

struct CustomWidgetView: View {
    let widgetID: String
    let owner: MacSpaceOwner
    let html: String
    let preview: Bool
    let version: Int?
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @State private var storage: WidgetStorage?
    @State private var frame = WidgetFrame()
    @State private var failed = false
    @State private var attempt = 0

    var body: some View {
        let supportsStorage = model.remote.features.contains(.widgetState)
        let height: CGFloat = preview ? 122 : 280
        VStack(alignment: .leading, spacing: 8) {
            if failed {
                Button("Reload widget", systemImage: "arrow.clockwise") {
                    attempt += 1
                    failed = false
                }
            } else if !supportsStorage || storage?.base != nil {
                McpAppWebView(html: WidgetDocument.html(html, values: storage?.draft ?? [:]),
                              isDark: palette.isDark, receive: receive, fail: { failed = true })
                    .id(html)
                    .id(attempt)
                    .frame(height: height)
                    .onChange(of: storage?.draft) { deliver() }
                if !supportsStorage && !preview {
                    Text("Update Aux on your Mac to save changes to this widget.").font(AuxFont.meta)
                }
            } else if storage?.problem == nil {
                LoadingSkeleton(.preview).frame(height: height).accessibilityLabel("Loading widget")
            }
            if let storage {
                if let problem = storage.problem {
                    Text(problem).font(AuxFont.callout)
                    if !preview { Button("Try again") { storage.refresh() } }
                }
                if !storage.conflicts.isEmpty {
                    Text("This widget changed on your Mac too.").font(AuxFont.callout)
                    if !preview {
                        HStack {
                            Button("Keep mine") { storage.resolve(keepMine: true) }
                            Button("Use Mac") { storage.resolve(keepMine: false) }
                        }
                        .buttonStyle(.bordered)
                    }
                }
            }
        }
        .task(id: version) {
            guard supportsStorage, model.remote.spaceOwner == owner, model.macWidgets.owner == owner else { return }
            let store = model.macWidgets.storage(for: widgetID, owner: owner, remote: model.remote)
            storage = store
            store.refresh(to: version)
        }

    }

    private func receive(_ source: McpAppWebView.Frame, _ message: JSONValue) {
        guard owner == model.remote.spaceOwner, model.macWidgets.owner == owner,
              model.remote.features.contains(.widgetState),
              message["jsonrpc"]?.string == "2.0" else { return }
        switch message["method"]?.string {
        case "aux-widget-storage-ready-v1":
            frame.source = source
            frame.displayed = storage?.draft
        case "aux-widget-storage-v1":
            guard !preview, source === frame.source, let values = WidgetSnapshot.values(message["params"]) else { return }
            frame.displayed = values
            storage?.edit(values)
        default: break
        }
    }

    private func deliver() {
        guard let storage, owner == model.remote.spaceOwner else { return }
        guard frame.displayed != storage.draft else { return }
        frame.displayed = storage.draft
        frame.source?.send(["type": "aux-widget-storage-update-v1", "values": .object(storage.draft.mapValues(JSONValue.string))])
    }
}
