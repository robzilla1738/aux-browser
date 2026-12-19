import AuxAI
import AuxCore
import Foundation
import WebKit

/// Drives one tab's page for the agent: reads it as numbered controls and text, and taps,
/// types, chooses and scrolls the way a person would, showing each move on the page. Every
/// action waits for the page to settle so the next state reflects what happened.
@MainActor
final class PageDriver {
    struct Failure: LocalizedError {
        var message: String
        var errorDescription: String? { message }
    }

    static let world = WKContentWorld.world(name: "aux-agent")
    /// Colors for the on-page highlight, set from the agent's look when a run starts.
    static var tint: [RGBColor] = []
    static let busy = Failure(message: "The page didn't answer in time; it may be busy or frozen. Look at the newest state before trying again.")

    let session: TabSession
    /// How much of a page one state shows: 9,000 characters, or a quarter of the run's page budget when that's more.
    /// Each run's driver carries its own, so two runs never share one.
    let stateCharacters: Int

    init(session: TabSession, stateCharacters: Int = 9_000) {
        self.session = session
        self.stateCharacters = max(9_000, stateCharacters)
    }

    /// Runs a driver operation in the frame that owns `args["ref"]`, an explicit `frameIndex`, or the main frame.
    @discardableResult
    func run(_ op: String, _ args: [String: Any] = [:], frameIndex: Int? = nil, timeout: Duration = .seconds(8)) async throws -> JSONValue {
        let webView = session.makeWebView()
        let frames = AgentFrames.shared
        let main = frames.main(in: webView)
        let target = (args["ref"] as? Int).map(Self.document) ?? frameIndex ?? main
        let frame = target == main ? nil : frames.frame(index: target, in: webView)
        guard target == main || frame != nil else {
            throw Failure(message: "The target document changed. Use the newest page state.")
        }
        return try await call(op, args, in: frame, webView: webView, timeout: timeout,
                              requiresOwner: frameIndex != nil || args["ref"] != nil)
    }

    /// The document component of the Cantor pair issued by refFor, rounded with integer checks.
    static func document(for ref: Int) -> Int {
        guard ref > 0, ref <= 9_007_199_254_740_991 else { return -1 }
        var diagonal = Int(((8 * Double(ref) + 1).squareRoot() - 1) / 2)
        if diagonal * (diagonal + 1) / 2 > ref { diagonal -= 1 }
        return ref - diagonal * (diagonal + 1) / 2
    }

    func frameHost(forRef ref: Int) -> String? {
        frameHost(forIndex: Self.document(for: ref))
    }

    func frameHost(forIndex frameIndex: Int?) -> String? {
        guard let frameIndex, frameIndex > 0, let webView = session.webView else { return nil }
        return AgentFrames.shared.frame(index: frameIndex, in: webView)?.host
    }

    /// Searches the main frame first, then any live non-ad cross-origin frames.
    func findText(_ text: String) async throws -> (result: JSONValue, frameIndex: Int?) {
        let webView = session.makeWebView()
        let main = try await call("find", ["text": text], in: nil, webView: webView, timeout: .seconds(8))
        if main["found"]?.bool == true { return (main, nil) }
        for frame in AgentFrames.shared.frames(in: webView) where !AgentFrames.isAd(frame.host) {
            guard let reply = try? await call("find", ["text": text], in: frame, webView: webView, timeout: .seconds(4)) else { continue }
            if reply["found"]?.bool == true { return (reply, frame.index) }
        }
        return (main, nil)
    }

    /// Highlights the sign-in field in the main frame, or in an embedded cross-origin sign-in frame.
    @discardableResult
    func highlightSignInField() async -> Bool {
        let webView = session.makeWebView()
        if let main = try? await call("signInField", [:], in: nil, webView: webView, timeout: .seconds(5)),
           main["found"]?.bool == true {
            return true
        }
        for frame in AgentFrames.shared.frames(in: webView) where !AgentFrames.isAd(frame.host) {
            if let reply = try? await call("signInField", [:], in: frame, webView: webView, timeout: .seconds(4)),
               reply["found"]?.bool == true {
                return true
            }
        }
        return false
    }

    /// Scrolls an element into view, or scrolls the active frame when it can scroll, falling back to the main frame.
    @discardableResult
    func scroll(_ args: [String: Any], activeFrame: Int?) async throws -> JSONValue {
        if args["ref"] != nil { return try await act("scroll", args) }
        if let activeFrame, activeFrame > 0, let webView = session.webView,
           let frame = AgentFrames.shared.frame(index: activeFrame, in: webView),
           let result = try? await call("scroll", args, in: frame, webView: webView, timeout: .seconds(8)),
           result["scrolled"]?.bool == true {
            return result
        }
        return try await act("scroll", args)
    }

