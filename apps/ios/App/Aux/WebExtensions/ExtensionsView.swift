import SwiftUI
import WebKit

/// An extension's own icon, or a puzzle piece until it has one.
struct ExtensionIcon: View {
    var image: UIImage?
    var size: CGFloat = 30
    var symbol = "puzzlepiece.extension.fill"
    @Environment(\.palette) private var palette

    var body: some View {
        Group {
            if let image {
                Image(uiImage: image)
                    .resizable()
                    .interpolation(.high)
                    .scaledToFit()
            } else {
                Image(systemName: symbol)
                    .font(.system(size: size * 0.5, weight: .semibold))
                    .foregroundStyle(palette.inkSecondary)
                    .frame(width: size, height: size)
                    .background(palette.ink.opacity(0.08), in: .rect(cornerRadius: size * 0.26, style: .continuous))
            }
        }
        .frame(width: size, height: size)
    }
}

/// Extensions as a sheet of its own, for `aux://extensions`.
struct ExtensionsSheet: View {
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ExtensionsList()
                .toolbar {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("Done") { dismiss() }.fontWeight(.semibold)
                    }
                }
        }
        .presentationCornerRadius(34)
        .tint(palette.ink)
    }
}

/// Installed extensions, popular picks, and a place to paste a Chrome Web Store link.
struct ExtensionsList: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var link = ""

    private var store: ExtensionStore { model.extensions }

    var body: some View {
        let store = store
        Form {
            Group {
                if !store.records.isEmpty {
                    Section {
                        ForEach(store.records) { record in
                            NavigationLink {
                                ExtensionDetail(id: record.id)
                            } label: {
                                HStack(spacing: 12) {
                                    ExtensionIcon(image: store.icon(for: record.id),
                                                  symbol: record.autoFillProvider == nil ? "puzzlepiece.extension.fill" : "key.fill")
                                        .opacity(record.shouldStart ? 1 : 0.45)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(record.name)
                                            .font(AuxFont.row)
                                            .foregroundStyle(palette.ink)
                                        Text(store.status(for: record))
                                            .font(AuxFont.meta)
                                            .foregroundStyle(palette.inkTertiary)
                                    }
                                }
                            }
                            .swipeActions {
                                Button("Remove", role: .destructive) { remove(record) }
                            }
                        }
                    } header: {
                        Text("In Aux")
                    }
                }

                let suggestions = ExtensionStore.suggestions.filter { !store.isInstalled($0.id) }
                if !suggestions.isEmpty {
                    Section {
                        ForEach(suggestions, id: \.id) { item in
                            HStack(spacing: 12) {
                                ExtensionIcon(image: nil, size: 30)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(item.name)
                                        .font(AuxFont.row)
                                        .foregroundStyle(palette.ink)
                                    Text(item.blurb)
                                        .font(AuxFont.meta)
                                        .foregroundStyle(palette.inkTertiary)
                                }
                                Spacer(minLength: 8)
                                getButton(item.id)
                            }
                        }
                    } header: {
                        Text("Popular")
                    }
                }

                Section {
                    NavigationLink {
                        PasswordsInfoView()
                    } label: {
                        Label("Password AutoFill", systemImage: "key.fill")
                            .font(AuxFont.callout)
                    }
                }

                Section {
                    HStack(spacing: 10) {
                        TextField("Chrome Web Store link", text: $link, prompt: palette.prompt("Chrome Web Store link"))
                            .font(AuxFont.callout)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .keyboardType(.URL)
                            .submitLabel(.go)
                            .onSubmit(addLink)
                            .alignmentGuide(.listRowSeparatorLeading) { $0[.leading] }
                        // Add appears once the field holds a store link, rather than sitting there greyed out.
                        if let id = ExtensionStore.storeID(in: link) {
                            if store.installing == id {
                                ProgressView()
                            } else {
                                Button("Add", action: addLink)
                                    .font(AuxFont.row)
                                    .transition(.opacity)
                            }
                        }
                    }
                    Button {
                        dismiss()
                        model.open(URL(string: "https://chromewebstore.google.com/category/extensions")!)
                    } label: {
                        Label("Browse the Chrome Web Store", systemImage: "safari")
                            .font(AuxFont.callout)
                    }
                } header: {
                    Text("Add an Extension")
                } footer: {
                    Text("Paste a Chrome Web Store link to add a compatible extension.")
                }
            }
            .themedRows()
        }
        .scrollContentBackground(.hidden)
        .background { SpaceBackdrop(palette: palette) }
        .navigationTitle("Extensions")
        .animation(Motion.snappy, value: store.records)
        .sheet(item: pendingBinding) { pending in
            ExtensionInstallSheet(pending: pending)
                .environment(model)
                .environment(\.palette, palette)
        }
    }

    private var pendingBinding: Binding<PendingExtension?> {
        Binding(
            get: { store.pending?.origin == .settings ? store.pending : nil },
            set: { if $0 == nil, store.pending?.origin == .settings { store.cancelInstall() } }
        )
    }

    @ViewBuilder
    private func getButton(_ id: String) -> some View {
        if store.installing == id {
            ProgressView()
                .frame(width: 64, height: 30)
        } else {
            Button {
                Task { await store.prepareInstall(id, from: .settings) }
            } label: {
                Text("Get")
                    .font(AuxFont.row)
                    .foregroundStyle(palette.accentColor)
                    .frame(width: 64, height: 30)
                    .background(palette.accentColor.opacity(0.14), in: .capsule)
            }
            .buttonStyle(.pressable)
            .disabled(store.installing != nil)
        }
    }

    private func addLink() {
        guard let id = ExtensionStore.storeID(in: link) else { return }
        Task {
            await store.prepareInstall(id, from: .settings)
            if store.pending != nil { link = "" }
        }
    }

    private func remove(_ record: ExtensionRecord) {
        if store.remove(record.id) { Haptics.close() } else { Haptics.error() }
    }
}

