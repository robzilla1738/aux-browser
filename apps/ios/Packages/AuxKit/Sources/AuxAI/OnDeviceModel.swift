import Foundation
#if canImport(FoundationModels)
import FoundationModels
#endif
#if canImport(UIKit)
import UIKit
#endif

enum OnDeviceModel {
    static var status: OnDeviceStatus {
        #if canImport(FoundationModels)
        switch SystemLanguageModel.default.availability {
        case .available:
            return .available
        case .unavailable(let reason):
            switch reason {
            case .appleIntelligenceNotEnabled: return .unavailable("Turn on Apple Intelligence in Settings")
            case .deviceNotEligible: return .unavailable("This \(deviceName) doesn't support Apple Intelligence")
            case .modelNotReady: return .unavailable("The model is still downloading")
            @unknown default: return .unavailable("Apple Intelligence isn't available right now")
            }
        }
        #else
        return .unavailable("On-device AI needs iOS 26 or later")
        #endif
    }

    private static var deviceName: String {
        #if os(macOS)
        "Mac"
        #elseif canImport(UIKit)
        if Thread.isMainThread {
            switch MainActor.assumeIsolated({ UIDevice.current.userInterfaceIdiom }) {
            case .pad: return "iPad"
            case .phone: return "iPhone"
            case .mac: return "Mac"
            default: break
            }
        }
        switch UITraitCollection.current.userInterfaceIdiom {
        case .pad: return "iPad"
        case .phone: return "iPhone"
        case .mac: return "Mac"
        default: break
        }
        return deviceName(fromModelIdentifier: hardwareModelIdentifier())
        #else
        "device"
        #endif
    }

    static func deviceName(fromModelIdentifier identifier: String) -> String {
        let lower = identifier.lowercased()
        if lower.hasPrefix("ipad") { return "iPad" }
        if lower.hasPrefix("iphone") { return "iPhone" }
        if lower.hasPrefix("mac") { return "Mac" }
        return "device"
    }

    private static func hardwareModelIdentifier() -> String {
        if let simulated = ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"], !simulated.isEmpty {
            return simulated
        }
        var info = utsname()
        uname(&info)
        return withUnsafePointer(to: &info.machine) { pointer in
            pointer.withMemoryRebound(to: CChar.self, capacity: Int(_SYS_NAMELEN)) {
                String(cString: $0)
            }
        }
    }

    /// Converts FoundationModels cumulative snapshots into safe deltas without corrupting text on in-place revisions.
    struct SnapshotDiffer {
        enum Action: Equatable {
            case none
            case append(String)
            case replace(String)
        }

        private let canReplace: Bool
        private var previous = ""

        init(canReplace: Bool) {
            self.canReplace = canReplace
        }

        mutating func step(_ current: String) -> Action {
            if current.hasPrefix(previous) {
                guard current.count > previous.count else { return .none }
                let delta = String(current.dropFirst(previous.count))
                previous = current
                return .append(delta)
            }
            if canReplace {
                previous = current
                return .replace(current)
            }
            // Append-only stream: ignore transient rollbacks so re-growth never duplicates already-emitted text.
            if previous.hasPrefix(current) { return .none }
            // In-place revision (e.g. "$10" -> "$20"): never emit from commonPrefix (which would produce "$1020").
            // Advance our baseline to `current`, emitting only any new suffix past the old length that starts cleanly.
            let oldCount = previous.count
            previous = current
            guard current.count > oldCount else { return .none }
            let suffix = current.dropFirst(oldCount)
            guard let first = suffix.first, first.isWhitespace || first.isPunctuation || first.isUnspacedScript else {
                return .none
            }
            return .append(String(suffix))
        }
    }

    static func stream(system: String, messages: [AIMessage], onReset: (() -> Void)? = nil, yield: (String) -> Void) async throws {
        #if canImport(FoundationModels)
        if case .unavailable(let why) = status { throw AIError.onDeviceUnavailable(why) }
        let (instructions, prompt) = OnDevicePrompt.fit(system: system, messages: messages)
        let session = LanguageModelSession(instructions: instructions.isEmpty ? nil : instructions)
        var differ = SnapshotDiffer(canReplace: onReset != nil)
        do {
            for try await snapshot in session.streamResponse(to: prompt) {
                switch differ.step(snapshot.content) {
                case .none:
                    break
                case .append(let delta):
                    yield(delta)
                case .replace(let full):
                    onReset?()
                    if !full.isEmpty { yield(full) }
                }
            }
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            throw friendly(error)
        }
        #else
        throw AIError.onDeviceUnavailable("On-device AI needs iOS 26 or later")
        #endif
    }

    #if canImport(FoundationModels)
    static func friendly(_ error: Error) -> Error {
        if let error = error as? LanguageModelSession.GenerationError {
            switch error {
            case .exceededContextWindowSize: return AIError.onDeviceUnavailable(Message.tooLong)
            case .assetsUnavailable: return AIError.onDeviceUnavailable("The model is still downloading")
            case .guardrailViolation, .refusal: return AIError.onDeviceUnavailable(Message.declined)
            case .unsupportedLanguageOrLocale: return AIError.onDeviceUnavailable(Message.language)
            case .rateLimited, .concurrentRequests: return AIError.onDeviceUnavailable(Message.busy)
            default: break
            }
        }
        // Newer OS versions report these through other error types; match by name so this keeps working across SDKs.
        let described = String(describing: error)
        if described.contains("contextSizeExceeded") || described.contains("exceededContextWindowSize") {
            return AIError.onDeviceUnavailable(Message.tooLong)
        }
        if described.contains("guardrailViolation") || described.contains("refusal") {
            return AIError.onDeviceUnavailable(Message.declined)
        }
        if described.contains("unsupportedLanguageOrLocale") { return AIError.onDeviceUnavailable(Message.language) }
        if described.contains("rateLimited") || described.contains("concurrentRequests") {
            return AIError.onDeviceUnavailable(Message.busy)
        }
        return error
    }
    #endif

    enum Message {
        static let tooLong = "This is too much for the on-device model. Start a new chat, or pick a cloud model in Settings › AI."
        static let declined = "Apple's on-device model won't answer this. Try rephrasing, or pick a cloud model."
        static let language = "The on-device model doesn't support this language yet."
        static let busy = "The on-device model is busy. Try again in a moment."
    }
}

