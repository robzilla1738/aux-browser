import AuxCore
import SwiftUI

/// Name, icon and theme for a Space, previewed live on the backdrop as you change it.
/// The theme picker follows desktop's: mode, then Aux's designed themes drawn in their real
/// shade and accent, then custom colors.
struct SpaceEditor: View {
    let spaceID: String?
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var space = LinkSpace(id: UUID().uuidString, name: "", icon: "🌱", theme: ThemePreset.named("Iris")!.theme)
    @State private var confirmDelete = false

    private static let emoji = ["🌊", "💼", "🏠", "🔬", "🎨", "📚", "🎧", "🧭", "🌱", "🔥", "🌙", "⚡️", "🍃", "🛠️", "🎮", "✈️", "🧠", "💡", "❤️"]

    private var isMacSpace: Bool {
        guard let spaceID else { return false }
        return model.isMacSpace(spaceID)
    }

    private var theme: SpaceTheme { space.theme ?? ThemePreset.standard.theme }

    var body: some View {
        let palette = AuxPalette(theme: theme, systemIsDark: model.systemIsDark)
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 26) {
                    if isMacSpace {
                        Text("This Space’s name and icon come from your Mac. The theme you choose here is this \(Device.kind)’s own.")
                            .font(AuxFont.callout)
                            .foregroundStyle(palette.inkSecondary)
                    } else {
                        nameField(palette)
                        emojiRow(palette)
                    }
                    VStack(alignment: .leading, spacing: 12) {
                        SectionLabel(text: "Theme")
                        ThemeChooser(theme: Binding(get: { theme }, set: { space.theme = $0 }))
                    }
                    fineTune(palette)
                    if let spaceID, !isMacSpace, model.state.spaces.count > 1 {
                        Button("Delete Space", role: .destructive) { confirmDelete = true }
                            .font(AuxFont.row)
                            .foregroundStyle(Brand.dangerText(isDark: palette.isDark))
                            .confirmationDialog("Delete \(space.name)?", isPresented: $confirmDelete, titleVisibility: .visible) {
                                Button("Delete Space", role: .destructive) {
                                    Haptics.warning()
                                    model.deleteLocalSpace(spaceID)
                                    dismiss()
                                }
                            } message: {
                                Text("Its tabs move to the next Space. Its pins are removed.")
                            }
                    }
                }
                .frame(maxWidth: Layout.reading)
                .padding(22)
                .frame(maxWidth: .infinity)
            }
            .scrollDismissesKeyboard(.interactively)
            .background { SpaceBackdrop(palette: palette, lit: true) }
            .environment(\.palette, palette)
            .preferredColorScheme(palette.colorScheme)
            .tint(palette.accentColor)
            .toggleStyle(AuxSwitchToggleStyle(tint: palette.controlTintColor))
            .navigationTitle(spaceID == nil ? "New Space" : "Edit Space")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button(spaceID == nil ? "Create" : "Done") {
                        Haptics.success()
                        if isMacSpace {
                            model.setTheme(theme, forMacSpace: space.id)
                        } else {
                            if space.name.trimmingCharacters(in: .whitespaces).isEmpty { space.name = "Space" }
                            model.saveLocalSpace(space)
                        }
                        dismiss()
                    }
                    .fontWeight(.semibold)
                }
            }
        }
        .presentationCornerRadius(34)
        .onAppear {
            model.refreshSystemAppearance()
            if let spaceID, let existing = model.spaces.first(where: { $0.id == spaceID }) {
                space = existing
                space.theme = model.theme(for: existing)
            }
        }
    }

    private func nameField(_ palette: AuxPalette) -> some View {
        HStack(spacing: 14) {
            Text(space.icon ?? "")
                .font(.system(size: 30))
                .frame(width: 58, height: 58)
                .glassEffect(.regular, in: .rect(cornerRadius: 18, style: .continuous))
            TextField("Name", text: $space.name, prompt: palette.prompt("Name"))
                .font(AuxFont.display)
                .foregroundStyle(palette.ink)
        }
    }

    private func emojiRow(_ palette: AuxPalette) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(Self.emoji, id: \.self) { emoji in
                    let isSelected = space.icon == emoji
                    Button {
                        Haptics.tick()
                        withAnimation(Motion.respectingReduceMotion(Motion.bouncy, reduceMotion)) { space.icon = emoji }
                    } label: {
                        Text(emoji)
                            .font(.system(size: 22))
                            .frame(width: 44, height: 44)
                            .background(isSelected ? palette.ink.opacity(0.18) : palette.ink.opacity(0.06), in: .circle)
                    }
                    .buttonStyle(.pressable)
                    .accessibilityAddTraits(isSelected ? .isSelected : [])
                }
            }
        }
        .scrollClipDisabled()
    }

    private func fineTune(_ palette: AuxPalette) -> some View {
        VStack(alignment: .leading, spacing: 16) {
            SectionLabel(text: "Fine tune")
            slider("Intensity", value: Binding(get: { theme.tintStrength }, set: { value in space.theme = with(theme) { $0.tintStrength = value } }), palette)
            slider("Grain", value: Binding(get: { theme.grain }, set: { value in space.theme = with(theme) { $0.grain = value } }), palette)
        }
    }

    private func slider(_ title: String, value: Binding<Double>, _ palette: AuxPalette) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(title).font(AuxFont.row).foregroundStyle(palette.ink)
                Spacer()
                Text("\(Int(value.wrappedValue * 100))%")
                    .font(AuxFont.code)
                    .foregroundStyle(palette.inkTertiary)
                    .contentTransition(.numericText())
            }
            Slider(value: value, in: 0...1, step: 0.05) { editing in
                if !editing { Haptics.tick() }
            }
            .tint(palette.accentColor)
            .accessibilityLabel(title)
            .accessibilityValue("\(Int((value.wrappedValue * 100).rounded()))%")
        }
    }

    private func with(_ theme: SpaceTheme, _ change: (inout SpaceTheme) -> Void) -> SpaceTheme {
        var copy = theme
        change(&copy)
        return copy
    }
}