    private func call(_ op: String, _ args: [String: Any], in frame: AgentFrames.Frame?, webView: WKWebView,
                      timeout: Duration, requiresOwner: Bool = false) async throws -> JSONValue {
        try Task.checkCancellation()
        let body = PageDriverScript.source + "\nreturn await window.__auxDriver.run(op, args, tint);"
        let arguments: [String: Any] = ["op": op, "args": args, "tint": Self.tint.map(\.hex), "owner": frame?.index ?? AgentFrames.shared.main(in: webView),
                                        "frameID": frame?.id ?? "", "requiresOwner": requiresOwner]
        let text = try await webView.evaluate(body, arguments: arguments, in: frame?.info, contentWorld: Self.world, timeout: timeout) { $0 as? String }
        guard let text, let json = JSONValue.parse(text) else {
            throw Failure(message: "The page didn't respond.")
        }
        if json["staleFrame"]?.bool == true, let frame {
            AgentFrames.shared.forget(frame.id, in: webView)
        }
        if json["ok"]?.bool == false {
            throw Failure(message: json["error"]?.string ?? "That didn't work.")
        }
        return json
    }

    /// Runs an action and waits for whatever it set off. A page that unloads under the script
    /// is a success: the action did something. The result's `navigated` says whether a new page loaded.
    @discardableResult
    func act(_ op: String, _ args: [String: Any], expectNavigation: Bool = false, frameIndex: Int? = nil) async throws -> JSONValue {
        let before = session.navigationsStarted
        var result: JSONValue
        do {
            result = try await run(op, args, frameIndex: frameIndex)
        } catch is CancellationError {
            throw CancellationError()
        } catch let failure as Failure {
            throw failure
        } catch {
            // A WebKit error alone says nothing about delivery. Only a committed replacement
            // document proves the unload. Never send the action a second time.
            try Task.checkCancellation()
            guard let webError = error as? WKError, webError.code == .javaScriptInvalidFrameTarget ||
                    webError.code == .javaScriptExceptionOccurred else {
                throw Failure(message: "The action's result is unknown. Read the page before repeating it. \(error.localizedDescription)")
            }
            let navigated = try await settle(since: before, window: .milliseconds(1_500), afterAction: true)
            guard navigated, session.navigationsCommitted > before else {
                throw Failure(message: "The action's result is unknown. Read the page before repeating it.")
            }
            return .object(["ok": .bool(true), "navigated": .bool(true)])
        }
        let expectsLoad = expectNavigation || result["navigates"]?.bool == true
        let canNavigate = result["stays"]?.bool != true
        // A WebKit form submission may not enter the navigation delegate until its process is scheduled.
        // End the wait as soon as the load starts, with the same start budget as explicit navigation.
        let navigated = try await settle(since: before, window: expectsLoad ? .milliseconds(1_500) : .zero,
                                         afterAction: canNavigate)
        if case .object(var fields) = result {
            fields["navigated"] = .bool(navigated)
            result = .object(fields)
        }
        return result
    }

    /// Waits for a navigation the action started (if any) to show its page, then for the page's
    /// requests and DOM changes to stop. Doesn't wait for images or ads: the visible page and the
    /// result of the action are what matter. Returns whether a new page loaded.
    @discardableResult
    func settle(since before: Int, expectNavigation: Bool = false) async -> Bool {
        (try? await settle(since: before, window: expectNavigation ? .milliseconds(1_500) : .milliseconds(60), afterAction: false)) ?? false
    }

    /// `window` is how long to watch for a navigation to start before treating the page as unchanged.
    /// A navigation that starts later, while the page is still busy, is caught by the loop.
    private func settle(since before: Int, window: Duration, afterAction: Bool) async throws -> Bool {
        try Task.checkCancellation()
        let clock = ContinuousClock()
        let start = clock.now
        let deadline = start + .seconds(25)
        while session.navigationsStarted == before, clock.now - start < window {
            try await Task.sleep(for: .milliseconds(15))
        }
        var navigated = session.navigationsStarted != before
        var seen = before
        while clock.now < deadline {
            if session.navigationsStarted != seen {
                navigated = true
                seen = session.navigationsStarted
                let began = clock.now
                while session.navigationsCommitted < session.navigationsStarted, clock.now < deadline {
                    if !session.isLoading, clock.now - began > .milliseconds(300) { break }
                    // A load that failed shows an error page instead of committing.
                    if session.loadError != nil { return navigated }
                    try await Task.sleep(for: .milliseconds(20))
                }
            }
            let webView = session.makeWebView()
            let quiet = await PageActivity.idle(in: webView, quiet: navigated ? 200 : 120, timeout: navigated ? 2_500 : 1_500,
                                               afterAction: afterAction && !navigated)
            try Task.checkCancellation()
            if session.navigationsStarted != seen { continue }
            if quiet == nil { try await settleWithoutTracker(navigated: navigated) }
            break
        }
        return navigated
    }

