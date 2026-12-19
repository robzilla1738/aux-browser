import AuxCore
import AuxRemote
import SwiftUI

/// The Mac runs the widget, including its schedule, credentials and model. The phone reads
/// that saved result. Opening Widgets must never trigger a new provider request.
struct MacWidget: Identifiable, Equatable {
    let id: String
    let title: String
    let revision: Int
    let record: JSONValue

    init?(_ json: JSONValue) {
        guard let id = json["id"]?.text, let title = json["title"]?.text,
              let revision = json["revision"]?.int else { return nil }
        self.id = id
        self.title = title
        self.revision = revision
        record = json
    }

    /// Older Mac builds sometimes store a structured model reply as a fenced
    /// string. Respect literal strings for text and custom cards.
    private static func structured(_ input: JSONValue?) -> JSONValue? {
        guard var source = input?.string?.trimmingCharacters(in: .whitespacesAndNewlines) else { return nil }
        let fence = String(repeating: "\u{60}", count: 3)
        if source.hasPrefix(fence), source.hasSuffix(fence), let start = source.firstIndex(of: "\n") {
            source = String(source[start...].dropLast(3))
        }
        for _ in 0..<2 {
            guard let value = try? JSONDecoder().decode(JSONValue.self, from: Data(source.utf8)) else { return nil }
            if value.object != nil || value.array != nil { return value }
            guard let string = value.string else { break }
            source = string
        }
        return nil
    }

    var summary: String? {
        kind != "text" && Self.structured(record["summary"]) != nil ? nil : record["summary"]?.text
    }

    var data: JSONValue {
        let input = [record["data"], record["source"]?["data"]].compactMap { $0 }.first { $0 != .null }
        if let input {
            if !["custom", "text", "clock"].contains(kind), let decoded = Self.structured(input),
               kind != "list" || decoded.array != nil || decoded["items"]?.array != nil { return decoded }
            return input
        }
        return record["modelData"] ?? (kind != "text" ? Self.structured(record["summary"]) : nil) ?? .null
    }
    var series: [JSONValue] { data["series"]?.array ?? data.array ?? [] }
    var points: [Double] { series.compactMap { $0["value"]?.double ?? $0.double } }
    var kind: String { record["kind"]?.text ?? "text" }
    var pinned: Bool { record["pins"]?["home"]?.bool == true }
    var paused: Bool { record["paused"]?.bool == true }
    var appearance: JSONValue { record["appearance"] ?? [:] }

    /// A standalone accent is compatible with the Space's surface. Explicit
    /// paint keeps the Mac's preset defaults, even when the preset is Auto.
    var usesAutomaticPalette: Bool {
        let options = appearance
        return (options["preset"]?.string ?? "auto") == "auto" &&
            (options["fill"]?.string ?? "default") == "default" &&
            options["foreground"]?.string == nil && options["background"]?.string == nil &&
            options["secondary"]?.string == nil
    }
    var rank: Double { record["order"]?["home"]?.double ?? .infinity }

    func visible(in space: String?) -> Bool {
        record["spaceId"]?.text == nil || record["spaceId"]?.text == space
    }

    static func display(_ part: JSONValue) -> String? {
        if let number = part.double { return number.formatted() }
        if let label = part["label"]?.text, let value = part["value"], let text = value.text ?? value.double?.formatted() {
            return label + "  " + text
        }
        if let value = part.bool { return value ? "Yes" : "No" }
        return part.text ?? part["title"]?.text ?? part["label"]?.text ?? part["text"]?.text ?? part["value"]?.text
    }

    var blocks: [JSONValue] { record["blocks"]?.array ?? [] }

    /// The Mac accepts dotted keys and JSON Pointers. Numeric keys select
    /// array positions only when the current node really is an array.
    func field(at path: String) -> JSONValue? {
        let keys = path.hasPrefix("/") ? path.dropFirst().components(separatedBy: "/").map {
            $0.replacingOccurrences(of: "~1", with: "/").replacingOccurrences(of: "~0", with: "~")
        } : path.split(separator: ".").map(String.init)
        return keys.reduce(Optional(data)) { current, key in
            if let index = Int(key), current?.array != nil { return current?[index] }
            return current?[key]
        }
    }