/// Mode, then Aux's designed themes drawn in their real shade and accent, then custom colors, as on desktop. The
/// Space editor and Settings › Appearance both choose a theme with it.
struct ThemeChooser: View {
    @Binding var theme: SpaceTheme
    var showsMode = true

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var showsCustom = false

    private var previewPalette: AuxPalette {
        AuxPalette(theme: theme, systemIsDark: model.systemIsDark)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if showsMode { modePicker }
            presetGrid(palette)
            if theme.swatch.count > 1 || theme.modes.map({ $0.dark.colors.count > 1 || $0.light.colors.count > 1 }) == true {
                effect(palette)
            }
            customColors(palette)
        }
        .animation(Motion.respectingReduceMotion(Motion.snappy, reduceMotion), value: showsCustom)
        .onAppear {
            model.refreshSystemAppearance()
            showsCustom = ThemePreset.matching(theme) == nil
        }
    }

    private var modePicker: some View {
        SegmentedChips(title: "Mode", selection: Binding(get: { theme.mode }, set: { mode in
            Haptics.tick()
            withAnimation(Motion.glide) { theme = with(theme) { $0.mode = mode } }
        }), options: [(.auto, "Auto"), (.light, "Light"), (.dark, "Dark")])
    }

    private func presetGrid(_ palette: AuxPalette) -> some View {
        let current = ThemePreset.matching(theme)
        let columns = typeSize.isAccessibilitySize ? 2 : 3
        return LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 10), count: columns), spacing: 10) {
            ForEach(ThemePreset.all) { preset in
                // Each tile shows its theme in the mode this Space shows now; the selected tile reflects live tweaks too.
                let shown = with(preset.theme) {
                    $0.mode = theme.mode
                    if current == preset {
                        $0.effect = theme.effect
                        $0.aura = theme.aura
                        $0.grain = theme.grain
                        $0.tintStrength = theme.tintStrength
                    }
                }
                ThemeTile(
                    name: preset.name,
                    palette: AuxPalette(theme: shown, systemIsDark: model.systemIsDark),
                    isSelected: current == preset
                ) {
                    Haptics.tick()
                    withAnimation(Motion.glide) {
                        // A whole theme chosen: its colors and light, keeping the mode, the grain, Flat and the side the light
                        // rises from.
                        let kept = theme
                        theme = with(preset.theme) {
                            $0.mode = kept.mode
                            $0.grain = kept.grain
                            $0.effect = kept.effect
                            if let origin = kept.aura?.origin { $0.aura = with($0.shownAura) { $0.origin = origin } }
                        }
                        showsCustom = false
                    }
                }
            }
        }
    }

    /// The desktop picker's Effect section: live interactive preview, Aura or Flat, and for an Aura where its light
    /// rises and how far, how strong it is and whether a rim of light runs along the top.
    private func effect(_ palette: AuxPalette) -> some View {
        let lit = theme.effect != .flat
        let live = previewPalette
        let previewShape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        return VStack(alignment: .leading, spacing: 16) {
            // Live Space-matched preview so every Aura control produces immediate visual feedback right beside the sliders.
            ZStack(alignment: .bottomLeading) {
                SpaceBackdrop(palette: live, lit: true)
                HStack(spacing: 8) {
                    Circle()
                        .fill(live.accentColor)
                        .frame(width: 10, height: 10)
                    Text(lit ? "Aura" : "Flat")
                        .font(AuxFont.meta)
                        .foregroundStyle(live.ink)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
            }
            .frame(maxWidth: .infinity)
            .frame(height: 112)
            .clipShape(previewShape)
            .overlay { previewShape.strokeBorder(live.border, lineWidth: 0.75) }
            .accessibilityHidden(true)

            SegmentedChips(title: "Effect", selection: Binding(get: { lit }, set: { aura in
                Haptics.tick()
                withAnimation(Motion.respectingReduceMotion(Motion.glide, reduceMotion)) { theme = with(theme) { $0.effect = aura ? nil : .flat } }
            }), options: [(true, "Aura"), (false, "Flat")])
            if lit {
                SegmentedChips(title: "Light", selection: auraBinding(\.origin), options: [(.leading, "Left"), (.center, "Center"), (.trailing, "Right")])
                auraSlider("Height", \.height, in: SpaceTheme.auraHeights, palette)
                auraSlider("Spread", \.spread, in: SpaceTheme.auraSpreads, palette)
                auraSlider("Strength", \.glow, in: 0...1, palette)
                Toggle(isOn: auraBinding(\.rim)) {
                    Text("Rim light").font(AuxFont.row).foregroundStyle(palette.ink)
                }
                .toggleStyle(AuxSwitchToggleStyle(tint: palette.controlTintColor))
            }
        }
        .padding(16)
        .background(palette.card, in: .rect(cornerRadius: 22, style: .continuous))
        .animation(Motion.respectingReduceMotion(Motion.snappy, reduceMotion), value: lit)
    }

    private func auraBinding<Value>(_ key: WritableKeyPath<SpaceTheme.Aura, Value>) -> Binding<Value> {
        Binding(get: { theme.shownAura[keyPath: key] }, set: { value in
            withAnimation(Motion.glide) { theme = with(theme) { $0.aura = with($0.shownAura) { $0[keyPath: key] = value } } }
        })
    }

    private func auraSlider(_ title: String, _ key: WritableKeyPath<SpaceTheme.Aura, Double>, in range: ClosedRange<Double>, _ palette: AuxPalette) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(title).font(AuxFont.row).foregroundStyle(palette.ink)
                Spacer()
                Text("\(Int((theme.shownAura[keyPath: key] * 100).rounded()))%")
                    .font(AuxFont.code)
                    .foregroundStyle(palette.inkTertiary)
                    .contentTransition(.numericText())
            }
            Slider(value: auraBinding(key), in: range, step: 0.01) { editing in
                if !editing { Haptics.tick() }
            }
            .tint(palette.accentColor)
            .accessibilityLabel(title)
        }
    }

    private func customColors(_ palette: AuxPalette) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                Haptics.tick()
                showsCustom.toggle()
            } label: {
                HStack(spacing: 12) {
                    Image(systemName: "paintpalette")
                        .font(.system(size: 16))
                        .foregroundStyle(palette.ink)
                        .frame(width: 24)
                    Text("Custom colors")
                        .font(AuxFont.row)
                        .foregroundStyle(palette.ink)
                    Spacer()
                    if ThemePreset.matching(theme) == nil {
                        Text("In use")
                            .font(AuxFont.meta)
                            .foregroundStyle(palette.inkTertiary)
                    }
                    Image(systemName: "chevron.down")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(palette.inkTertiary)
                        .rotationEffect(.degrees(showsCustom ? 180 : 0))
                }
                .padding(.horizontal, 16)
                .frame(minHeight: 52)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            if showsCustom {
                Divider().overlay(palette.hairline).padding(.leading, 16)
                HStack(spacing: 14) {
                    ForEach(Array(theme.swatch.enumerated()), id: \.offset) { index, _ in
                        ColorWell(color: colorBinding(index))
                            .contextMenu {
                                if theme.swatch.count > 1 {
                                    Button("Remove Color", systemImage: "minus.circle", role: .destructive) { removeColor(at: index) }
                                }
                            }
                    }
                    if theme.swatch.count < 3 {
                        Button {
                            Haptics.tick()
                            addColor()
                        } label: {
                            Image(systemName: "plus")
                                .font(.system(size: 15, weight: .semibold))
                                .foregroundStyle(palette.inkSecondary)
                                .frame(width: 44, height: 44)
                                .background(palette.ink.opacity(0.08), in: .circle)
                        }
                        .buttonStyle(.pressable)
                        .accessibilityLabel("Add a color")
                    }
                    Spacer(minLength: 0)
                }
                .padding(16)
                Text("The first color is the ground; the others light it from below. Hold a color to remove it.")
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.inkTertiary)
                    .padding(.horizontal, 16)
                    .padding(.bottom, 14)
            }
        }
        .background(palette.card, in: .rect(cornerRadius: 22, style: .continuous))
    }

    // MARK: Custom colors

    /// Editing a designed theme's colors makes it a custom one, as on desktop.
    private func setColors(_ colors: [RGBColor]) {
        theme = with(theme) {
            $0.tint = colors[0]
            $0.colors = colors.count > 1 ? colors : []
            $0.modes = nil
        }
    }

    private func colorBinding(_ index: Int) -> Binding<RGBColor> {
        Binding {
            let swatch = theme.swatch
            return swatch.indices.contains(index) ? swatch[index] : swatch[0]
        } set: { color in
            var colors = theme.swatch
            guard colors.indices.contains(index) else { return }
            colors[index] = color
            setColors(colors)
        }
    }

    private func addColor() {
        var colors = theme.swatch
        let last = colors[colors.count - 1]
        colors.append(last.mixed(with: colors.count == 1 ? "#7C3AED" : "#0EA5E9", amount: 0.5))
        withAnimation(Motion.glide) { setColors(colors) }
    }

    private func removeColor(at index: Int) {
        var colors = theme.swatch
        guard colors.count > 1, colors.indices.contains(index) else { return }
        colors.remove(at: index)
        Haptics.tick()
        withAnimation(Motion.glide) { setColors(colors) }
    }

    private func with<Value>(_ value: Value, _ change: (inout Value) -> Void) -> Value {
        var copy = value
        change(&copy)
        return copy
    }
}

