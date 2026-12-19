import SwiftUI
import UIKit
import WebKit

/// Private tabs share one website data store that lives only in memory. When the last private tab closes, the
/// session ends: its cookies, storage, cache and sign-ins are wiped, and the next private tab starts a new one.
@MainActor
enum PrivateBrowsing {
    private static var current: WKWebsiteDataStore?

    static var store: WKWebsiteDataStore {
        if let current { return current }
        let store = WKWebsiteDataStore.nonPersistent()
        current = store
        return store
    }

    /// Wipes the session now, rather than whenever the last web view that used it lets go.
    static func end() {
        guard let store = current else { return }
        current = nil
        store.removeData(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(), modifiedSince: .distantPast) {}
    }
}

/// Covers each window scene while Aux resigns active or enters the background with private browsing on screen,
/// so Control Center, live App Switcher previews, and saved switcher snapshots never show a private page.
@MainActor
enum PrivacyCurtain {
    private static var observers: [NSObjectProtocol] = []
    private static var coversByScene: [ObjectIdentifier: [UIView]] = [:]

    static func install(covering isPrivate: @escaping @MainActor () -> Bool) {
        guard observers.isEmpty else { return }
        let center = NotificationCenter.default
        // No queue: UIKit posts these on the main thread, and the cover has to be up before the post returns.
        observers = [
            center.addObserver(forName: UIScene.willDeactivateNotification, object: nil, queue: nil) { note in
                let scene = note.object as? UIWindowScene
                MainActor.assumeIsolated {
                    guard let scene, isPrivate() else { return }
                    lower(over: scene)
                }
            },
            center.addObserver(forName: UIScene.didEnterBackgroundNotification, object: nil, queue: nil) { note in
                let scene = note.object as? UIWindowScene
                MainActor.assumeIsolated {
                    guard let scene, isPrivate() else { return }
                    lower(over: scene)
                }
            },
            center.addObserver(forName: UIScene.didActivateNotification, object: nil, queue: nil) { note in
                let scene = note.object as? UIWindowScene
                MainActor.assumeIsolated {
                    guard let scene else { return }
                    raise(in: scene)
                }
            },
            center.addObserver(forName: UIScene.didDisconnectNotification, object: nil, queue: nil) { note in
                let scene = note.object as? UIWindowScene
                MainActor.assumeIsolated {
                    guard let scene else { return }
                    raise(in: scene)
                }
            },
            center.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: nil) { _ in
                MainActor.assumeIsolated {
                    guard isPrivate() else { return }
                    for scene in connectedWindowScenes where !isCovered(scene) {
                        lower(over: scene)
                    }
                }
            },
            center.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: nil) { _ in
                MainActor.assumeIsolated {
                    for scene in connectedWindowScenes where scene.activationState == .foregroundActive {
                        raise(in: scene)
                    }
                }
            },
        ]
    }

    private static var connectedWindowScenes: [UIWindowScene] {
        UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    }

    static func isCovered(_ scene: UIWindowScene) -> Bool {
        !(coversByScene[ObjectIdentifier(scene)] ?? []).isEmpty
    }

    static func lower(over scene: UIWindowScene) {
        let key = ObjectIdentifier(scene)
        raise(in: scene)
        var sceneCovers: [UIView] = []
        for window in scene.windows where !window.isHidden {
            let cover = makeCover(frame: window.bounds)
            window.addSubview(cover)
            sceneCovers.append(cover)
        }
        if !sceneCovers.isEmpty { coversByScene[key] = sceneCovers }
    }

    static func raise(in scene: UIWindowScene) {
        let key = ObjectIdentifier(scene)
        guard let existing = coversByScene.removeValue(forKey: key) else { return }
        existing.forEach { $0.removeFromSuperview() }
    }

    private static func makeCover(frame: CGRect) -> UIView {
        let palette = AuxPalette.privateBrowsing
        let cover = UIView(frame: frame)
        cover.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        cover.backgroundColor = UIColor(palette.background)
        let mark = UIImageView(image: UIImage(systemName: "eye.slash", withConfiguration: UIImage.SymbolConfiguration(pointSize: 40, weight: .light)))
        mark.tintColor = UIColor(palette.inkTertiary)
        mark.translatesAutoresizingMaskIntoConstraints = false
        cover.addSubview(mark)
        NSLayoutConstraint.activate([
            mark.centerXAnchor.constraint(equalTo: cover.centerXAnchor),
            mark.centerYAnchor.constraint(equalTo: cover.centerYAnchor),
        ])
        cover.accessibilityElementsHidden = true
        return cover
    }
}
