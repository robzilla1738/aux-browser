import AuxCore
import AuxRemote
import SwiftUI

struct McpAppResultRow: View {
    let result: RemoteMcpAppReceipt
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @State private var sourceScope: McpAppScope?
    @State private var presented = false

    var body: some View {
        Button {
            sourceScope = model.agent.mcpAppScope
            presented = true
        } label: {
            HStack(spacing: 12) {
                Image(systemName: "rectangle.inset.filled")
                    .font(AuxFont.body.weight(.medium))
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 3) {
                    Text(verbatim: result.title)
                        .font(AuxFont.body.weight(.medium))
                    Text(verbatim: result.server)
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.inkSecondary)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                Image(systemName: "chevron.forward")
                    .font(AuxFont.meta.weight(.semibold))
                    .foregroundStyle(palette.inkSecondary)
                    .accessibilityHidden(true)
            }
            .foregroundStyle(palette.ink)
            .padding(12)
            .contentShape(.rect)
            .background(palette.ink.opacity(palette.isDark ? 0.06 : 0.04), in: .rect(cornerRadius: 16))
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityHint("View app result")
        .sheet(isPresented: $presented) { McpAppResultSheet(result: result, scope: sourceScope) }
    }
}

enum McpAppPolicy {
    /// Matches the WebKit bridge's 4 MB message budget (`McpAppWebView.Frame.messageLimit`).
    static let maxToolArgumentsBytes = McpAppWebView.Frame.messageLimit
    /// Allows rich MCP apps to load many resources in parallel without unbounded fan-out.
    static let maxConcurrentReads = 32
}

struct McpAppScope: Equatable {
    let account: String
    let host: String
    let session: String
}

private struct McpAppResultSheet: View {
    let result: RemoteMcpAppReceipt
    let scope: McpAppScope?
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var document: RemoteMcpAppDocument?
    @State private var stage = Stage.text
    @State private var attempt = 0
    @State private var problem: String?
    @State private var preparing = false
    @State private var deciding = false
    @State private var pending: Pending?
    @State private var readerIDs: Set<JSONValue> = []
    @State private var frame: McpAppWebView.Frame?
    @AccessibilityFocusState private var approvalFocused: Bool

    private enum Stage { case loading, initializing, ready, failed, text }

    private struct Pending {
        enum Action {
            case tool(RemoteMcpAppApproval)
        }
        let id: JSONValue
        let action: Action
        var heading: String {
            switch action {
            case .tool(let call): "Allow \(call.server) to run \(call.name)?"
            }
        }
        var preview: String {
            switch action {
            case .tool(let call):
                let encoder = JSONEncoder()
                encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
                return (try? encoder.encode(call.arguments)).map { String(decoding: $0, as: UTF8.self) } ?? ""
            }
        }
        var button: String {
            switch action {
            case .tool: "Allow Once"
            }
        }
    }

