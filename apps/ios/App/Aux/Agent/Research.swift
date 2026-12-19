import AuxAI
import AuxCore
import Foundation

/// The thinking around Browse for me's searches: other ways to search a question, which results
/// to read, what's still missing, and checking the answer's citations against the sources.
@MainActor
enum Research {
    /// Other searches that together cover the question. Empty when the model can't help.
    static func queries(for question: String, count: Int, model: AIModelChoice, ai: AIService) async -> [String] {
        let today = Date.now.formatted(.dateTime.year().month(.wide).day())
        let prompt = """
        Question: \(question)
        Today is \(today).

        Write \(count) web searches that, together with searching the question as asked, find the best sources to answer it. Cover different angles: an official or primary source, recent reviews or news, a comparison, or the specific number or fact it needs. Use search-engine words, not the question verbatim.

        Reply with JSON only: {"queries": ["…"]}
        """
        return Array(await ask(prompt, model: model, ai: ai).prefix(count))
    }

    /// Up to `count` searches (2 to 6, scaled with the model's context) that would fill gaps or settle disagreements, or none when the sources are enough.
    static func followUps(for question: String, sources: [(id: Int, title: String, text: String)], count: Int = 2, model: AIModelChoice, ai: AIService) async -> [String] {
        let cap = min(6, max(2, count))
        let covered = sources.map { "[\($0.id)] \($0.title): \($0.text)" }.joined(separator: "\n\n")
        let prompt = """
        Question: \(question)

        What the sources read so far cover:
        \(covered)

        Is an important part of the question unanswered, or do the sources disagree on something that matters? If so, write up to \(cap) web searches that would settle it. If the sources are enough, write none.

        Reply with JSON only: {"queries": []}
        """
        return Array(await ask(prompt, model: model, ai: ai).prefix(cap))
    }

    private static func ask(_ prompt: String, model: AIModelChoice, ai: AIService) async -> [String] {
        guard model.provider != .onDevice || AIService.onDeviceStatus == .available else { return [] }
        let fastModel = AIModelChoice(provider: model.provider, modelID: model.modelID, thinking: .off)
        var reply = ""
        do {
            for try await delta in ai.stream(system: "You plan web research. Reply with JSON only.", messages: [AIMessage(role: .user, text: prompt)], model: fastModel) {
                try Task.checkCancellation()
                reply += delta
            }
            try Task.checkCancellation()
        } catch {
            return []
        }
        guard let start = reply.firstIndex(of: "{"), let end = reply.lastIndex(of: "}"), start < end,
              let object = JSONValue.parse(String(reply[start...end])), case .array(let list)? = object["queries"]
        else { return [] }
        return list.compactMap { $0.string?.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
    }

    /// Results from several searches, best first: pages that rank high in more of them come first.
    static func ranked(_ lists: [[SearchResult]], limit: Int) -> [SearchResult] {
        var scores: [URL: Double] = [:]
        var first: [URL: SearchResult] = [:]
        var order: [URL] = []
        var keys: [String: URL] = [:]
        for list in lists {
            for (rank, result) in list.enumerated() {
                let key = HeadlessReader.key(result.url)
                let url = keys[key] ?? result.url
                if keys[key] == nil {
                    keys[key] = url
                    first[url] = result
                    order.append(url)
                }
                scores[url, default: 0] += 1 / Double(rank + 8)
            }
        }
        let sorted = order.enumerated().sorted { a, b in
            let sa = scores[a.element] ?? 0, sb = scores[b.element] ?? 0
            return sa != sb ? sa > sb : a.offset < b.offset
        }
        return sorted.prefix(limit).compactMap { first[$0.element] }
    }

    /// The answer without its hidden quotes, and its citations. A citation whose quote is found in its source links
    /// straight to that passage; one whose quote can't be matched (punctuation, a paraphrase, a page that changed)
    /// keeps its number and source chip and links to the page.
    static func verified(_ raw: String, sources: [AuxPrompts.Source]) -> (answer: String, citations: [Citation]) {
        let parsed = QuoteCheck.parseQuotes(raw)
        var spans: [Int: String] = [:]
        for source in sources {
            guard let quotes = parsed.quotes[source.index], !quotes.isEmpty,
                  let span = quotes.lazy.compactMap({ QuoteCheck.locate($0, in: source.text) }).first else { continue }
            spans[source.index] = span
        }
        let citations = AuxPrompts.citations(in: parsed.body, sources: sources).map { citation in
            guard let span = spans[citation.id], var components = URLComponents(url: citation.url, resolvingAgainstBaseURL: false) else { return citation }
            components.fragment = nil
            guard let base = components.url?.absoluteString, let url = URL(string: base + QuoteCheck.textFragment(for: span)) else { return citation }
            return Citation(id: citation.id, title: citation.title, url: url)
        }
        return (parsed.body, citations)
    }

    /// `task`'s value, or nil when it takes longer than `limit` (cancelling the timed-out task).
    static func value<T: Sendable>(of task: Task<T, Never>, within limit: Duration) async -> T? {
        let (values, sink) = AsyncStream<T?>.makeStream()
        let waiter = Task { sink.yield(await task.value) }
        let timer = Task {
            try? await Task.sleep(for: limit)
            sink.yield(nil)
        }
        defer {
            waiter.cancel()
            timer.cancel()
            sink.finish()
        }
        for await value in values {
            if value == nil { task.cancel() }
            return value
        }
        task.cancel()
        return nil
    }
}