    static func link(_ value: JSONValue?) -> URL? {
        guard let target = value?.text, let url = URL(string: target),
              ["https", "http"].contains(url.scheme?.lowercased()), url.host != nil,
              url.user == nil, url.password == nil else { return nil }
        return url
    }

    var lines: [String] {
        if kind == "list", let items = data["items"]?.array ?? data.array { return items.compactMap(Self.display) }
        if kind == "text", let summary { return [summary] }
        let value = data["value"] ?? series.last?["value"] ?? series.last ?? data
        guard let text = Self.display(value) else { return [] }
        return [text + (record["unit"]?.text ?? "")]
    }

    /// Match the Mac's opaque visual frame. Encode the JSON twice so object keys and
    /// strings are always data, including embedded closing script tags.
    func document(compact: Bool) -> String? {
        // The HTML is the frame's identity. A reordered object in a fresh
        // snapshot must not reload a text field under the user's fingers.
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        guard kind == "custom", let html = (compact ? record["compactHtml"]?.text : nil) ?? record["html"]?.text,
              let encoded = try? encoder.encode(data),
              let quoted = try? JSONEncoder().encode(String(decoding: encoded, as: UTF8.self)) else { return nil }
        let json = String(decoding: quoted, as: UTF8.self).replacingOccurrences(of: "<", with: #"\u003c"#)
        return "<script>window.widgetData=JSON.parse(\(json))</script>" + html
    }

    func edit(pin: Bool? = nil, paused: Bool? = nil) -> JSONValue {
        var spec = record.object ?? [:]
        if let pin {
            var pins = spec["pins"]?.object ?? [:]
            pins["home"] = .bool(pin)
            spec["pins"] = .object(pins)
        }
        if let paused { spec["paused"] = .bool(paused) }
        for key in ["id", "data", "modelData", "state", "stateVersion", "revision", "summary", "updatedAt", "refreshedAt", "nextAt", "error", "runs", "versions", "hasSecret"] {
            spec[key] = nil
        }
        return ["id": .string(id), "revision": .number(Double(revision)), "spec": .object(spec)]
    }

    /// Match the desktop's portable, paused template. Never serialize a live account record.
    var template: String? {
        let fields = ["title", "kind", "size", "intervalMinutes", "schedule", "position", "appearance", "accent", "density", "font", "unit", "html", "compactHtml", "blocks"]
        var spec = record.object?.filter { fields.contains($0.key) } ?? [:]
        let sourceFields = ["kind", "unit", "auth", "path", "header"]
        spec["source"] = .object(record["source"]?.object?.filter { sourceFields.contains($0.key) } ?? [:])
        if let actions = record["actions"]?.array {
            spec["actions"] = .array(actions.compactMap { action -> JSONValue? in
                guard action["kind"]?.text == "refresh", let label = action["label"]?.text else { return nil }
                return ["kind": "refresh", "label": .string(label)]
            })
        }
        spec["paused"] = .bool(true)
        spec["pins"] = ["home": false, "mini": false]
        let envelope: JSONValue = ["format": "aux.widget", "version": 1, "widget": .object(spec)]
        guard let data = try? JSONEncoder().encode(envelope) else { return nil }
        return String(decoding: data, as: UTF8.self)
    }
}

@MainActor @Observable
final class MacWidgetLibrary {
    private(set) var owner: MacSpaceOwner?
    private(set) var enabled = false
    private(set) var widgets: [MacWidget] = []
    private(set) var problem: String?
    private(set) var saving = false
    private(set) var hasLoaded = false
    var loading: Bool { request != nil && !saving }
    private var request: UUID?
    private var refreshPending = false
    @ObservationIgnored private var stores: [String: WidgetStorage] = [:]

    func storage(for id: String, owner: MacSpaceOwner, remote: RemoteStore) -> WidgetStorage {
        if let stored = stores[id] { return stored }
        let created = WidgetStorage(remote: remote, owner: owner, id: id)
        stores[id] = created
        return created
    }

