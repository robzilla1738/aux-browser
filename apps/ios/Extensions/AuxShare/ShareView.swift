import AuxCore
import SwiftUI

/// The share sheet in the Space's colors: a compact, cohesive stack with the shared item,
/// an optional excerpt, Ask Aux composer + quick prompts, and Open as a Tab—no empty middle void.
struct ShareView: View {
    @Bindable var model: ShareModel
    @FocusState private var typing: Bool
    @State private var appeared = false

    private var palette: AuxPalette { model.palette }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    preview
                    excerpt
                    if let error = model.saveError {
                        errorBanner(error)
                    }
                    if model.phase == .saved {
                        savedCard
                    } else if model.hasContent {
                        actionSection
                    }
                }
                .padding(.horizontal, 18)
                .padding(.top, 10)
                .padding(.bottom, 24)
                .frame(maxWidth: 560)
                .frame(maxWidth: .infinity)
                .opacity(appeared ? 1 : 0)
                .offset(y: appeared ? 0 : 12)
            }
            .scrollBounceBehavior(.basedOnSize)
            .scrollDismissesKeyboard(.interactively)
            .background { SpaceBackdrop(palette: palette) }
            .toolbar { toolbar }
            .navigationBarTitleDisplayMode(.inline)
        }
        .environment(\.colorScheme, palette.colorScheme)
        .tint(palette.accentColor)
        .task {
            Haptics.prepare()
            withAnimation(Motion.glide.delay(0.04)) { appeared = true }
        }
    }

    @ToolbarContentBuilder
    private var toolbar: some ToolbarContent {
        ToolbarItem(placement: .cancellationAction) {
            Button("Close", systemImage: "xmark") { model.cancel() }
        }
        ToolbarItem(placement: .principal) {
            HStack(spacing: 8) {
                ArchMark()
                    .fill(palette.ink)
                    .frame(width: 20, height: 20)
                Text(model.phase == .saved ? "Saved to Aux" : "Aux")
                    .font(AuxFont.headline)
                    .contentTransition(.opacity)
            }
            .foregroundStyle(palette.ink)
        }
    }

    // MARK: What's shared

    @ViewBuilder
    private var preview: some View {
        if model.phase == .loading {
            HStack(spacing: 12) {
                ProgressView()
                Text("Loading preview…")
                    .font(AuxFont.callout)
                    .foregroundStyle(palette.inkSecondary)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 16)
            .frame(height: 72)
            .glassEffect(.regular, in: .rect(cornerRadius: 22, style: .continuous))
        } else if model.isLink {
            HStack(alignment: .center, spacing: 13) {
                favicon
                VStack(alignment: .leading, spacing: 3) {
                    Text(model.title ?? model.host ?? "Link")
                        .font(AuxFont.headline)
                        .foregroundStyle(palette.ink)
                        .lineLimit(2)
                    if let displayURL, model.title != nil || displayURL != model.host {
                        Text(displayURL)
                            .font(AuxFont.meta)
                            .foregroundStyle(palette.inkSecondary.opacity(0.85))
                            .lineLimit(1)
                            .truncationMode(.middle)
                            .textSelection(.enabled)
                    }
                }
                Spacer(minLength: 0)
            }
            .padding(14)
            .glassEffect(.regular, in: .rect(cornerRadius: 22, style: .continuous))
        } else if !model.hasContent {
            VStack(spacing: 8) {
                Image(systemName: "link.badge.plus")
                    .font(.system(size: 22, weight: .medium))
                    .foregroundStyle(palette.inkSecondary)
                Text("There's nothing here Aux can use. Share a link, a page, or some text.")
                    .font(AuxFont.callout)
                    .foregroundStyle(palette.inkSecondary)
                    .multilineTextAlignment(.center)
            }
            .frame(maxWidth: .infinity)
            .padding(20)
            .glassEffect(.regular, in: .rect(cornerRadius: 22, style: .continuous))
        }
    }

    private var displayURL: String? {
        guard let url = model.url else { return nil }
        guard let host = model.host else { return url.absoluteString }
        let path = url.path
        guard !path.isEmpty, path != "/" else { return host }
        return "\(host)\(path)"
    }

    /// The selection, or the start of what Aux will read, so you can see it got the right thing.
    @ViewBuilder
    private var excerpt: some View {
        if let body = model.excerpt {
            VStack(alignment: .leading, spacing: 8) {
                Label(model.excerptLabel, systemImage: model.selection == nil ? "doc.text" : "text.quote")
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.inkSecondary)
                Text(body)
                    .font(AuxFont.callout)
                    .foregroundStyle(palette.ink.opacity(0.9))
                    .lineSpacing(3)
                    .lineLimit(model.isLink ? 6 : 12)
                    .padding(.leading, 11)
                    .overlay(alignment: .leading) {
                        Capsule().fill(palette.accentColor.opacity(0.85)).frame(width: 2.5)
                    }
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .glassEffect(.regular, in: .rect(cornerRadius: 20, style: .continuous))
            .transition(.opacity)
        }
    }

    private var favicon: some View {
        ZStack {
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(palette.accentColor.opacity(0.14))
            if let icon = model.icon {
                Image(uiImage: icon)
                    .resizable()
                    .scaledToFill()
                    .frame(width: 44, height: 44)
                    .clipShape(.rect(cornerRadius: 12, style: .continuous))
                    .transition(.opacity)
            } else {
                Text(String((model.host ?? "?").prefix(1)).uppercased())
                    .font(AuxFont.headline)
                    .foregroundStyle(palette.accentColor)
            }
        }
        .frame(width: 44, height: 44)
        .overlay {
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(palette.ink.opacity(0.08), lineWidth: 0.5)
        }
    }

    private func errorBanner(_ error: String) -> some View {
        Label(error, systemImage: "exclamationmark.triangle")
            .font(AuxFont.callout)
            .foregroundStyle(palette.ink)
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .glassEffect(.regular, in: .rect(cornerRadius: 16, style: .continuous))
            .accessibilityAddTraits(.updatesFrequently)
    }

    // MARK: Actions

    private var actionSection: some View {
        VStack(alignment: .leading, spacing: 12) {
            composer
            chips
            if model.isLink {
                openButton
                    .padding(.top, 2)
            }
        }
        .disabled(model.phase == .sending || model.phase == .loading)
        .opacity(model.phase == .sending ? 0.5 : 1)
        .animation(Motion.snappy, value: model.phase)
    }

    private var composer: some View {
        HStack(alignment: .bottom, spacing: 8) {
            TextField(model.isLink ? "Ask about this page…" : "Ask about this…", text: $model.question, axis: .vertical)
                .font(AuxFont.body)
                .foregroundStyle(palette.ink)
                .lineLimit(1...5)
                .focused($typing)
                .submitLabel(.send)
                .onSubmit { model.ask() }
                .padding(.vertical, 13)
                .padding(.leading, 18)
            Button { model.ask() } label: {
                Image(systemName: "arrow.up")
                    .font(.system(size: 16, weight: .bold))
                    .foregroundStyle(palette.onAccent)
                    .frame(width: 36, height: 36)
                    .background(palette.accentColor, in: .circle)
                    .contentTransition(.symbolEffect(.replace))
            }
            .buttonStyle(.pressable)
            .padding(6)
            .accessibilityLabel(model.question.isEmpty ? (model.suggestions.first?.label ?? "Ask") : "Ask")
        }
        .glassEffect(.regular, in: .rect(cornerRadius: 24, style: .continuous))
    }

    private var chips: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            GlassEffectContainer(spacing: 8) {
                HStack(spacing: 8) {
                    ForEach(model.suggestions, id: \.label) { suggestion in
                        Button {
                            Haptics.tap()
                            model.ask(suggestion.prompt)
                        } label: {
                            Text(suggestion.label)
                                .font(AuxFont.row)
                                .foregroundStyle(palette.ink)
                                .padding(.horizontal, 14)
                                .padding(.vertical, 9)
                        }
                        .buttonStyle(.plain)
                        .glassEffect(.regular.interactive(), in: .capsule)
                    }
                }
                .padding(.horizontal, 18)
            }
        }
        .padding(.horizontal, -18)
        .scrollClipDisabled()
    }

    private var openButton: some View {
        Button {
            Haptics.tap()
            model.open()
        } label: {
            HStack(spacing: 10) {
                Image(systemName: "square.on.square")
                    .font(.system(size: 15, weight: .medium))
                Text("Open as a Tab")
                    .font(AuxFont.row)
                Spacer(minLength: 0)
                Image(systemName: "arrow.up.right")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(palette.inkSecondary)
            }
            .foregroundStyle(palette.ink)
            .padding(.horizontal, 18)
            .padding(.vertical, 14)
            .frame(maxWidth: .infinity)
        }
        .buttonStyle(.plain)
        .glassEffect(.regular.interactive(), in: .capsule)
    }

    private var savedCard: some View {
        VStack(spacing: 14) {
            Image(systemName: "checkmark.circle.fill")
                .font(.system(size: 30, weight: .medium))
                .foregroundStyle(palette.accentColor)
                .accessibilityHidden(true)
            Text("Saved. Open Aux to \(model.isLink ? "continue with this link" : "continue your question").")
                .font(AuxFont.callout)
                .foregroundStyle(palette.inkSecondary)
                .multilineTextAlignment(.center)
            Button { model.cancel() } label: {
                Text("Done")
                    .font(AuxFont.row)
                    .foregroundStyle(palette.onAccent)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 13)
                    .background(palette.accentColor, in: .capsule)
            }
            .buttonStyle(.pressable)
        }
        .padding(18)
        .frame(maxWidth: .infinity)
        .glassEffect(.regular, in: .rect(cornerRadius: 22, style: .continuous))
        .transition(.opacity.combined(with: .scale(scale: 0.98)))
    }
}