/// One extension: on or off, its settings page, what it can see, and remove.
private struct ExtensionDetail: View {
    let id: String
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        let store = model.extensions
        let record = store.records.first { $0.id == id }
        let context = store.context(for: id)
        Form {
            Group {
                Section {
                    VStack(spacing: 10) {
                        ExtensionIcon(image: store.icon(for: id, size: 64), size: 64,
                                      symbol: record?.autoFillProvider == nil ? "puzzlepiece.extension.fill" : "key.fill")
                        Text(record?.name ?? "Extension")
                            .font(AuxFont.title)
                            .foregroundStyle(palette.ink)
                        if let about = context?.webExtension.displayDescription, !about.isEmpty {
                            Text(about)
                                .font(AuxFont.callout)
                                .foregroundStyle(palette.inkSecondary)
                                .multilineTextAlignment(.center)
                        }
                    }
                    .frame(maxWidth: .infinity)
                    .listRowBackground(Color.clear)
                }

                if let provider = record?.autoFillProvider {
                    Section {
                        NavigationLink("Set up iOS AutoFill") { PasswordsInfoView(provider: provider) }
                            .font(AuxFont.callout)
                    } footer: {
                        Text("The \(provider.name) app with iOS AutoFill also fills passkeys and Face ID-unlocked passwords in Aux.")
                    }
                }
                if let record {
                    Section {
                        Toggle("Turned On", isOn: Binding(
                            get: { record.isEnabled },
                            set: { value in
                                Haptics.tick()
                                store.setEnabled(id, value)
                            }
                        ))
                        .font(AuxFont.callout)
                        if context?.optionsPageURL != nil {
                            Button("Extension Settings") { store.showOptions(id) }
                                .font(AuxFont.callout)
                        }
                        Button {
                            Task { await store.prepareInstall(id, from: .settings, allowUpdate: true) }
                        } label: {
                            HStack {
                                Text(store.installing == id ? "Checking for Update…" : "Update or Reinstall")
                                    .font(AuxFont.callout)
                                Spacer()
                                if store.installing == id {
                                    ProgressView()
                                }
                            }
                        }
                        .disabled(store.installing != nil)
                    }
                    let issues = store.issues(for: id)
                    if !issues.isEmpty {
                        Section("Extension status") {
                            ForEach(Array(issues.enumerated()), id: \.offset) { _, issue in
                                Text(issue)
                                    .font(AuxFont.callout)
                                    .foregroundStyle(palette.inkSecondary)
                            }
                            if record.isEnabled {
                                Button("Restart Extension") { store.restart(id) }
                                    .font(AuxFont.callout)
                            }
                        }
                    }
                }

                if let context {
                    let lines = ExtensionPermissions.describe(
                        permissions: context.webExtension.requestedPermissions,
                        patterns: context.webExtension.allRequestedMatchPatterns
                    )
                    if !lines.isEmpty {
                        Section("It Can") {
                            ForEach(lines, id: \.self) { line in
                                Label(line, systemImage: "checkmark.shield")
                                    .font(AuxFont.callout)
                            }
                        }
                    }
                }

                Section {
                    Button("Remove from Aux", role: .destructive) {
                        if store.remove(id) {
                            Haptics.close()
                            dismiss()
                        } else {
                            Haptics.error()
                        }
                    }
                    .font(AuxFont.callout)
                    .foregroundStyle(Brand.dangerText(isDark: palette.isDark))
                } footer: {
                    if let record { Text("Version \(record.version) · Added \(record.installedAt.formatted(date: .abbreviated, time: .omitted))") }
                }
            }
            .themedRows()
        }
        .scrollContentBackground(.hidden)
        .background { SpaceBackdrop(palette: palette) }
        .navigationTitle(record?.name ?? "Extension")
        .navigationBarTitleDisplayMode(.inline)
    }
}