    /// For pages loaded before the activity tracker was installed: wait for the DOM to go quiet.
    private func settleWithoutTracker(navigated: Bool) async throws {
        // A freshly committed page can refuse scripts for a moment.
        for attempt in 0..<4 {
            do {
                try await run("settle", ["quiet": navigated ? 250 : 120, "timeout": navigated ? 2_500 : 900], timeout: .seconds(4))
                return
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                try await Task.sleep(for: .milliseconds(100 * (attempt + 1)))
            }
        }
    }

    struct Snapshot {
        var text: String
        /// Only what changed since the previous snapshot of this page.
        var isDelta: Bool
        var elements: Int
        /// True only when neither the main frame nor any embedded frame showed a visible change.
        var unchanged: Bool = false
    }

    struct LineEdit {
        let start: Int
        let removed: Int
        let inserted: [String]

        init(from previous: String, to current: String) {
            let old = previous.components(separatedBy: "\n")
            let new = current.components(separatedBy: "\n")
            var begin = 0, end = 0
            let common = min(old.count, new.count)
            while begin < common, old[begin].utf8.elementsEqual(new[begin].utf8) { begin += 1 }
            while end < common - begin, old[old.count - end - 1].utf8.elementsEqual(new[new.count - end - 1].utf8) { end += 1 }
            start = begin
            removed = old.count - begin - end
            inserted = Array(new[begin..<(new.count - end)])
        }

        var text: String {
            "At line \(start + 1) replace \(removed) lines with \(inserted.count):" + (inserted.isEmpty ? "" : "\n" + inserted.joined(separator: "\n"))
        }
    }

    private var previous: (documents: [Int], url: URL?, text: String)?
    func invalidateSnapshot() { previous = nil }

    func snapshot() async throws -> String {
        defer { invalidateSnapshot() }
        return try await state(delta: false).text
    }

    /// Compare exactly the ordered projection the model saw, including headers, fields and nested frames.
    func state(delta: Bool) async throws -> Snapshot {
        var lastError: Error?
        let base = previous
        previous = nil
        for attempt in 0..<3 {
            do {
                try Task.checkCancellation()
                let webView = session.makeWebView()
                let frames = AgentFrames.shared
                func documents() -> [Int] {
                    [frames.main(in: webView)] + frames.frames(in: webView).filter { !AgentFrames.isAd($0.host) }.map(\.index)
                }
                let ids = documents()
                let url = webView.url
                let result = try await run("snapshot", ["maxChars": stateCharacters], timeout: .seconds(10))
                var page = Snapshot(text: result["text"]?.string ?? "", isDelta: false, elements: result["elements"]?.int ?? 0)
                let hosts: [String] = if case .array(let list)? = result["frames"] { list.compactMap(\.string) } else { [] }
                let complete = await addFrames(showing: hosts, to: &page)
                try Task.checkCancellation()
                guard complete, ids == documents(), webView === session.webView, webView.url == url else { return page }
                previous = (ids, url, page.text)
                guard delta, let base, base.documents == ids, base.url == url else { return page }
                if page.text.utf8.elementsEqual(base.text.utf8) {
                    return Snapshot(text: "No visible change since the last state.", isDelta: true, elements: page.elements, unchanged: true)
                }
                let edit = LineEdit(from: base.text, to: page.text).text
                if edit.utf8.count < page.text.utf8.count {
                    page.text = edit
                    page.isDelta = true
                }
                return page
            } catch {
                lastError = error
                try await Task.sleep(for: .milliseconds(200 * (attempt + 1)))
            }
        }
        throw lastError ?? Failure(message: "Couldn't read the page.")
    }

