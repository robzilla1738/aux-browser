import AuxRemote
import SwiftUI

/// The gallery is independent of the Mac's New Tab and Mini pins. The Mac owns
/// ordering, Space visibility and the saved results. Only an explicit refresh
/// action asks it to run a widget.
struct WidgetGallery: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @State private var allSpaces = false

    private var remote: RemoteStore { model.remote }
    private var library: MacWidgetLibrary { model.macWidgets }
    private var canRead: Bool {
        remote.isReady && remote.spaceOwner != nil && remote.features.contains(.widgets)
    }

    var body: some View {
        Group {
            if !canRead {
                ContentUnavailableView {
                    Label("Connect your Mac", systemImage: "desktopcomputer")
                } description: {
                    Text(remote.isReady ? "Update Aux on your Mac to see its widgets." : "Connect to Aux on your Mac to see your widgets here.")
                } actions: {
                    Button("Mac connection") { model.sheet = .macLink }.buttonStyle(.bordered)
                }
            } else if let owner = remote.spaceOwner {
                content(owner: owner)
                    .id(owner)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(palette.background.ignoresSafeArea())
        .navigationTitle("Widgets")
        .toolbar {
            ToolbarItem(placement: .topBarLeading) {
                Menu {
                    let pinned = model.isPinned(.tool(.widgets))
                    Button(pinned ? "Unpin from Dock" : "Pin to Dock", systemImage: pinned ? "pin.slash" : "pin") {
                        model.togglePin(.tool(.widgets))
                    }
                    if canRead {
                        CreateWidgetButton()
                        NavigationLink { MacWidgetSettings() } label: { Label("Manage widgets", systemImage: "slider.horizontal.3") }
                    }
                } label: { Label("Widget options", systemImage: "ellipsis") }
            }
        }
        .widgetUpdates()
    }

    private func content(owner: MacSpaceOwner) -> some View {
        let activeSpace = model.activeRemoteSpace?.spaceID
        let current = owner == library.owner
        let widgets = current ? library.widgets : []
        let here = widgets.filter { $0.visible(in: activeSpace) }
        let items = allSpaces || activeSpace == nil ? widgets : here
        let problem = current ? library.problem : nil
        let firstLoad = !current || !library.hasLoaded && problem == nil
        let columns = [GridItem(.adaptive(minimum: 292), spacing: 16, alignment: .top)]
        return ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                Label(model.macName, systemImage: "desktopcomputer")
                    .foregroundStyle(palette.inkSecondary)
                    .font(AuxFont.callout)
                if activeSpace != nil, here.count < widgets.count {
                    Picker("Widget scope", selection: $allSpaces) {
                        Text("This Space").tag(false)
                        Text("All Spaces").tag(true)
                    }
                    .pickerStyle(.segmented)
                }
                if let problem {
                    Label(problem, systemImage: "exclamationmark.triangle").font(AuxFont.callout)
                    Button("Try again") { Task { await library.update(remote) } }
                }
                if firstLoad {
                    LazyVGrid(columns: columns, spacing: 16) {
                        ForEach(0..<4, id: \.self) { _ in LoadingSkeleton(.widget) }
                    }
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel("Loading widgets")
                } else if items.isEmpty, problem == nil {
                    ContentUnavailableView {
                        Label(library.widgets.isEmpty ? "No widgets yet" : "No widgets in this Space", systemImage: "rectangle.3.group")
                    } description: {
                        Text("Ask Aux to create one on \(model.macName).")
                    } actions: {
                        CreateWidgetButton().buttonStyle(.bordered)
                    }
                } else {
                    LazyVGrid(columns: columns, spacing: 16) {
                        ForEach(items) { widget in
                            NavigationLink {
                                MacWidgetSettings(focus: widget.id)
                            } label: {
                                MacWidgetCard(widget: widget, owner: owner, compact: true)
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("widget.\(widget.id)")
                            .accessibilityLabel(widget.title, isEnabled: widget.kind == "custom" || widget.appearance["hideTitle"]?.bool == true)
                            .accessibilityHint("Open widget and controls")
                        }
                    }
                }
            }
            .padding(.horizontal, 20)
            .padding(.vertical, 12)
        }
        .scrollBounceBehavior(.basedOnSize)
    }
}

struct CreateWidgetButton: View {
    @Environment(AppModel.self) private var model
    @State private var creating = false

    var body: some View {
        Button {
            creating = true
            Task {
                defer { creating = false }
                await model.setupOnMac("Help me create a widget for Aux. Ask what I want to see, then ask for any missing details one at a time. Let me choose the data source, layout, model and refresh schedule. Pin it to New Tab when ready.")
            }
        } label: {
            Label("Create in chat", systemImage: "bubble.left.and.text.bubble.right")
        }
        .disabled(creating || model.remote.isDemo)
    }
}

private struct WidgetUpdates: ViewModifier {
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var phase

    private var visibleOwner: MacSpaceOwner? {
        let remote = model.remote
        return phase == .active && remote.isReady && remote.features.contains(.widgets) ? remote.spaceOwner : nil
    }

    func body(content: Content) -> some View {
        content
            .task(id: visibleOwner) {
                guard let scope = visibleOwner else { return }
                while !Task.isCancelled, visibleOwner == scope {
                    await model.macWidgets.update(model.remote)
                    if model.remote.features.contains(.widgetEvents), !model.remote.isDemo {
                        await listen(owner: scope)
                    }
                    // Older Macs and unavailable streams still refresh while visible.
                    do { try await Task.sleep(for: .seconds(30)) }
                    catch { return }
                }
            }
            .refreshable { await model.macWidgets.update(model.remote) }
    }

    private func listen(owner: MacSpaceOwner) async {
        do {
            guard let stream = try await model.remote.client.widgetEvents(host: owner.host) else { return }
            defer { stream.close() }
            for try await event in stream.events {
                guard !Task.isCancelled, visibleOwner == owner else { return }
                switch event {
                case .ready, .widgetsChanged: await model.macWidgets.update(model.remote)
                case .error: return
                default: continue
                }
            }
        } catch { return }
    }
}

extension View {
    func widgetUpdates() -> some View { modifier(WidgetUpdates()) }
}