/// What a downloaded extension asks for, before it's added.
struct ExtensionInstallSheet: View {
    let pending: PendingExtension
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var adding = false

    var body: some View {
        let ext = pending.webExtension
        let lines = ExtensionPermissions.describe(permissions: ext.requestedPermissions, patterns: ext.allRequestedMatchPatterns)
        VStack(spacing: 0) {
            ScrollView {
                VStack(spacing: 14) {
                    ExtensionIcon(image: ext.icon(for: CGSize(width: 72, height: 72)), size: 72)
                        .padding(.top, 34)
                    VStack(spacing: 4) {
                        Text(pending.isUpdate ? "Update \(ext.displayName ?? "this extension")?" : "Add \(ext.displayName ?? "this extension")?")
                            .font(AuxFont.title)
                            .foregroundStyle(palette.ink)
                            .multilineTextAlignment(.center)
                        if pending.isUpdate, let newVersion = ext.displayVersion ?? ext.version, !newVersion.isEmpty {
                            let label = if let oldVersion = pending.previousVersion, !oldVersion.isEmpty, oldVersion != newVersion {
                                "Version \(oldVersion) → \(newVersion)"
                            } else {
                                "Reinstall version \(newVersion) · Keeps saved settings"
                            }
                            Text(label)
                                .font(AuxFont.meta)
                                .foregroundStyle(palette.inkSecondary)
                        }
                        if let about = ext.displayDescription, !about.isEmpty {
                            Text(about)
                                .font(AuxFont.callout)
                                .foregroundStyle(palette.inkSecondary)
                                .multilineTextAlignment(.center)
                                .lineLimit(4)
                        }
                    }
                    if !lines.isEmpty {
                        VStack(alignment: .leading, spacing: 12) {
                            Text("It will be able to")
                                .font(AuxFont.row)
                                .foregroundStyle(palette.inkSecondary)
                            ForEach(lines, id: \.self) { line in
                                HStack(alignment: .firstTextBaseline, spacing: 10) {
                                    Image(systemName: "checkmark.shield")
                                        .foregroundStyle(palette.accentColor)
                                    Text(line)
                                        .font(AuxFont.callout)
                                        .foregroundStyle(palette.ink)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(18)
                        .background(palette.ink.opacity(0.06), in: .rect(cornerRadius: 20, style: .continuous))
                        .padding(.top, 6)
                    }
                }
                .padding(.horizontal, 24)
            }
            VStack(spacing: 10) {
                Button {
                    adding = true
                    Task {
                        await model.extensions.confirmInstall()
                        dismiss()
                    }
                } label: {
                    HStack(spacing: 8) {
                        if adding { ProgressView().tint(palette.isDark ? Brand.night : Brand.paper) }
                        Text(pending.isUpdate ? "Update Extension" : "Add to Aux")
                    }
                    .frame(maxWidth: .infinity)
                }
                .buttonStyle(PrimaryButtonStyle())
                .disabled(adding)
                Button("Cancel") {
                    model.extensions.cancelInstall()
                    dismiss()
                }
                .buttonStyle(SecondaryButtonStyle())
                .disabled(adding)
            }
            .padding(.horizontal, 24)
            .padding(.bottom, 16)
        }
        .frame(maxWidth: Layout.reading)
        .frame(maxWidth: .infinity)
        .background { SpaceBackdrop(palette: palette) }
        .presentationBackground(palette.card)
        .presentationDetents([.fraction(0.75), .large])
        .presentationCornerRadius(34)
        .tint(palette.ink)
        .onDisappear {
            if !adding, model.extensions.pending?.id == pending.id { model.extensions.cancelInstall() }
        }
    }
}

/// An extension's popup or settings page.
struct ExtensionPageSheet: View {
    let page: ExtensionPage
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ExtensionWebView(webView: page.webView)
                .ignoresSafeArea(edges: .bottom)
                .navigationTitle(page.title)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("Done") { dismiss() }.fontWeight(.semibold)
                    }
                }
        }
        .browserSheetSurface(palette)
        .presentationDetents(page.action == nil ? [.large] : [.medium, .large])
        .presentationCornerRadius(34)
        .tint(palette.ink)
        .onDisappear {
            if page.webView.uiDelegate === page.delegate { page.webView.uiDelegate = nil }
            if page.webView.navigationDelegate === page.delegate { page.webView.navigationDelegate = nil }
            page.action?.closePopup()
        }
    }
}

