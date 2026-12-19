import Foundation
import Testing
@testable import AuxRemote

struct ChatImageTests {
    private let png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jio4AAAAASUVORK5CYII="

    @Test func pairedCapturesAppearOnceDuringReplayAndAfterReopening() throws {
        let paths = ["artifacts/aux-image-0011223344556677.png", "artifacts/aux-image-8899aabbccddeeff.png"]
        let details: JSONValue = ["providerName": "Aux", "images": .array(paths.map { path in
            ["path": .string(path), "mimeType": "image/png", "bytes": 1024]
        })]
        let text = "Full resolution: `/tmp/aux-demo/demo-window.png` and `/tmp/aux-demo/demo-headless.png`."
        let answer: JSONValue = ["role": "assistant", "content": .string(text), "details": details]
        let images: JSONValue = ["role": "toolResult", "toolName": "attach_image", "toolCallId": "demo", "details": details]
        var live = RemoteTranscript()
        live.apply(.event(runID: "run", seq: 1, event: ["type": "message_end", "message": answer]))
        #expect(live.items().last?.generatedImages.map(\.path) == paths)
        live.apply(.event(runID: "run", seq: 2, event: ["type": "message_end", "message": images]))
        #expect(live.items().last?.generatedImages.map(\.path) == paths)
        let page = try RemoteHistoryPage(json: ["transcriptRevision": 8, "turns": [
            ["id": "photos", "ordinal": 1, "status": "completed",
             "finalMessage": ["role": "assistant", "content": .string(text)], "imageResults": [images]],
        ]])
        var history = RemoteHistoryWindow()
        history.refresh(page)
        let turn = try #require(history.turns.first)
        let reply = try #require(history.items(of: turn).last)
        #expect(reply.text == text)
        #expect(reply.generatedImages.map(\.path) == paths)
        let raw = RemoteMessage(role: "assistant", parts: [.text(text)])
        let expanded = history.expand(turn, revision: 8, messages: [raw])
        #expect(expanded)
        #expect(history.items(of: turn).last?.generatedImages.map(\.path) == paths)
        let batch = RemoteMessage(role: "toolResult", parts: [], toolName: "tool_call", details: [
            "results": [["name": "attach_image", "isError": false, "details": details]],
        ])
        #expect(batch.generatedImages.map(\.path) == paths)
    }

    @Test func chatAttachmentsUseOnlyLocalNamesAndDeduplicateMarkdown() throws {
        let text = """
        ![One](./attachments/photo%20(1).png)
        `attachments/two.jpeg` ![Three](attachments/three.webp)
        ![Web](https://example.org/attachments/remote.png) ![Absolute](file:///tmp/chat.png)
        ![Traversal](attachments/..%2fother.png) ![Internal](attachments/.incoming/part.png)
        `/tmp/aux-demo/demo-window.png` `artifacts/aux-image-0011223344556677.png`
        """
        let output = try #require(RemoteMessage(json: [
            "role": "toolResult", "toolName": "draw", "details": ["attachments": [
                ["path": "./attachments/photo (1).png", "mimeType": "image/png"],
                ["path": "attachments/wrong.png", "mimeType": "image/jpeg"],
            ]],
        ]))
        let message = RemoteMessage(role: "assistant", parts: [.text(text)])
        let reply = try #require(RemoteTranscript(messages: [output, message]).items().last)
        #expect(reply.generatedImages.map(\.path) == ["attachments/photo (1).png", "attachments/two.jpeg", "attachments/three.webp"])
        #expect(reply.generatedImages.allSatisfy { $0.inlineData == nil && $0.expectedBytes == nil })
    }

    @Test func assistantMediaSurvivesCachingWithoutExposingToolObservations() throws {
        let block: JSONValue = ["type": "image", "mimeType": "image/png", "data": .string(png)]
        let source: JSONValue = ["type": "image", "source": ["type": "base64", "media_type": "image/png", "data": .string(png)]]
        let answer = try #require(RemoteMessage(json: ["role": "assistant", "content": [block, source]]))
        let cached = try JSONDecoder().decode(RemoteMessage.self, from: JSONEncoder().encode(answer))
        let images = try #require(RemoteTranscript(messages: [cached]).items().last?.generatedImages)
        #expect(images.count == 1)
        #expect(images.first?.inlineData == Data(base64Encoded: png))
        #expect(RemoteGeneratedImage.markdown("![Photo](data:image/png;base64,\(png))") == images)
        let privateTool = try #require(RemoteMessage(json: ["role": "toolResult", "toolName": "read_file", "content": [block]]))
        #expect(privateTool.generatedImages.isEmpty)
        let failed = try #require(RemoteMessage(json: ["role": "toolResult", "toolName": "attach_image", "isError": true, "content": [block]]))
        #expect(failed.generatedImages.isEmpty)
    }
}
