import AuxCore
import SwiftUI

/// Per-site switches, like the sheet Arc shows from its menu.
struct SiteSettingsSheet: View {
    let host: String
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var settings = SiteSettings()

    var body: some View {
        @Bindable var model = model
        NavigationStack {
            Form {
                Group {
                    Section("Settings for \(host)") {
                        Toggle(isOn: $settings.blockAds) { label("Block Ads", "nosign") }
                            .disabled(settings.bypassContentBlockers == true)
                        Toggle(isOn: $settings.blockCookieBanners) { label("Block Cookie Banners", "list.bullet.rectangle.fill") }
                            .disabled(settings.bypassContentBlockers == true)
                        Toggle(isOn: $settings.blockTrackers) { label("Block Trackers", "eye.slash.fill") }
                            .disabled(settings.bypassContentBlockers == true)
                        Toggle(isOn: $settings.desktopSite) { label("Request Desktop Site", "desktopcomputer") }
                        Toggle(isOn: darkPage) { label("Dark Page", "moon.fill") }
                        Toggle(isOn: openInApps) { label("Open Links in App", "arrow.up.forward.app.fill") }
                    }
                    Section {
                        Toggle(isOn: Binding(
                            get: { settings.bypassContentBlockers == true },
                            set: { settings.bypassContentBlockers = $0 }
                        )) {
                            label("Pause Content Blockers", "hand.raised.slash.fill")
                        }
                        Button {
                            guard let tab = model.presentedTab else { return }
                            model.session(for: tab).reloadFromOrigin()
                            dismiss()
                        } label: {
                            label("Reload from Website", "arrow.clockwise")
                        }
                    } header: {
                        Text("Troubleshooting")
                    } footer: {
                        Text("Pausing reloads the site without Aux’s blocking. Neither clears cookies or sign-ins.")
                    }
                    Section {
                        Toggle(isOn: $model.settings.pinchToSummarize) { label("Pinch to Summarize", "arrow.down.right.and.arrow.up.left") }
                        Toggle(isOn: $model.settings.collapseBottomBar) { label("Collapse Bottom Bar", "rectangle.bottomhalf.inset.filled") }
                    }
                    Section {
                        Button {
                            model.sheet = .settings
                        } label: {
                            HStack {
                                label("App Settings", "gearshape.fill")
                                Spacer()
                                Image(systemName: "chevron.forward")
                                    .font(.system(size: 13, weight: .semibold))
                                    .foregroundStyle(palette.inkTertiary)
                            }
                        }
                    }
                }
                .themedRows()
            }
            .scrollContentBackground(.hidden)
            .background { SpaceBackdrop(palette: palette) }
            .navigationTitle("Site Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") {
                        apply()
                        dismiss()
                    }
                    .fontWeight(.semibold)
                }
            }
        }
        .presentationBackground(palette.background)
        .environment(\.colorScheme, palette.colorScheme)
        .presentationDetents([.medium, .large])
        .presentationCornerRadius(34)
        .tint(palette.ink)
        .toggleStyle(AuxSwitchToggleStyle(tint: palette.controlTintColor))
        .onAppear { settings = model.siteSettings(for: host) }
        .onChange(of: settings) {
            guard settings != model.siteSettings(for: host) else { return }
            Haptics.tick()
            apply()
        }
    }

    /// On: a tapped link to this site opens its app, if one is installed. Off: the site stays in Aux.
    private var openInApps: Binding<Bool> {
        Binding { settings.openInApps ?? true } set: { settings.openInApps = $0 ? nil : false }
    }

    private var darkPage: Binding<Bool> {
        Binding { settings.darkPage ?? model.darkPagesByDefault } set: { settings.darkPage = $0 }
    }

    /// True only when settings affecting page load/blocking/desktop user-agent changed (not `darkPage`, `openInApps`, or `pageZoom`).
    static func requiresReload(from old: SiteSettings, to new: SiteSettings) -> Bool {
        var normalized = old
        normalized.darkPage = new.darkPage
        normalized.openInApps = new.openInApps
        normalized.pageZoom = new.pageZoom
        return normalized != new
    }

    private func apply() {
        let old = model.siteSettings(for: host)
        guard settings != old else { return }
        model.setSiteSettings(settings, for: host)
        if old.darkPage != settings.darkPage {
            model.refreshPageAppearance()
        }
        if Self.requiresReload(from: old, to: settings),
           let id = model.presentedTabID, let tab = model.tab(id) {
            model.session(for: tab).reload()
        }
    }

    private func label(_ title: String, _ symbol: String) -> some View {
        HStack(spacing: 12) {
            SettingsGlyph(symbol: symbol)
            Text(title).font(AuxFont.callout).foregroundStyle(palette.ink)
        }
    }
}