    /// Payment fields, address forms and booking widgets often live in frames from another site,
    /// which the main frame's script can't see into. Includes redirected, dynamic-src, and nested
    /// cross-origin frames (not just static `src` host matches), ordering declared hosts first.
    private func addFrames(showing hosts: [String], to page: inout Snapshot) async -> Bool {
        guard let webView = session.webView else { return false }
        var complete = true
        let registered = AgentFrames.shared.frames(in: webView).filter { !AgentFrames.isAd($0.host) }
        guard !registered.isEmpty else { return true }

        var preferredHosts = hosts
        var seen = Set<String>()
        var queue = Self.orderedFrames(registered, preferredHosts: preferredHosts)
        // Frames get at least what they always had (four at 2,500 each), and as much again as the page when that's more.
        var room = max(10_000, stateCharacters)
        var cursor = 0
        while cursor < queue.count, room > 200 {
            let frame = queue[cursor]
            cursor += 1
            guard !seen.contains(frame.id) else { continue }
            do {
                let result = try await call("snapshot", ["maxChars": min(room, max(2_500, stateCharacters / 4)), "frame": true], in: frame, webView: webView, timeout: .seconds(4))
                let id = result["fid"]?.string
                // The frame has loaded a new document since it registered; its new registration covers it.
                guard id == frame.id, seen.insert(frame.id).inserted else {
                    AgentFrames.shared.forget(frame.id, in: webView)
                    continue
                }
                if case .array(let nested)? = result["frames"] {
                    let nestedHosts = nested.compactMap(\.string)
                    if !nestedHosts.isEmpty {
                        preferredHosts.append(contentsOf: nestedHosts)
                        let fresh = AgentFrames.shared.frames(in: webView).filter { !AgentFrames.isAd($0.host) && !seen.contains($0.id) }
                        for candidate in Self.orderedFrames(fresh, preferredHosts: nestedHosts) where !queue.contains(where: { $0.id == candidate.id }) {
                            queue.append(candidate)
                        }
                    }
                }
                let text = result["text"]?.string ?? ""
                guard (result["elements"]?.int ?? 0) > 0 || !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { continue }
                page.text += "\n\n--- Inside the embedded frame from \(frame.host) ---\n" + text
                page.unchanged = false
                room -= text.count
                page.elements += result["elements"]?.int ?? 0
            } catch {
                complete = false
                if (error as? WKError)?.code == .javaScriptInvalidFrameTarget {
                    AgentFrames.shared.forget(frame.id, in: webView)
                } else {
                    page.text += "\nEmbedded frame from \(frame.host) couldn’t be read."
                }
            }
        }
        return complete && cursor == queue.count
    }

    private static func orderedFrames(_ frames: [AgentFrames.Frame], preferredHosts: [String]) -> [AgentFrames.Frame] {
        guard !preferredHosts.isEmpty else { return frames }
        var remaining = frames
        var ordered: [AgentFrames.Frame] = []
        for host in preferredHosts {
            if let index = remaining.firstIndex(where: { AgentFrames.host($0.host, matches: host) }) {
                ordered.append(remaining.remove(at: index))
            }
        }
        return ordered + remaining
    }

    static func snapshotWidth(for viewportWidth: CGFloat) -> Double {
        min(max(Double(viewportWidth), 390), 1024)
    }

    /// What the tab shows, scaled to the viewport so iPad screens stay crisp for vision models.
    func screenshot() async -> Data? {
        guard let webView = session.webView, webView.bounds.width > 0 else { return nil }
        let configuration = WKSnapshotConfiguration()
        configuration.snapshotWidth = NSNumber(value: Self.snapshotWidth(for: webView.bounds.width))
        guard let image = try? await webView.takeSnapshot(configuration: configuration) else { return nil }
        return image.jpegData(compressionQuality: 0.72)
    }
}

extension WKWebView {
    /// `callAsyncJavaScript` that gives up after `timeout`, so a frozen page or a promise that
    /// never settles can't stall the agent. `transform` turns the result into something sendable.
    func evaluate<T: Sendable>(
        _ body: String,
        arguments: [String: Any] = [:],
        in frame: WKFrameInfo? = nil,
        contentWorld: WKContentWorld,
        timeout: Duration,
        as transform: @escaping @MainActor (Any) -> T?
    ) async throws -> T? {
        try Task.checkCancellation()
        let (replies, continuation) = AsyncThrowingStream<T?, any Error>.makeStream(bufferingPolicy: .bufferingOldest(1))
        let timer = Task { @MainActor in
            try await Task.sleep(for: timeout)
            continuation.finish(throwing: PageDriver.busy)
        }
        defer {
            timer.cancel()
            continuation.finish()
        }
        callAsyncJavaScript(body, arguments: arguments, in: frame, in: contentWorld) { result in
            switch result {
            case .success(let value):
                continuation.yield(transform(value))
                continuation.finish()
            case .failure(let error):
                continuation.finish(throwing: error)
            }
        }
        for try await reply in replies { return reply }
        throw CancellationError()
    }
}
