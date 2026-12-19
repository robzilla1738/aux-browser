import AuxAI
import AuxCore
import Testing
import UIKit
import UniformTypeIdentifiers
import WebKit
@testable import Aux

@MainActor
@Suite(.serialized)
struct ShareTests {
    @Test func readsLinkFromAttributedContentWithoutAttachments() async {
        let item = NSExtensionItem()
        item.attributedContentText = NSAttributedString(string: "Check this post:\nhttps://x.com/example/status/123?s=46")
        let content = await SharedContentLoader.load([item])
        #expect(content.url?.absoluteString == "https://x.com/example/status/123?s=46")
        #expect(content.text?.contains("Check this post") == true)
        #expect(content.pageText == nil)
    }

    @Test func urlAttachmentTakesPriorityOverCaptionLinks() async {
        let item = NSExtensionItem()
        item.attributedContentText = NSAttributedString(string: "An article: https://example.com/")
        item.attachments = [NSItemProvider(object: URL(string: "https://x.com/example/status/123")! as NSURL)]
        let content = await SharedContentLoader.load([item])
        #expect(content.url?.host() == "x.com")
        #expect(content.pageText == nil)
    }

    @Test func readsURLStringAndUTF8DataRepresentations() async {
        for type in [UTType.url, .plainText] {
            let provider = NSItemProvider()
            provider.registerDataRepresentation(forTypeIdentifier: type.identifier, visibility: .all) { completion in
                completion(Data("https://x.com/example/status/123".utf8), nil)
                return nil
            }
            let item = NSExtensionItem()
            item.attachments = [provider]
            let content = await SharedContentLoader.load([item])
            #expect(content.url?.absoluteString == "https://x.com/example/status/123")
        }
    }

    @Test func keepsSafariSnapshotAndSelection() async {
        let page: NSDictionary = [NSExtensionJavaScriptPreprocessingResultsKey: [
            "url": "https://example.com/article", "title": "An article",
            "text": "Actual page text", "selection": "Selected words"
        ]]
        let item = NSExtensionItem()
        item.attachments = [NSItemProvider(item: page, typeIdentifier: UTType.propertyList.identifier)]
        let content = await SharedContentLoader.load([item])
        #expect(content.url?.path() == "/article")
        #expect(content.title == "An article")
        #expect(content.pageText == "Actual page text")
        #expect(content.selection == "Selected words")
    }

    @Test func preservesPlainTextAndIgnoresUnsupportedAttachments() async {
        let item = NSExtensionItem()
        item.attachments = [NSItemProvider(object: "Words without a link" as NSString), NSItemProvider()]
        let content = await SharedContentLoader.load([item])
        #expect(content.url == nil)
        #expect(content.text == "Words without a link")
    }