    func clear() {
        owner = nil
        widgets = []
        hasLoaded = false
        stores = [:]
        enabled = false
        saving = false
        problem = nil
        request = nil
        refreshPending = false
    }

    #if DEBUG
    private static let sample: [JSONValue] = [
        ["id": "london", "kind": "clock", "revision": 1, "title": "London",
         "source": ["kind": "clock", "timezone": "Europe/London"], "appearance": ["clock": "analog"], "pins": ["home": true]],
        ["id": "traffic", "kind": "trend", "revision": 1, "title": "Site visitors",
         "data": ["series": [218, 310, 260, 570, 488, 900, 818, 1082, 1247], "detail": "Today  ·  +12%"],
         "pins": ["home": true, "mini": true], "position": ["dock": "bottom"]],
        ["id": "weather", "kind": "weather", "revision": 1, "title": "Birmingham",
         "unit": "°", "data": ["value": 63, "code": 1, "detail": "Mostly sunny"], "pins": ["home": true, "mini": true],
         "position": ["dock": "bottom"]],
        ["id": "calendar", "kind": "clock", "revision": 1, "title": "Calendar",
         "appearance": ["clock": "calendar"], "source": ["kind": "clock"]],
        ["id": "note", "kind": "custom", "revision": 1, "title": "Scratchpad",
         "html": "<textarea id='note' placeholder='Write a note…' style='font:inherit; color:inherit; background:transparent; border:0; width:95%; height:120px;'></textarea><script>note.value=localStorage.note||'';note.oninput=()=>localStorage.note=note.value</script>"]
    ]
    #endif

    func update(_ remote: RemoteStore, action: String? = nil, input: JSONValue = [:]) async {
        guard let scope = remote.spaceOwner, remote.isReady, remote.features.contains(.widgets) else { return }
        if owner != scope {
            clear()
            owner = scope
        }
        #if DEBUG
        if remote.isDemo {
            hasLoaded = true
            if widgets.isEmpty {
                enabled = true
                widgets = Self.sample.compactMap(MacWidget.init)
            }
            if action == "enable", let value = input["enabled"]?.bool { enabled = value }
            if let index = widgets.firstIndex(where: { $0.id == input["id"]?.text }),
               let spec = input["spec"]?.object, var row = widgets[index].record.object {
                row.merge(spec) { _, new in new }
                if let changed = MacWidget(.object(row)) { widgets[index] = changed }
            }
            return
        }
        #endif
        guard !saving, request == nil || action != nil else {
            if action == nil { refreshPending = true }
            return
        }
        let token = UUID()
        request = token
        saving = action != nil
        defer {
            if request == token {
                request = nil
                saving = false
                if refreshPending {
                    refreshPending = false
                    Task { if remote.spaceOwner == scope { await update(remote) } }
                }
            }
        }
        do {
            if let action {
                _ = try await remote.client.call("widgets." + action, host: scope.host, input: input, requiring: .widgets)
            }
            guard request == token, remote.spaceOwner == scope else { return }
            let response = try await remote.client.call("widgets.list", host: scope.host, input: [:], requiring: .widgets)
            guard request == token, remote.spaceOwner == scope else { return }
            guard let rows = response["widgets"]?.array, let active = response["enabled"]?.bool else {
                throw RemoteError(code: "BAD_RESPONSE", message: "Couldn’t read widgets from this Mac.")
            }
            hasLoaded = true
            widgets = rows.compactMap(MacWidget.init).sorted { $0.rank < $1.rank }
            let current = Set(widgets.map(\.id))
            stores = stores.filter { current.contains($0.key) }
            enabled = active
            problem = nil
        } catch {
            guard request == token, remote.spaceOwner == scope, !Task.isCancelled else { return }
            problem = error.localizedDescription
        }
    }
}

struct MacWidgetSettings: View {
    var focus: String?
    @Environment(\.palette) private var palette
    @Environment(AppModel.self) private var model
    private var library: MacWidgetLibrary { model.macWidgets }
    private var remote: RemoteStore { model.remote }