/// A designed theme as a tile in its real ground and light, with its accent and name, as the desktop's picker draws it.
private struct ThemeTile: View {
    var name: String
    var palette: AuxPalette
    var isSelected: Bool
    var action: () -> Void
    @Environment(\.palette) private var current
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        Button(action: action) {
            let shape = RoundedRectangle(cornerRadius: 18, style: .continuous)
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Circle()
                        .fill(palette.accentColor)
                        .frame(width: 12, height: 12)
                    Spacer()
                    if isSelected {
                        Image(systemName: "checkmark")
                            .font(.system(size: 11, weight: .bold))
                            .foregroundStyle(palette.ink)
                            .motionTransition(.scale.combined(with: .opacity))
                    }
                }
                Spacer(minLength: 4)
                Text(name)
                    .font(AuxFont.row)
                    .foregroundStyle(palette.ink)
                    .lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
                    .minimumScaleFactor(0.8)
                    .fixedSize(horizontal: false, vertical: true)
                    .multilineTextAlignment(.leading)
            }
            .padding(12)
            .frame(maxWidth: .infinity, minHeight: 78, alignment: .leading)
            .background {
                shape.fill(palette.background)
                AuraLight(palette: palette, layout: .tile).clipShape(shape)
                GrainOverlay(amount: palette.grain).clipShape(shape)
            }
            .overlay {
                shape.strokeBorder(isSelected ? current.ink : palette.ink.opacity(0.1), lineWidth: isSelected ? 2.5 : 1)
            }
            .scaleEffect(isSelected || reduceMotion ? 1 : 0.97)
            .animation(Motion.respectingReduceMotion(Motion.bouncy, reduceMotion), value: isSelected)
        }
        .buttonStyle(.pressable)
        .accessibilityLabel(name)
        .accessibilityAddTraits(isSelected ? .isSelected : [])
    }
}

/// A system color picker drawn as a round well.
private struct ColorWell: View {
    @Binding var color: RGBColor
    @Environment(\.palette) private var palette

    var body: some View {
        ColorPicker("Color", selection: Binding {
            Color(color)
        } set: { picked in
            var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
            UIColor(picked).getRed(&r, green: &g, blue: &b, alpha: &a)
            color = RGBColor(red: min(max(r, 0), 1), green: min(max(g, 0), 1), blue: min(max(b, 0), 1))
        }, supportsOpacity: false)
        .labelsHidden()
        .scaleEffect(1.25)
        .frame(width: 44, height: 44)
    }
}
