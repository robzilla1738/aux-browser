import AuxCore
import AuxRemote
import SwiftUI

/// A round Liquid Glass button for the bars.
struct GlassCircleButton<Label: View>: View {
    var size: CGFloat = 48
    var surface: AuxPalette? = nil
    var action: () -> Void
    @ViewBuilder var label: () -> Label

    var body: some View {
        if let surface {
            button.readableGlass(surface, interactive: true, in: .circle)
        } else {
            button.glassEffect(.clear.interactive(), in: .circle)
        }
    }

    private var button: some View {
        Button {
            Haptics.tap()
            action()
        } label: {
            label()
                .frame(width: size, height: size)
                .contentShape(.circle)
        }
        .buttonStyle(.pressable)
        .pointerHighlight(in: .circle)
    }
}

extension View {
    /// What a trackpad or mouse pointer does over a control on iPad: it takes the control's shape and lights it.
    func pointerHighlight(in shape: some Shape) -> some View {
        contentShape(.hoverEffect, shape).hoverEffect(.highlight)
    }

    /// Return on a hardware keyboard, for a field that sends what's typed: Return and ⌘Return send, and Shift-Return
    /// and Option-Return break the line where the caret is. A software keyboard is left as it was. `text` and
    /// `selection` are the field's own state, not a store's (see `DraftSync`), so the break and its caret land together.
    func messageReturn(text: Binding<String>, selection: Binding<TextSelection?>, focused: FocusState<Bool>.Binding, send: @escaping () -> Void) -> some View {
        modifier(MessageReturn(text: text, selection: selection, focused: focused, send: send))
    }
}

/// A multi-line field submits on a hardware Return whatever is held with it but Option, which is already its line
/// break, and a key press can't stop that. So the press only notes Shift, and the submit that follows breaks the line
/// instead of sending, and keeps the keyboard in the field.
private struct MessageReturn: ViewModifier {
    @Binding var text: String
    @Binding var selection: TextSelection?
    var focused: FocusState<Bool>.Binding
    var send: () -> Void
    /// Shift is down with the Return about to be submitted.
    @State private var breaksLine = false

    func body(content: Content) -> some View {
        content
            .onKeyPress(.return, phases: [.down, .repeat]) { press in
                breaksLine = press.modifiers.contains(.shift)
                return .ignored
            }
            .onSubmit {
                guard breaksLine else { return send() }
                var caret = text.endIndex..<text.endIndex
                if case .selection(let range) = selection?.indices, range.upperBound <= text.endIndex { caret = range }
                let offset = text.distance(from: text.startIndex, to: caret.lowerBound)
                text.replaceSubrange(caret, with: "\n")
                selection = TextSelection(insertionPoint: text.index(text.startIndex, offsetBy: offset + 1))
                focused.wrappedValue = true
            }
            // The line is broken; a submit that no key press comes before, from a software keyboard, sends.
            .onChange(of: text) { breaksLine = false }
    }
}

/// A Space's symbol or emoji, or a dot in its accent color when it has no icon.
struct SpaceIcon: View {
    var symbol: String?
    var emoji: String?
    var dotColor: Color?
    var palette: AuxPalette
    var size: CGFloat = 18

    init(space: LinkSpace, palette: AuxPalette, size: CGFloat = 18) {
        if let icon = space.icon {
            self.symbol = RemoteSpaceGlyph.symbolName(for: icon)
            self.emoji = RemoteSpaceGlyph.emoji(for: icon)
        } else {
            self.symbol = nil
            self.emoji = nil
        }
        self.dotColor = palette.accentColor
        self.palette = palette
        self.size = size
    }

    init(macSpace: RemoteMacSpace, palette: AuxPalette, size: CGFloat = 18) {
        self.symbol = macSpace.symbolName
        self.emoji = macSpace.emojiIcon
        self.dotColor = macSpace.colorHex.flatMap(RGBColor.init(hex:)).map { Color($0) }
        self.palette = palette
        self.size = size
    }