private struct ExtensionWebView: UIViewRepresentable {
    let webView: WKWebView

    func makeUIView(context: Context) -> WKWebView {
        webView.isOpaque = false
        webView.backgroundColor = .clear
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {}
}

/// Floats over a Chrome Web Store page so the extension on it can be added to Aux.
struct StoreInstallButton: View {
    let url: URL
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette

    var body: some View {
        let store = model.extensions
        let id = ExtensionStore.storeID(in: url.absoluteString)
        let installed = id.map(store.isInstalled) ?? false
        let label = installed ? "In Aux" : "Add to Aux"
        Button {
            guard let id, !installed else { return }
            Haptics.tap()
            Task { await store.prepareInstall(id, from: .browser) }
        } label: {
            HStack(spacing: 8) {
                if store.installing == id {
                    ProgressView().controlSize(.small)
                } else {
                    Image(systemName: installed ? "checkmark" : "puzzlepiece.extension.fill")
                        .font(.system(size: 14, weight: .semibold))
                }
                Text(store.installing == id ? "Downloading…" : label)
                    .font(AuxFont.row)
            }
            .foregroundStyle(installed ? palette.inkSecondary : palette.ink)
            .padding(.horizontal, 18)
            .frame(height: 42)
            .glassEffect(installed ? .regular : .regular.tint(palette.accentColor.opacity(0.35)).interactive(), in: .capsule)
        }
        .buttonStyle(.pressable)
        .disabled(installed || store.installing != nil)
        .animation(Motion.snappy, value: store.installing)
        .accessibilityLabel(label)
    }
}
