import AuxCore
import AuxRemote
import SwiftUI

/// More: everything that isn't on the dock, as cards. Tap to open, touch and hold to pin to the dock.
/// The Mac's projects are here too, so a project you work in every day can sit one tap away.
struct Catalog: View {
    var query: String
    var insets: EdgeInsets
    var pin: (DockPin) -> Void

    @Environment(AppModel.self) private var model
    @Environment(\.hasWideWorkspace) private var wide
    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize
    @ScaledMetric(relativeTo: .callout) private var cardHeight: CGFloat = 104

    private var term: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }

    private var tools: [Tool] {
        Tool.allCases.filter { tool in
            model.offers(tool) && (term.isEmpty || tool.title.localizedStandardContains(term))
        }
    }

    private var projects: [RemoteProject] {
        guard model.remote.reachesMacs else { return [] }
        return model.remote.sortedProjects.filter { !$0.archived && (term.isEmpty || $0.name.localizedStandardContains(term)) }
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                if wide {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("More")
                            .font(AuxFont.display)
                            .displayTracking()
                            .foregroundStyle(palette.ink)
                            .accessibilityAddTraits(.isHeader)
                        if term.isEmpty { pinHint }
                    }
                }
                if tools.isEmpty, projects.isEmpty {
                    ContentUnavailableView.search(text: term)
                        .padding(.top, 40)
                } else {
                    if !wide, term.isEmpty { pinHint.frame(maxWidth: .infinity) }
                    if !tools.isEmpty {
                        grid(tools.map { .tool($0) })
                    }
                    if !projects.isEmpty {
                        SectionLabel(text: "Projects on \(model.remote.host?.name ?? "your Mac")")
                            .padding(.top, 8)
                        grid(projects.map { model.pin(for: $0) })
                    }
                }
            }
            .workspacePanel(expanded: wide)
            .padding(.top, insets.top)
            .padding(.bottom, insets.bottom)
            .frame(maxWidth: .infinity)
        }
        .scrollIndicators(.hidden)
        .scrollDismissesKeyboard(.interactively)
        .scrollEdgeEffectStyle(.soft, for: .vertical)
    }

    private var pinHint: some View {
        Text(model.dockPins.isEmpty ? "Touch and hold an item to pin it to the dock" : "Touch and hold an item to pin or unpin it")
            .font(AuxFont.meta)
            .foregroundStyle(palette.inkTertiary)
    }

    private func grid(_ pins: [DockPin]) -> some View {
        // Two across on a phone, more on a wider window, one at a large text size.
        let size: GridItem.Size = wide ? .adaptive(minimum: 200) : .adaptive(minimum: 150, maximum: 220)
        let columns = [GridItem(typeSize.isAccessibilitySize ? .flexible() : size, spacing: 14)]
        return LazyVGrid(columns: columns, spacing: 14) {
            ForEach(pins) { item in
                card(item)
            }
        }
    }

    private func card(_ item: DockPin) -> some View {
        let pinned = model.isPinned(item)
        let accessibleRow = Device.isPad && typeSize.isAccessibilitySize
        let glyph = CatalogGlyph(pin: item, size: 30)
            .anchorPreference(key: GlyphLocations.self, value: .bounds) { [.card(item.id): $0] }
        let heading = HStack(alignment: .firstTextBaseline) {
            Text(item.title)
                .font(AuxFont.row)
                .foregroundStyle(palette.ink)
                .lineLimit(accessibleRow ? nil : 2)
                .multilineTextAlignment(.leading)
            Spacer(minLength: 0)
            if pinned {
                Image(systemName: "pin.fill")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(palette.inkTertiary)
                    .accessibilityHidden(true)
            }
        }
        return Button {
            open(item)
        } label: {
            Group {
                if accessibleRow {
                    HStack(spacing: 14) {
                        glyph
                        heading
                    }
                    .padding(18)
                } else {
                    VStack(alignment: .leading, spacing: 8) {
                        heading
                        Spacer(minLength: typeSize.isAccessibilitySize ? 4 : 0)
                        glyph
                    }
                    .padding(18)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .frame(minHeight: typeSize.isAccessibilitySize ? nil : cardHeight)
                    .aspectRatio(typeSize <= .large ? 1.59 : nil, contentMode: .fit)
                }
            }
            .workspaceCard(cornerRadius: 24)
        }
        .buttonStyle(CatalogCardButtonStyle { pin(item) })
        .pointerHighlight(in: .rect(cornerRadius: 24, style: .continuous))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(item.title)
        .accessibilityValue(pinned ? "Pinned" : "")
        .accessibilityAddTraits(.isButton)
        .accessibilityAction { open(item) }
        .accessibilityAction(named: Text(pinned ? "Unpin from dock" : "Pin to dock")) { pin(item) }
        .accessibilityHint(pinned ? "Touch and hold to unpin from the dock" : "Touch and hold to pin to the dock")
    }

    private func open(_ item: DockPin) {
        switch item {
        case .tool(let tool): model.perform(tool)
        case .project(let id, _, let host):
            Haptics.open()
            model.openProject(id, host: host)
        }
    }
}

private struct CatalogCardButtonStyle: PrimitiveButtonStyle {
    var pin: () -> Void

    func makeBody(configuration: Configuration) -> some View {
        CatalogCardPress(configuration: configuration, pin: pin)
    }
}

private struct CatalogCardPress: View {
    var configuration: PrimitiveButtonStyleConfiguration
    var pin: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var pressing = false

    var body: some View {
        configuration.label
            .overlay {
                CatalogCardControl(open: configuration.trigger, pin: pin, pressing: $pressing)
                    .accessibilityHidden(true)
            }
            .scaleEffect(pressing && !reduceMotion ? 0.95 : 1)
            .animation(pressing ? .easeOut(duration: CatalogCardControl.holdDuration) : Motion.respectingReduceMotion(Motion.bouncy, reduceMotion), value: pressing)
    }
}

/// The scroll view owns a drag. A hold cancels the touch on the same control that handles the tap.
private struct CatalogCardControl: UIViewRepresentable {
    var open: () -> Void
    var pin: () -> Void
    @Binding var pressing: Bool

    static let holdDuration = 0.45

    func makeUIView(context: Context) -> Control {
        let control = Control()
        control.isAccessibilityElement = false
        control.accessibilityElementsHidden = true
        control.addAction(UIAction { [weak control] _ in control?.open() }, for: .primaryActionTriggered)
        let hold = UILongPressGestureRecognizer(target: control, action: #selector(Control.didHold(_:)))
        hold.minimumPressDuration = Self.holdDuration
        control.addGestureRecognizer(hold)
        return control
    }

    func updateUIView(_ control: Control, context: Context) {
        control.open = open
        control.pin = pin
        control.highlight = { pressing = $0 }
    }

    final class Control: UIButton {
        var open: () -> Void = {}
        var pin: () -> Void = {}
        var highlight: (Bool) -> Void = { _ in }

        override var isHighlighted: Bool {
            didSet { if oldValue != isHighlighted { highlight(isHighlighted) } }
        }

        @objc func didHold(_ hold: UILongPressGestureRecognizer) {
            if hold.state == .began { pin() }
        }
    }
}