    init(symbol: String? = nil, emoji: String? = nil, dotColor: Color? = nil, palette: AuxPalette, size: CGFloat = 18) {
        self.symbol = symbol
        self.emoji = emoji
        self.dotColor = dotColor
        self.palette = palette
        self.size = size
    }

    var body: some View {
        Group {
            if let symbol {
                Image(systemName: symbol)
                    .font(.system(size: size * 0.8, weight: .semibold))
                    .foregroundStyle(palette.inkSecondary)
            } else if let emoji {
                Text(emoji)
                    .font(.system(size: size * 0.9))
            } else {
                Circle()
                    .fill(dotColor ?? palette.accentColor)
                    .frame(width: size * 0.62, height: size * 0.62)
                    .overlay(Circle().stroke(palette.ink.opacity(0.35), lineWidth: 1))
            }
        }
        .accessibilityHidden(true)
    }
}

struct SectionLabel: View {
    var text: String
    var trailing: String?
    var action: (() -> Void)?
    @Environment(\.palette) private var palette

    var body: some View {
        HStack {
            Text(text)
                .font(AuxFont.row)
                .foregroundStyle(palette.inkSecondary)
            Spacer()
            if let trailing, let action {
                Button(trailing) {
                    Haptics.tap()
                    action()
                }
                .font(AuxFont.meta)
                .foregroundStyle(palette.accentColor)
            }
        }
    }
}

/// A rounded icon tile for settings rows: ink on a quiet tile, or, given a color, a filled tile
/// for the one row that should stand out.
struct SettingsGlyph: View {
    var symbol: String
    var color: Color?
    @Environment(\.palette) private var palette
    @Environment(\.self) private var environment

    var body: some View {
        Image(systemName: symbol)
            .font(.system(size: 14, weight: .semibold))
            .foregroundStyle(glyph)
            .frame(width: 29, height: 29)
            .background(color ?? palette.ink.opacity(palette.isDark ? 0.12 : 0.07), in: .rect(cornerRadius: 7, style: .continuous))
    }

    /// Contrasting glyph ink meeting WCAG >= 3:1 UI contrast on every filled accent tile.
    private var glyph: Color {
        guard let color else { return palette.ink.opacity(0.82) }
        let tile = color.resolve(in: environment)
        let rgb = RGBColor(red: Double(tile.red), green: Double(tile.green), blue: Double(tile.blue))
        return Color(rgb.contrastingGlyph)
    }
}

/// Applies a switch-safe track tint holding >= 3.5:1 against white toggle thumbs (including Dark Default)
/// without mutating text/link accent contrast elsewhere.
struct AuxSwitchToggleStyle: ToggleStyle {
    var tint: Color

    func makeBody(configuration: Configuration) -> some View {
        Toggle(configuration)
            .toggleStyle(.switch)
            .tint(tint)
    }
}

extension View {
    /// Theme-coloured glass for controls and panels that float over page content.
    func readableGlass(_ palette: AuxPalette, interactive: Bool = false, in shape: some Shape) -> some View {
        modifier(ReadableGlass(palette: palette, interactive: interactive, shape: shape))
    }

    /// Keep the workspace's glass edge while toning down detail from scrolling content beneath it.
    func workspaceGlass(interactive: Bool = false, in shape: some Shape) -> some View {
        modifier(WorkspaceGlass(interactive: interactive, shape: shape))
    }

    /// Use the Space's raised surface throughout a browser sheet and its presentation chrome.
    func browserSheetSurface(_ palette: AuxPalette) -> some View {
        background(palette.card.ignoresSafeArea())
            .presentationBackground(palette.card)
            .environment(\.colorScheme, palette.colorScheme)
    }
}

private struct ReadableGlass<Surface: Shape>: ViewModifier {
    var palette: AuxPalette
    var interactive: Bool
    var shape: Surface

    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    func body(content: Content) -> some View {
        if reduceTransparency {
            content
                .background(palette.card, in: shape)
                .overlay(shape.stroke(palette.border, lineWidth: 0.75))
        } else {
            let glass = Glass.regular.tint(palette.card.opacity(0.25))
            content
                .background(palette.card.opacity(0.88), in: shape)
                .glassEffect(interactive ? glass.interactive() : glass, in: shape)
        }
    }
}

