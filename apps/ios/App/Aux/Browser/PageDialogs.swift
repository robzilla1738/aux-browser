import UIKit
import WebKit

/// Native dialogs for what a page asks for: alert, confirm, prompt and HTTP sign-in.
/// Presentations serialize through one FIFO queue and always resume their caller if UIKit
/// cannot present or dismisses the alert externally.
@MainActor
enum PageDialogs {
    private static var isPresenting = false
    private static var waiters: [CheckedContinuation<Void, Never>] = []

    /// `block`, when given, adds a button that stops this page's dialogs; the page then gets WebKit's default answer.
    static func alert(_ message: String, from frame: WKFrameInfo, in view: UIView, block: (() -> Void)? = nil) async {
        await presentAlert(title: title(for: frame), message: message, root: { view.window?.rootViewController }, fallback: ()) { alert, resolve in
            addBlock(block, to: alert) { resolve(()) }
            alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in resolve(()) })
        }
    }

    static func confirm(_ message: String, from frame: WKFrameInfo, in view: UIView, block: (() -> Void)? = nil) async -> Bool {
        await presentAlert(title: title(for: frame), message: message, root: { view.window?.rootViewController }, fallback: false) { alert, resolve in
            addBlock(block, to: alert) { resolve(false) }
            alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in resolve(false) })
            alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in resolve(true) })
        }
    }

    static func prompt(_ message: String, defaultText: String?, from frame: WKFrameInfo, in view: UIView, block: (() -> Void)? = nil) async -> String? {
        await presentAlert(title: title(for: frame), message: message, root: { view.window?.rootViewController }, fallback: nil) { alert, resolve in
            addBlock(block, to: alert) { resolve(nil) }
            alert.addTextField { $0.text = defaultText }
            alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in resolve(nil) })
            alert.addAction(UIAlertAction(title: "OK", style: .default) { [weak alert] _ in
                resolve(alert?.textFields?.first?.text ?? "")
            })
        }
    }

    /// Asks before a page's link opens another app, as Safari does. `block` stops the page asking again.
    static func openInApp(_ url: URL, in view: UIView, block: (() -> Void)? = nil) async -> Bool {
        let scheme = url.scheme.map { "“\($0):”" } ?? "this"
        return await presentAlert(
            title: "Open in Another App?",
            message: "This page wants to open a \(scheme) link in the app that handles it.",
            root: { view.window?.rootViewController },
            fallback: false
        ) { alert, resolve in
            addBlock(block, to: alert) { resolve(false) }
            alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in resolve(false) })
            alert.addAction(UIAlertAction(title: "Open", style: .default) { _ in resolve(true) })
        }
    }

    private static func addBlock(_ block: (() -> Void)?, to alert: UIAlertController, answer: @escaping () -> Void) {
        guard let block else { return }
        alert.addAction(UIAlertAction(title: "Stop This Page’s Dialogs", style: .destructive) { _ in
            block()
            answer()
        })
    }

    /// Asks for a username and password for HTTP Basic, Digest or NTLM sign-in.
    static func credential(for challenge: URLAuthenticationChallenge, in view: UIView, block: (() -> Void)? = nil) async -> URLCredential? {
        let space = challenge.protectionSpace
        var message = "\(space.host) requires a username and password."
        if space.receivesCredentialSecurely == false { message += " Your sign-in will be sent without encryption." }
        let proposedUser = challenge.proposedCredential?.user
        let entered: (user: String, password: String)? = await presentAlert(
            title: "Sign In",
            message: message,
            root: { view.window?.rootViewController },
            fallback: nil
        ) { alert, resolve in
            alert.addTextField {
                $0.placeholder = "Username"
                $0.textContentType = .username
                $0.autocapitalizationType = .none
                $0.autocorrectionType = .no
                $0.text = proposedUser
            }
            alert.addTextField {
                $0.placeholder = "Password"
                $0.textContentType = .password
                $0.isSecureTextEntry = true
            }
            addBlock(block, to: alert) { resolve(nil) }
            alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in resolve(nil) })
            alert.addAction(UIAlertAction(title: "Sign In", style: .default) { [weak alert] _ in
                let user = alert?.textFields?[0].text ?? ""
                let password = alert?.textFields?[1].text ?? ""
                resolve((user, password))
            })
        }
        return entered.map { URLCredential(user: $0.user, password: $0.password, persistence: .forSession) }
    }

    static func isPasswordChallenge(_ challenge: URLAuthenticationChallenge) -> Bool {
        [NSURLAuthenticationMethodHTTPBasic, NSURLAuthenticationMethodHTTPDigest, NSURLAuthenticationMethodNTLM]
            .contains(challenge.protectionSpace.authenticationMethod)
    }

    /// Serializes modal `UIAlertController` presentations through a single FIFO queue and guarantees
    /// `fallback` is returned if presentation cannot start or the alert is dismissed without an action.
    static func presentAlert<T: Sendable>(
        title: String,
        message: String,
        root: @escaping () -> UIViewController?,
        fallback: T,
        beforePresent: (() -> Void)? = nil,
        configure: (UIAlertController, @escaping (T) -> Void) -> Void
    ) async -> T {
        await acquireQueue()
        guard let presenter = await topPresenter(from: root()) else {
            releaseQueue()
            return fallback
        }
        return await withCheckedContinuation { continuation in
            var answered = false
            var released = false
            let finish: (T) -> Void = { value in
                guard !answered else { return }
                answered = true
                continuation.resume(returning: value)
            }
            let release: () -> Void = {
                guard !released else { return }
                released = true
                releaseQueue()
            }

            let alert = GuardedAlertController(title: title, message: message, preferredStyle: .alert)
            alert.onDismissed = {
                finish(fallback)
                release()
            }
            configure(alert) { [weak alert] value in
                finish(value)
                guard let alert else {
                    DispatchQueue.main.async { MainActor.assumeIsolated { release() } }
                    return
                }
                if alert.presentingViewController == nil, alert.onDismissed == nil {
                    DispatchQueue.main.async { MainActor.assumeIsolated { release() } }
                } else if let coordinator = alert.transitionCoordinator {
                    coordinator.animate(alongsideTransition: nil) { _ in
                        DispatchQueue.main.async { MainActor.assumeIsolated { release() } }
                    }
                }
            }
            beforePresent?()
            presenter.present(alert, animated: true)
            if alert.presentingViewController == nil {
                alert.onDismissed = nil
                finish(fallback)
                release()
            }
        }
    }

    private static func acquireQueue() async {
        if !isPresenting {
            isPresenting = true
            return
        }
        await withCheckedContinuation { waiters.append($0) }
    }

    private static func releaseQueue() {
        if let next = waiters.first {
            waiters.removeFirst()
            next.resume()
        } else {
            isPresenting = false
        }
    }

    private static func topPresenter(from root: UIViewController?) async -> UIViewController? {
        func walk(_ base: UIViewController?) -> UIViewController? {
            var top = base
            while let next = top?.presentedViewController { top = next }
            return top
        }
        guard var top = walk(root) else { return nil }
        if top.isBeingDismissed || top.isBeingPresented, let coordinator = top.transitionCoordinator {
            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                var resumed = false
                let resume = {
                    guard !resumed else { return }
                    resumed = true
                    continuation.resume()
                }
                coordinator.animate(alongsideTransition: nil) { _ in resume() }
                Task { @MainActor in
                    try? await Task.sleep(for: .milliseconds(600))
                    resume()
                }
            }
            guard let refreshed = walk(root) else { return nil }
            top = refreshed
        }
        guard !top.isBeingDismissed, !top.isBeingPresented,
              top.presentedViewController == nil,
              top.viewIfLoaded?.window != nil else { return nil }
        return top
    }

    private static func title(for frame: WKFrameInfo) -> String {
        let host = frame.securityOrigin.host
        return host.isEmpty ? "This page says" : "\(host) says"
    }
}

private final class GuardedAlertController: UIAlertController {
    var onDismissed: (() -> Void)?

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        guard isBeingDismissed || presentingViewController == nil, let callback = onDismissed else { return }
        onDismissed = nil
        // UIKit invokes UIAlertAction handlers in the dismissal completion block immediately after
        // viewDidDisappear; defer fallback + queue release to the next main turn so a positive tap wins
        // and presenter.presentedViewController is cleared before the next queued alert presents.
        DispatchQueue.main.async {
            MainActor.assumeIsolated { callback() }
        }
    }
}