/// Fits a system prompt and transcript into the on-device model's small (4,096-token) window.
enum OnDevicePrompt {
    /// Roughly 3,200 tokens, leaving room for the reply.
    static let wordBudget = 2400
    static let systemShare = 0.6
    static let minimumPromptWords = 600

    static func fit(system: String, messages: [AIMessage], budget: Int = wordBudget) -> (instructions: String, prompt: String) {
        let instructions = truncateMiddle(system.trimmingCharacters(in: .whitespacesAndNewlines), maxWords: Int(Double(budget) * systemShare))
        let remaining = max(budget - wordCount(instructions), minimumPromptWords)
        return (instructions, fold(messages, maxWords: remaining))
    }

    /// Folds a transcript into one prompt: the latest user message, preceded by as many recent turns as fit.
    static func fold(_ messages: [AIMessage], maxWords: Int) -> String {
        let turns = ProviderAPI.normalized(messages, leadingUser: false)
        guard let last = turns.last else { return "Hello" }
        let history: ArraySlice<AIMessage>
        let latest: String
        if last.role == .user {
            history = turns.dropLast()
            latest = truncateHead(last.text, maxWords: maxWords)
        } else {
            history = turns[...]
            latest = "Continue."
        }
        guard !history.isEmpty else { return latest }

        var remaining = maxWords - wordCount(latest)
        var lines: [String] = []
        for turn in history.reversed() {
            guard remaining > 20 else { break }
            let label = turn.role == .user ? "User" : "Assistant"
            let text = truncateHead(turn.text, maxWords: remaining)
            lines.append("\(label): \(text)")
            remaining -= wordCount(text) + 1
        }
        guard !lines.isEmpty else { return latest }
        return """
        Earlier in this conversation:
        \(lines.reversed().joined(separator: "\n"))

        Reply to the user's latest message:
        \(latest)
        """
    }

    /// Splits text into token-sized budget units: normal spaced words count as one unit, non-space-delimited scripts
    /// (CJK, Kana, Hangul, Thai, Lao, Khmer, Myanmar) count per character, and long unbroken runs (minified code, URLs)
    /// split into 6-character chunks so they can never slip past Apple Intelligence's 4K context window.
    static func units(in text: String) -> [Range<String.Index>] {
        var result: [Range<String.Index>] = []
        var index = text.startIndex
        while index < text.endIndex {
            let character = text[index]
            if character.isWhitespace {
                index = text.index(after: index)
                continue
            }
            if character.isUnspacedScript {
                let next = text.index(after: index)
                result.append(index..<next)
                index = next
                continue
            }
            let start = index
            var count = 0
            while index < text.endIndex, !text[index].isWhitespace, !text[index].isUnspacedScript {
                index = text.index(after: index)
                count += 1
            }
            if count <= 12 && text[start..<index].utf8.count <= 24 {
                result.append(start..<index)
            } else {
                var cursor = start
                while cursor < index {
                    let end = text.index(cursor, offsetBy: 6, limitedBy: index) ?? index
                    result.append(cursor..<end)
                    cursor = end
                }
            }
        }
        return result
    }

    static func wordCount(_ text: String) -> Int {
        units(in: text).count
    }

    static func truncateHead(_ text: String, maxWords: Int) -> String {
        let parts = units(in: text)
        guard parts.count > maxWords, maxWords > 0 else { return text }
        return String(text[..<parts[maxWords - 1].upperBound]) + " …"
    }

    /// Keeps the start and the last few units, so closing tags and trailing instructions survive.
    static func truncateMiddle(_ text: String, maxWords: Int) -> String {
        let parts = units(in: text)
        guard parts.count > maxWords, maxWords > 40 else { return parts.count > maxWords ? truncateHead(text, maxWords: maxWords) : text }
        let tail = 30
        let head = maxWords - tail - 1
        return String(text[..<parts[head - 1].upperBound]) + "\n[…]\n" + String(text[parts[parts.count - tail].lowerBound...])
    }
}

extension Character {
    /// Scripts written without word-separating spaces (CJK, Japanese Kana, Korean Hangul, Thai, Lao, Myanmar, Khmer).
    var isUnspacedScript: Bool {
        unicodeScalars.contains { scalar in
            switch scalar.value {
            case 0x0E00...0x0EFF,
                 0x1000...0x109F,
                 0x1100...0x11FF,
                 0x1780...0x17FF,
                 0x3040...0x30FF,
                 0x3130...0x318F,
                 0x31F0...0x31FF,
                 0x3400...0x4DBF,
                 0x4E00...0x9FFF,
                 0xAC00...0xD7AF,
                 0xF900...0xFAFF,
                 0x20000...0x2FA1F:
                true
            default:
                false
            }
        }
    }
}