private struct WorkspaceGlass<Surface: Shape>: ViewModifier {
    var interactive: Bool
    var shape: Surface

    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    func body(content: Content) -> some View {
        content
            .background(palette.card.opacity(reduceTransparency ? 1 : 0.76), in: shape)
            .glassEffect(interactive ? .clear.interactive() : .clear, in: shape)
    }
}

/// Green when the Mac is connected, amber while connecting, grey when away.
struct LinkStatusDot: View {
    var state: LinkStatusKind
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var pulse = false

    private var animates: Bool { state == .connecting && !reduceMotion }

    var body: some View {
        Circle()
            .fill(state.color)
            .frame(width: 8, height: 8)
            .overlay {
                if animates {
                    Circle().stroke(state.color, lineWidth: 2).scaleEffect(pulse ? 2.2 : 1).opacity(pulse ? 0 : 0.8)
                }
            }
            .onChange(of: animates, initial: true) { _, shouldAnimate in
                if shouldAnimate {
                    pulse = false
                    withAnimation(.easeOut(duration: 1.2).repeatForever(autoreverses: false)) { pulse = true }
                } else {
                    withAnimation(.easeOut(duration: 0.15)) { pulse = false }
                }
            }
    }
}

enum LinkStatusKind: Equatable {
    case unpaired, connecting, connected, offline

    var color: Color {
        switch self {
        case .connected: Color(RGBColor("#34D399"))
        case .connecting: Brand.amber
        case .offline, .unpaired: Color.gray
        }
    }
}

/// How tall the app's two button styles stand: `regular` for a screen's one action, `compact` for a card's row of
/// choices (an approval's Allow once, Allow for this chat, Decline), still at least 44pt to touch.
enum AuxButtonSize {
    case regular, compact

    var font: Font { self == .regular ? AuxFont.headline : AuxFont.row }
    var minHeight: CGFloat { self == .regular ? 54 : 44 }
    var horizontal: CGFloat { self == .regular ? 18 : 12 }
    var vertical: CGFloat { self == .regular ? 12 : 8 }
}

/// The one thing to do: an ink capsule.
struct PrimaryButtonStyle: ButtonStyle {
    var size: AuxButtonSize = .regular
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(size.font)
            .multilineTextAlignment(.center)
            .foregroundStyle(palette.isDark ? Brand.night : Brand.paper)
            .padding(.horizontal, size.horizontal)
            .padding(.vertical, size.vertical)
            .frame(maxWidth: .infinity, minHeight: size.minHeight)
            .background(palette.ink, in: .capsule)
            .scaleEffect(configuration.isPressed && !reduceMotion ? 0.97 : 1)
            .opacity(configuration.isPressed ? 0.9 : 1)
            .animation(Motion.respectingReduceMotion(Motion.bouncy, reduceMotion), value: configuration.isPressed)
    }
}

/// Everything beside it: ink on clear glass.
struct SecondaryButtonStyle: ButtonStyle {
    var size: AuxButtonSize = .regular
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(size.font)
            .multilineTextAlignment(.center)
            .foregroundStyle(palette.ink)
            .padding(.horizontal, size.horizontal)
            .padding(.vertical, size.vertical)
            .frame(maxWidth: .infinity, minHeight: size.minHeight)
            .glassEffect(.clear.interactive(), in: .capsule)
            .scaleEffect(configuration.isPressed && !reduceMotion ? 0.97 : 1)
            .opacity(configuration.isPressed && reduceMotion ? 0.82 : 1)
            .animation(Motion.respectingReduceMotion(Motion.bouncy, reduceMotion), value: configuration.isPressed)
    }
}

extension View {
    /// Every sheet's one header: its title in the middle, Done on the right. `done` runs before the sheet closes, for a
    /// sheet that saves; a sheet with nothing to save just closes.
    func sheetHeader(_ title: String, done: (() -> Void)? = nil) -> some View {
        modifier(SheetHeader(title: title, done: done))
    }
}