    private var contextMatches: Bool { scope != nil && model.agent.mcpAppScope == scope }
    private var client: RemoteMcpApp? {
        guard let scope, contextMatches else { return nil }
        return RemoteMcpApp(client: model.remote.client, host: scope.host, session: scope.session, receipt: result)
    }

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 0) {
                Text(verbatim: result.server)
                    .font(AuxFont.callout)
                    .foregroundStyle(palette.inkSecondary)
                    .padding(.horizontal, 20)
                    .padding(.vertical, 12)
                if let document {
                    McpAppWebView(html: document.html, csp: document.csp, isDark: palette.isDark, receive: receive) {
                        setFailure("The interactive result closed. Try opening it again.")
                    }
                    .id(attempt)
                    .accessibilityHidden(stage != .ready)
                    .overlay { if stage != .ready { ProgressView("Opening App…") } }
                } else if stage == .loading {
                    ProgressView("Opening App…").frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    textResult
                }
                if let pending { approval(pending) }
                if let problem, document != nil {
                    Text(problem).font(AuxFont.callout).foregroundStyle(palette.inkSecondary).padding(16)
                }
            }
            .background { SpaceBackdrop(palette: palette) }
            .navigationTitle(result.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
                if document != nil, pending == nil, !preparing {
                    ToolbarItem(placement: .primaryAction) {
                        Button("View Text Result", systemImage: "text.alignleft") { showText() }.labelStyle(.iconOnly)
                    }
                }
            }
        }
        .task(id: attempt) { await load() }
        .onChange(of: contextMatches) { _, matches in if !matches, scope != nil { dismiss() } }
        .onChange(of: pending?.id) { _, id in approvalFocused = id != nil }
        .onDisappear { frame?.close(); frame = nil }
        .presentationDetents([.large])
        .presentationSizing(.page)
        .usesFullWidth()
    }

    private var textResult: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                if !result.text.isEmpty {
                    Text(verbatim: result.text)
                        .font(AuxFont.body)
                        .foregroundStyle(palette.ink)
                        .textSelection(.enabled)
                }
                if let problem {
                    Text(problem).font(AuxFont.callout).foregroundStyle(palette.inkSecondary)
                }
                if client != nil {
                    Text("This app receives the tool input and result from \(result.server). Actions require your approval.")
                        .font(AuxFont.callout)
                        .foregroundStyle(palette.inkSecondary)
                    Button(stage == .failed ? "Try Again" : "Open Interactive App") {
                        stage = .loading
                        attempt += 1
                    }
                        .buttonStyle(RemoteChoiceStyle(prominent: true))
                } else {
                    Label("Open this result in Aux on your Mac to use its controls.", systemImage: "laptopcomputer")
                        .font(AuxFont.callout)
                        .foregroundStyle(palette.inkSecondary)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(20)
        }
    }

    private func approval(_ request: Pending) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(verbatim: request.heading)
                .font(AuxFont.body.weight(.semibold))
                .accessibilityAddTraits(.isHeader)
                .accessibilityFocused($approvalFocused)
            ScrollView {
                Text(verbatim: request.preview)
                    .font(AuxFont.callout)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .frame(maxHeight: 100)
            ViewThatFits(in: .horizontal) {
                HStack { approvalButtons(request) }
                VStack(alignment: .leading) { approvalButtons(request) }
            }
        }
        .foregroundStyle(palette.ink)
        .padding(16)
        .background(palette.card)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("MCP app approval")
    }

    @ViewBuilder
    private func approvalButtons(_ request: Pending) -> some View {
        Button("Deny") { decide(request, allow: false) }.buttonStyle(RemoteChoiceStyle()).disabled(deciding)
        Button(request.button) { decide(request, allow: true) }.buttonStyle(RemoteChoiceStyle(prominent: true)).disabled(deciding)
    }

    private func load() async {
        guard stage == .loading else { return }
        guard let client else { stage = .text; return }
        problem = nil
        do {
            let opened: RemoteMcpAppDocument
            #if DEBUG
            if model.remote.isDemo {
                opened = RemoteDemo.mcpAppDocument
            } else {
                opened = try await client.open()
            }
            #else
            opened = try await client.open()
            #endif
            try Task.checkCancellation()
            guard contextMatches else { return }
            document = opened
            // A large app on an older phone can take a while to start; past this it's stuck, not slow.
            try await Task.sleep(for: .seconds(30))
            guard contextMatches, document != nil, stage != .ready else { return }
            setFailure("The interactive result did not finish loading.")
        } catch is CancellationError {} catch { setFailure(error.localizedDescription) }
    }

    private func showText() {
        frame?.close()
        frame = nil
        document = nil
        pending = nil
        preparing = false
        deciding = false
        readerIDs = []
        stage = .text
    }

    private func setFailure(_ reason: String) {
        showText()
        stage = .failed
        problem = reason
    }

    private func receive(_ sender: McpAppWebView.Frame, _ message: JSONValue) {
        guard contextMatches, let document, message["jsonrpc"]?.string == "2.0",
              let method = message["method"]?.string else { return }
        if let frame, frame !== sender { return }
        let params = message["params"]
        if method == "ui/notifications/initialized", stage == .initializing {
            stage = .ready
            sender.send(["jsonrpc": "2.0", "method": "ui/notifications/tool-input", "params": ["arguments": document.input]])
            sender.send(["jsonrpc": "2.0", "method": "ui/notifications/tool-result", "params": document.result])
            return
        }
        guard let id = message["id"], validID(id) else { return }
        if method == "ui/initialize", stage == .loading {
            frame = sender
            stage = .initializing
            let width = Double(sender.webView?.bounds.width ?? 0)
            let height = Double(sender.webView?.bounds.height ?? 0)
            reply(sender, id, [
                "protocolVersion": "2026-01-26",
                "hostInfo": ["name": "Aux", "version": "1.0.0"],
                "hostCapabilities": ["serverTools": [:], "serverResources": [:], "message": ["text": [:]]],
                "hostContext": ["theme": palette.isDark ? "dark" : "light", "displayMode": "fullscreen",
                                "availableDisplayModes": ["fullscreen"], "platform": "mobile",
                                "containerDimensions": ["width": .number(width), "height": .number(height)],
                                "toolInfo": ["id": .string(result.id), "tool": document.tool]],
            ])
            return
        }
        if method == "ping" { reply(sender, id, [:]); return }
        guard stage == .ready else { return reject(sender, id, "Initialize the MCP app first.") }
        switch method {
        case "resources/read": read(params, id, sender)
        case "tools/call": prepare(params, id, sender)
        case "ui/message": draft(params, id, sender)
        case "ui/request-display-mode": reply(sender, id, ["mode": "fullscreen"])
        default: reject(sender, id, "This MCP app method is unavailable.")
        }
    }

    private func validID(_ value: JSONValue) -> Bool {
        if let string = value.string { return string.utf8.count <= 128 }
        return value.double?.isFinite == true
    }

    private func read(_ params: JSONValue?, _ id: JSONValue, _ sender: McpAppWebView.Frame) {
        guard let uri = params?["uri"]?.string, uri.utf8.count <= 2048,
              uri.range(of: #"^[a-zA-Z][a-zA-Z0-9+.-]*:[^\s]+$"#, options: .regularExpression) != nil,
              let client else { return reject(sender, id, "Choose an MCP resource URI.") }
        guard readerIDs.count < McpAppPolicy.maxConcurrentReads, readerIDs.insert(id).inserted else {
            return reject(sender, id, "Wait for the current reads.")
        }
        Task {
            defer { if frame === sender { readerIDs.remove(id) } }
            do {
                #if DEBUG
                let response: JSONValue
                if model.remote.isDemo { response = ["contents": [["uri": .string(uri), "mimeType": "text/plain", "text": "Workshop checklist"]]] }
                else { response = try await client.read(uri) }
                #else
                let response = try await client.read(uri)
                #endif
                if contextMatches, frame === sender { reply(sender, id, response) }
            } catch { if contextMatches, frame === sender { reject(sender, id, error.localizedDescription) } }
        }
    }

    private func prepare(_ params: JSONValue?, _ id: JSONValue, _ sender: McpAppWebView.Frame) {
        guard !preparing, pending == nil else { return reject(sender, id, "Wait for the current approval.") }
        let args = params?["arguments"] ?? [:]
        guard let name = params?["name"]?.string, !name.isEmpty, name.utf8.count <= 256, args.object != nil,
              let bytes = try? JSONEncoder().encode(args), let client else {
            return reject(sender, id, "Choose an MCP tool and its arguments.")
        }
        guard bytes.count <= McpAppPolicy.maxToolArgumentsBytes else {
            return reject(sender, id, "Tool arguments exceed the 4 MB limit.")
        }
        preparing = true
        Task {
            defer { if frame === sender { preparing = false } }
            do {
                #if DEBUG
                let request: RemoteMcpAppApproval
                if model.remote.isDemo { request = .init(ticket: UUID(), server: result.server, name: name, arguments: args) }
                else { request = try await client.prepare(name: name, arguments: args) }
                #else
                let request = try await client.prepare(name: name, arguments: args)
                #endif
                if contextMatches, frame === sender { pending = Pending(id: id, action: .tool(request)) }
            } catch { if contextMatches, frame === sender { reject(sender, id, error.localizedDescription) } }
        }
    }

    private func draft(_ params: JSONValue?, _ id: JSONValue, _ sender: McpAppWebView.Frame) {
        guard !preparing, pending == nil else { return reject(sender, id, "Wait for the current approval.") }
        guard params?["role"]?.string == "user", let content = params?["content"] else {
            return reject(sender, id, "This app can add plain text to the chat draft.")
        }
        let parts = content.array ?? [content]
        let lines = parts.compactMap { $0["type"]?.string == "text" ? $0["text"]?.string : nil }
        let text = lines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
        // As much as a Mac chat takes in one message (its 400,000-character limit).
        guard lines.count == parts.count, !text.isEmpty, text.count <= 400_000, let scope else {
            return reject(sender, id, "This app can add plain text to the chat draft.")
        }
        // Text added to a draft the person hasn't sent changes nothing until they send it, so it goes straight in.
        do {
            try model.agent.addMcpAppText(text, scope: scope)
            reply(sender, id, [:])
            dismiss()
        } catch {
            problem = error.localizedDescription
            reject(sender, id, error.localizedDescription)
        }
    }

    private func decide(_ request: Pending, allow: Bool) {
        guard !deciding, let client, let sender = frame, pending?.id == request.id else { return }
        deciding = true
        problem = nil
        Task {
            defer {
                if frame === sender {
                    pending = nil
                    deciding = false
                }
            }
            do {
                var response: JSONValue = [:]
                switch request.action {
                case .tool(let approval):
                    #if DEBUG
                    if model.remote.isDemo { response = ["content": [["type": "text", "text": "Checklist updated"]]] }
                    else { response = try await client.decide(approval, allow: allow) }
                    #else
                    response = try await client.decide(approval, allow: allow)
                    #endif
                }
                guard contextMatches, frame === sender else { return }
                if allow {
                    reply(sender, request.id, response)
                } else { reject(sender, request.id, "The user did not allow this action.") }
            } catch {
                guard contextMatches, frame === sender else { return }
                problem = error.localizedDescription
                reject(sender, request.id, error.localizedDescription)
            }
        }
    }

    private func reply(_ sender: McpAppWebView.Frame, _ id: JSONValue, _ result: JSONValue) {
        sender.send(["jsonrpc": "2.0", "id": id, "result": result])
    }

    private func reject(_ sender: McpAppWebView.Frame, _ id: JSONValue, _ error: String) {
        sender.send(["jsonrpc": "2.0", "id": id, "error": ["code": -32000, "message": .string(error)]])
    }
}