    @Test(arguments: ["legacy", "current"])
    func extractsOnlyTheRequestedXPostAndWaitsForIt(markup: String) async throws {
        let view = WKWebView(frame: .zero)
        defer { view.stopLoading() }
        let articleAttributes = markup == "legacy" ? "data-testid='tweet'" : "class='flex flex-col gap-1'"
        let textAttributes = markup == "legacy" ? "data-testid='tweetText'" : "class='whitespace-pre-wrap'"
        let dateAttributes = markup == "legacy" ? "" : "class='text-secondary inline-flex'"
        let date = markup == "legacy" ? "<time>Author</time>" : "Author"
        view.loadHTMLString("""
        <html><body id="fixture"><main>
        <article \(articleAttributes)><a \(dateAttributes) href="https://x.com/other/status/456">\(date)</a><div \(textAttributes)>Unrelated post</div><a href="https://x.com/example/status/123">Quoted post</a></article>
        <div>Sign in to X. Loading…</div>
        </main></body></html>
        """, baseURL: URL(string: "https://x.com/example/status/123"))
        for _ in 0..<50 {
            if (try? await view.evaluateJavaScript("Boolean(document.getElementById('fixture'))")) as? Bool == true { break }
            try await Task.sleep(for: .milliseconds(100))
        }
        let script = AuxPrompts.pageExtractionScript(for: URL(string: "https://x.com/example/status/123?s=46")!)
        let shareScriptURL = try #require(Bundle.main.builtInPlugInsURL).appending(path: "AuxShare.appex/SharePage.js")
        let source = try String(contentsOf: shareScriptURL, encoding: .utf8)
        let snapshotScript = """
        (() => {
          \(source)
          let result;
          ExtensionPreprocessingJS.run({completionFunction: value => { result = value; }});
          return JSON.stringify(result);
        })()
        """
        let empty = try ExtractedPage(json: #require(try await view.evaluateJavaScript(script) as? String))
        #expect(empty.text.isEmpty)
        #expect(empty.description == "")
        let emptySnapshot = try ExtractedPage(json: #require(try await view.evaluateJavaScript(snapshotScript) as? String))
        #expect(emptySnapshot.text.isEmpty)
        let fragment = "<article \(articleAttributes)><a \(dateAttributes) href='https://x.com/example/status/123'>\(date)</a><div \(textAttributes)>The actual short post.</div></article>"
        let encoded = String(decoding: try JSONEncoder().encode(fragment), as: UTF8.self)
        _ = try await view.evaluateJavaScript("document.querySelector('main').insertAdjacentHTML('beforeend', \(encoded))")
        let post = try ExtractedPage(json: #require(try await view.evaluateJavaScript(script) as? String))
        #expect(post.text.contains("The actual short post."))
        #expect(!post.text.contains("Unrelated post"))
        #expect(!post.text.contains("Sign in to X"))
        let snapshot = try ExtractedPage(json: #require(try await view.evaluateJavaScript(snapshotScript) as? String))
        #expect(snapshot.text.contains("The actual short post."))
        #expect(!snapshot.text.contains("Unrelated post"))
    }


    @Test func macPromptCarriesSharedPageAndPhoneConversation() {
        let page = PageContext(url: URL(string: "https://example.com/article")!, title: "An article", text: "The actual page text", selection: "chosen words")
        let prior = [
            DisplayMessage(role: .user, text: "Summarize this page"),
            DisplayMessage(role: .assistant, text: "The summary the phone wrote [1]",
                           citations: [Citation(id: 1, title: "Source", url: URL(string: "https://example.com/source")!)]),
        ]
        let prompt = AgentStore.remotePrompt("What mattered most?", page: page, priorMessages: prior)
        #expect(prompt.hasPrefix("What mattered most?"))
        #expect(prompt.contains("Conversation so far on the phone"))
        #expect(prompt.contains("User: Summarize this page"))
        #expect(prompt.contains("Aux: The summary the phone wrote [1]"))
        #expect(prompt.contains("https://example.com/source"))
        #expect(prompt.contains("<page url=\"https://example.com/article\" title=\"An article\">"))
        #expect(prompt.contains("The actual page text"))
        #expect(prompt.contains("chosen words"))
        #expect(AgentStore.userDisplayText(of: prompt) == "What mattered most?")
        #expect(AgentStore.userDisplayText(of: AgentStore.remotePrompt("Plain", page: page, priorMessages: [])) == "Plain")
    }

    @Test func settledLocalTurnsDropsUnfinishedToolTrailingTurns() {
        let turns: [AITurn] = [
            .user("Hi"),
            .assistant("Done"),
            .user("Next"),
            .assistant("", calls: [AIToolCall(id: "c1", name: "read_page", arguments: "{}")]),
            .tool(callID: "c1", name: "read_page", content: "body"),
        ]
        #expect(AgentStore.settledLocalTurns(turns) == [.user("Hi"), .assistant("Done")])
    }

    @Test func macPromptWithoutLocalHandoffIsOnlyTheQuestion() {
        #expect(AgentStore.remotePrompt("Continue", page: nil, priorMessages: []) == "Continue")
    }

    @Test func cancellingPageReadDoesNotBlockTheNextChat() {
        let agent = AgentStore()
        agent.pageReadState = .reading
        agent.draft = "Keep this question"
        agent.send()
        #expect(agent.messages.isEmpty)
        #expect(agent.draft == "Keep this question")
        agent.cancelPageRead()
        #expect(agent.pageReadState == nil)
    }

    @Test func sharePageHandlesQuotedTweetsMediaOnlyQuotesXArticlesAndPreservesSelection() async throws {
        let shareScriptURL = try #require(Bundle.main.builtInPlugInsURL).appending(path: "AuxShare.appex/SharePage.js")
        let source = try String(contentsOf: shareScriptURL, encoding: .utf8)
        let runShareScript = """
        (() => {
          \(source)
          let result;
          ExtensionPreprocessingJS.run({completionFunction: value => { result = value; }});
          return JSON.stringify(result);
        })()
        """

        let view = WKWebView(frame: CGRect(x: 0, y: 0, width: 390, height: 600))
        defer { view.stopLoading() }

        func load(_ html: String, marker: String, url: String) async throws {
            view.loadHTMLString(html, baseURL: URL(string: url))
            for _ in 0..<50 {
                if (try? await view.evaluateJavaScript("Boolean(document.getElementById('\(marker)'))")) as? Bool == true { break }
                try await Task.sleep(for: .milliseconds(50))
            }
        }

        // 1. Focal post with an embedded Quoted Tweet whose <time> comes BEFORE the focal post's <time>.
        try await load("""
        <html><body id="case1"><main>
        <article data-testid="tweet">
          <div data-testid="tweetText" id="pick">Focal post commentary.</div>
          <div role="link" tabindex="0">
            <a href="https://x.com/other/status/999"><time>2h</time></a>
            <div data-testid="tweetText">Quoted tweet text.</div>
          </div>
          <a href="https://x.com/alice/status/123"><time>10:30 AM</time></a>
        </article>
        </main></body></html>
        """, marker: "case1", url: "https://x.com/alice/status/123")
        _ = try await view.evaluateJavaScript("""
        (() => {
          const r = document.createRange();
          r.selectNodeContents(document.getElementById('pick'));
          const s = window.getSelection();
          s.removeAllRanges();
          s.addRange(r);
        })()
        """)
        let quoted = try ExtractedPage(json: #require(try await view.evaluateJavaScript(runShareScript) as? String))
        #expect(quoted.text.contains("Focal post commentary."))
        #expect(quoted.text.contains("[Quoted post: Quoted tweet text.]"))
        #expect(quoted.selection == "Focal post commentary.")

        // 2. Media-only focal post quoting another post: does not mistake quoted text for focal text.
        try await load("""
        <html><body id="case2"><main>
        <article data-testid="tweet">
          <div data-testid="tweetPhoto"><img src="https://pbs.twimg.com/media/abc.jpg" alt="Sunset over bay"></div>
          <div data-testid="quoteTweet">
            <a href="https://x.com/other/status/999"><time>1h</time></a>
            <div data-testid="tweetText">Original quoted statement.</div>
          </div>
          <a href="https://x.com/alice/status/124"><time>11:00 AM</time></a>
        </article>
        </main></body></html>
        """, marker: "case2", url: "https://x.com/alice/status/124")
        let mediaOnly = try ExtractedPage(json: #require(try await view.evaluateJavaScript(runShareScript) as? String))
        #expect(mediaOnly.text.hasPrefix("[Image: Sunset over bay]"))
        #expect(mediaOnly.text.contains("[Quoted post: Original quoted statement.]"))

        // 3. X Article inside status article.
        try await load("""
        <html><body id="case3"><main>
        <article data-testid="tweet">
          <div data-testid="twitterArticleReadView">
            <div data-testid="twitter-article-title">Deep Dive Title</div>
            <div data-testid="twitterArticleRichTextView">Long form article body paragraph.</div>
          </div>
          <a href="https://x.com/alice/status/125"><time>12:00 PM</time></a>
        </article>
        </main></body></html>
        """, marker: "case3", url: "https://x.com/alice/status/125")
        let xArticle = try ExtractedPage(json: #require(try await view.evaluateJavaScript(runShareScript) as? String))
        #expect(xArticle.text.contains("Deep Dive Title"))
        #expect(xArticle.text.contains("Long form article body paragraph."))

        // 4. Sign-in wall / missing focal article must still preserve explicit user selection.
        try await load("""
        <html><body id="case4"><div id="wall">Highlighted text on page</div></body></html>
        """, marker: "case4", url: "https://x.com/alice/status/126")
        _ = try await view.evaluateJavaScript("""
        (() => {
          const r = document.createRange();
          r.selectNodeContents(document.getElementById('wall'));
          const s = window.getSelection();
          s.removeAllRanges();
          s.addRange(r);
        })()
        """)
        let wall = try ExtractedPage(json: #require(try await view.evaluateJavaScript(runShareScript) as? String))
        #expect(wall.text.isEmpty)
        #expect(wall.selection == "Highlighted text on page")
    }
}