private struct SheetHeader: ViewModifier {
    var title: String
    var done: (() -> Void)?
    @Environment(\.dismiss) private var dismiss

    func body(content: Content) -> some View {
        content
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") {
                        done?()
                        dismiss()
                    }
                }
            }
    }
}

/// A segmented control whose labels grow with Dynamic Type. A label never breaks inside a word: when the labels don't
/// fit side by side, at accessibility sizes or on a narrow screen, they stack cleanly. VoiceOver meets it as the system
/// picker.
struct SegmentedChips<Value: Hashable>: View {
    var title: String
    @Binding var selection: Value
    var options: [(value: Value, label: String)]
    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Namespace private var thumb

    var body: some View {
        Group {
            if typeSize.isAccessibilitySize {
                column
            } else {
                ViewThatFits(in: .horizontal) {
                    row
                    column
                }
            }
        }
        .accessibilityRepresentation {
            Picker(title, selection: $selection) {
                ForEach(options, id: \.value) { Text($0.label).tag($0.value) }
            }
            .pickerStyle(.segmented)
        }
    }

    private var row: some View {
        HStack(spacing: 0) { chips(stacked: false) }
            .padding(2)
            .background(palette.ink.opacity(palette.isDark ? 0.1 : 0.07), in: .capsule)
    }

    private var column: some View {
        VStack(spacing: 4) { chips(stacked: true) }
            .padding(4)
            .background(palette.ink.opacity(palette.isDark ? 0.1 : 0.07), in: .rect(cornerRadius: 16, style: .continuous))
    }

    private func chips(stacked: Bool) -> some View {
        ForEach(options, id: \.value) { option in
            let isSelected = option.value == selection
            Button {
                guard !isSelected else { return }
                withAnimation(Motion.respectingReduceMotion(Motion.snappy, reduceMotion)) { selection = option.value }
            } label: {
                Text(option.label)
                    .font(isSelected ? AuxFont.headline : AuxFont.row)
                    .foregroundStyle(palette.ink)
                    .multilineTextAlignment(.center)
                    // Side by side each label keeps its whole width; stacked it may wrap between words.
                    .fixedSize(horizontal: !stacked, vertical: true)
                    .padding(.horizontal, 12)
                    .padding(.vertical, stacked ? 9 : 7)
                    .frame(maxWidth: .infinity, minHeight: stacked ? 44 : 32)
                    .background {
                        if isSelected {
                            if stacked {
                                RoundedRectangle(cornerRadius: 12, style: .continuous)
                                    .fill(palette.isDark ? Color.white.opacity(0.16) : .white)
                                    .shadow(color: .black.opacity(palette.isDark ? 0 : 0.08), radius: 3, y: 1)
                            } else if reduceMotion {
                                Capsule()
                                    .fill(palette.isDark ? Color.white.opacity(0.16) : .white)
                                    .shadow(color: .black.opacity(palette.isDark ? 0 : 0.08), radius: 3, y: 1)
                            } else {
                                Capsule()
                                    .fill(palette.isDark ? Color.white.opacity(0.16) : .white)
                                    .shadow(color: .black.opacity(palette.isDark ? 0 : 0.08), radius: 3, y: 1)
                                    .matchedGeometryEffect(id: "thumb", in: thumb)
                            }
                        }
                    }
                    .contentShape(stacked ? AnyShape(.rect(cornerRadius: 12, style: .continuous)) : AnyShape(.capsule))
            }
            .buttonStyle(.plain)
        }
    }
}

extension View {
    /// Rows of a Form or List on the Space's card surface, so grouped lists take the theme like the rest of the app
    /// instead of the system's gray.
    func themedRows() -> some View { modifier(ThemedRows()) }
}

private struct ThemedRows: ViewModifier {
    @Environment(\.palette) private var palette
    func body(content: Content) -> some View { content.listRowBackground(palette.card) }
}
