import AuxRemote
import Foundation

/// A phone-only list belongs to its Space or to the same account, Mac and Project as the open chat.
@MainActor
final class DictationVocabulary {
    enum Scope: Codable, Hashable, Identifiable {
        case space(String)
        case mac(account: String, host: String, project: String?)

        var id: Self { self }
    }

    nonisolated static let maxWords = 100
    nonisolated static let legacyMacMaxWords = 50
    nonisolated static let maxWordLength = 80

    private let defaults: UserDefaults
    private static let key = "voice.dictationVocabulary"

    init(defaults: UserDefaults = .standard) { self.defaults = defaults }

    /// Keep the first entered spelling of a term. Blank lines and repeated spellings add no recognition hints.
    nonisolated static func normalize(_ terms: [String]) -> [String] {
        var seen = Set<String>()
        return terms.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty && seen.insert($0.lowercased()).inserted }
    }

    nonisolated static func isTerm(_ text: String) -> Bool {
        !text.isEmpty && text.unicodeScalars.count <= maxWordLength && !text.contains(where: \.isNewline)
    }

    /// Max saved dictation terms: 100 on-device and on updated Macs (`dictation-vocabulary-100-v1`),
    /// 50 only when syncing to an older Mac whose daemon still caps project vocabulary at 50.
    nonisolated static func wordLimit(syncingToMac: Bool, supports100: Bool) -> Int {
        syncingToMac && !supports100 ? legacyMacMaxWords : maxWords
    }

    /// Number of terms past `limit` (0 when within budget).
    nonisolated static func overflowCount(in words: [String], limit: Int = maxWords) -> Int {
        max(0, words.count - limit)
    }

    /// Trims a merged list to `limit`, keeping earlier terms (shared Mac terms first).
    nonisolated static func trimmedToLimit(_ words: [String], limit: Int = maxWords) -> [String] {
        Array(normalize(words).filter(isTerm).prefix(limit))
    }

    func words(in scope: Scope) -> [String] { all()[scope] ?? [] }

    func save(_ words: [String], in scope: Scope) {
        var entries = all()
        entries[scope] = words.isEmpty ? nil : words
        defaults.set(try? JSONEncoder().encode(entries), forKey: Self.key)
    }

    func migrateMacSpaces(_ owners: [String: MacSpaceOwner]) {
        var entries = all()
        var changed = false
        for (scope, words) in entries {
            guard case .space(let raw) = scope, let owner = owners[raw] else { continue }
            let target = Scope.space(owner.id(for: raw))
            if entries[target] == nil { entries[target] = words }
            entries.removeValue(forKey: scope)
            changed = true
        }
        if changed, let encoded = try? JSONEncoder().encode(entries) {
            defaults.set(encoded, forKey: Self.key)
        }
    }

    private func all() -> [Scope: [String]] {
        defaults.data(forKey: Self.key).flatMap { try? JSONDecoder().decode([Scope: [String]].self, from: $0) } ?? [:]
    }
}

@MainActor
extension AppModel {
    var chatVocabularyScope: DictationVocabulary.Scope? {
        guard agent.target == .mac, agent.usesRemote else { return .space(activeSpace.id) }
        guard let account = remote.account, let host = remote.host?.id else { return nil }
        let project = agent.remoteSession == nil ? remote.newChat.projectID : agent.remoteSession?.projectID
        return .mac(account: account, host: host, project: project)
    }

    var chatVocabularyWords: [String] {
        // Apple Speech accepts all merged terms locally without silently dropping words 51+ while Mac+phone overlap is resolved.
        chatVocabularyScope.map(vocabularyWords(in:)) ?? []
    }

    func sharedVocabularyProject(in scope: DictationVocabulary.Scope) -> RemoteProject? {
        guard remote.features.contains(.dictationVocabulary),
              case .mac(let account, let host, let project) = scope,
              account == remote.account, host == remote.host?.id,
              let project else { return nil }
        return remote.projects.first { $0.id == project }
    }

    func vocabularyWords(in scope: DictationVocabulary.Scope) -> [String] {
        let shared = sharedVocabularyProject(in: scope)?.dictationVocabulary ?? []
        let local = dictationVocabulary.words(in: scope)
        return DictationVocabulary.normalize(shared + local).filter(DictationVocabulary.isTerm)
    }

    /// Max saved dictation terms for `scope`: 100 on-device and on updated Macs (`dictation-vocabulary-100-v1`),
    /// 50 only when syncing to an older Mac whose daemon still caps project vocabulary at 50.
    func vocabularyWordLimit(in scope: DictationVocabulary.Scope) -> Int {
        let syncingToMac: Bool
        if remote.features.contains(.dictationVocabulary),
           case .mac(let account, let host, let project?) = scope,
           account == remote.account, host == remote.host?.id, !project.isEmpty {
            syncingToMac = true
        } else {
            syncingToMac = false
        }
        return DictationVocabulary.wordLimit(
            syncingToMac: syncingToMac,
            supports100: remote.features.contains(.dictationVocabulary100)
        )
    }

    func saveVocabulary(_ words: [String], in scope: DictationVocabulary.Scope) async throws {
        if remote.features.contains(.dictationVocabulary),
           case .mac(let account, let host, let project?) = scope {
            try await remote.saveDictationVocabulary(words, project: project, account: account, host: host)
            dictationVocabulary.save([], in: scope)
        } else {
            dictationVocabulary.save(words, in: scope)
        }
    }
}