    var body: some View {
        List {
            Group {
                if !remote.features.contains(.widgets) || !remote.isReady {
                    ContentUnavailableView("Widgets unavailable", systemImage: "rectangle.3.group", description: Text("Connect to a Mac with widget support."))
                } else if let owner = remote.spaceOwner, owner == library.owner {
                    if let problem = library.problem {
                        Section {
                            Text(problem).font(AuxFont.callout)
                            Button("Try again") { Task { await library.update(remote) } }
                        }
                    }
                    if focus == nil {
                        Section {
                            Toggle("Show pinned widgets on Mac", isOn: Binding(get: { library.enabled }, set: { apply("enable", ["enabled": .bool($0)]) }))
                            CreateWidgetButton()
                        } footer: {
                            Text("Your widgets live on \(model.macName). The Mac runs updates and keeps the connections, schedule and model.")
                        }
                    }
                    if let focus, !library.widgets.contains(where: { $0.id == focus }), library.problem == nil {
                        ContentUnavailableView("Widget removed", systemImage: "rectangle.3.group")
                    }
                    ForEach(library.widgets.filter { focus == nil || $0.id == focus }) { widget in
                        Section {
                            MacWidgetCard(widget: widget, owner: owner)
                                .listRowInsets(EdgeInsets())
                                .listRowBackground(Color.clear)
                            if let message = widget.record["error"]?.text {
                                Text(message).font(AuxFont.callout).foregroundStyle(.secondary)
                            }
                            Toggle("Pin to New Tab on Mac", isOn: Binding(get: { widget.pinned }, set: { apply("save", widget.edit(pin: $0)) }))
                            Toggle("Pause updates", isOn: Binding(get: { widget.paused }, set: { apply("save", widget.edit(paused: $0)) }))
                            Button("Refresh now", systemImage: "arrow.clockwise") { apply("refresh", ["id": .string(widget.id)]) }
                            let actions = widget.record["actions"]?.array ?? []
                            ForEach(actions.indices, id: \.self) { index in
                                actionButton(actions[index], owner: owner)
                            }
                            if !remote.isDemo, let template = widget.template {
                                ShareLink(item: template) { Label("Share template", systemImage: "square.and.arrow.up") }
                            }
                        } footer: {
                            if let refreshed = widget.record["refreshedAt"]?.date {
                                Text("Updated \(refreshed, style: .relative) ago")
                            }
                        }
                    }
                } else {
                    ProgressView()
                }
            }
            .themedRows()
        }
        .disabled(library.saving)
        .navigationTitle(focus == nil ? "Widgets" : "Widget")
        .navigationBarTitleDisplayMode(.inline)
        .widgetUpdates()
        .scrollContentBackground(.hidden)
        .background { SpaceBackdrop(palette: palette) }
    }

    @ViewBuilder private func actionButton(_ action: JSONValue, owner: MacSpaceOwner) -> some View {
        if let label = action["label"]?.text, let target = action["target"]?.text {
            switch action["kind"]?.text {
            case "url":
                if let url = MacWidget.link(.string(target)) {
                    Button(label, systemImage: "arrow.up.right") {
                        guard owner == remote.spaceOwner else { return }
                        model.sheet = nil
                        model.open(url)
                    }
                }
            case "routine":
                Button(label, systemImage: "play") {
                    Task {
                        guard owner == remote.spaceOwner else { return }
                        do {
                            try await remote.client.runRoutine(target, host: owner.host)
                            if owner == remote.spaceOwner { model.showToast("checkmark", "Routine started") }
                        } catch {
                            if owner == remote.spaceOwner { model.showToast("exclamationmark.triangle", error.localizedDescription) }
                        }
                    }
                }
            case "chat":
                Button(label, systemImage: "bubble.left") {
                    guard owner == remote.spaceOwner else { return }
                    model.sheet = nil
                    model.prefillChat(draft: target, url: nil)
                }
            default: EmptyView()
            }
        }
    }

    private func apply(_ action: String, _ input: JSONValue) {
        let owner = library.owner
        Task {
            guard remote.spaceOwner == owner else { return }
            await library.update(remote, action: action, input: input)
        }
    }
}
