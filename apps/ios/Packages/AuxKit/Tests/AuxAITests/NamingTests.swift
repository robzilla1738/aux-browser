import Foundation
@testable import AuxAI
import Testing

struct NamingTests {
    @Test func onlyGenericDownloadsAskTheSelectedModel() async throws {
        let stream = """
        data: {"choices":[{"delta":{"content":"Garden plan.pdf"},"finish_reason":null}]}

        data: [DONE]

        """
        let harness = Harness(.openAI, stub: StubResponse(body: Data(stream.utf8)))
        let model = AIModelChoice(provider: .openAI, modelID: "my-selected-model")
        let existing = await harness.service.proposeDownloadName(
            for: "Garden schedule.pdf", mimeType: "application/pdf", host: "files.example", pageTitle: "Annual plan", model: model
        )
        #expect(existing == nil)
        #expect(harness.requests.isEmpty)
        let proposal = await harness.service.proposeDownloadName(
            for: "download.pdf", mimeType: "application/pdf", host: "files.example", pageTitle: "Annual plan", model: model
        )
        #expect(proposal == "Garden plan.pdf")
        let request = try #require(harness.requests.first)
        #expect(request.json["model"] as? String == model.modelID)
        #expect(request.json["tools"] == nil)
        let messages = try #require(request.json["messages"] as? [[String: String]])
        #expect(messages.last?["content"] == "Current filename: download.pdf\nFile type: application/pdf\nSource site: files.example\nPage title: Annual plan")
    }

    @Test func suggestedNamesKeepTheOriginalFileType() {
        #expect(AuxNaming.isGenericDownload("Download (2).pdf"))
        #expect(AuxNaming.isGenericDownload("IMG_1374.jpeg"))
        #expect(!AuxNaming.isGenericDownload("Property survey.pdf"))
        #expect(AuxNaming.downloadName(from: "Filename: \"Site photos.tar.gz\"", original: "download.TAR.GZ") == "Site photos.TAR.GZ")
        #expect(AuxNaming.downloadName(from: "../../Roof:scope", original: "download.pdf") == "Roof scope.pdf")
        #expect(AuxNaming.downloadName(from: "...", original: "download.pdf") == nil)
        #expect(AuxNaming.downloadName(from: "file.PDF", original: "download.pdf") == nil)
        #expect(AuxNaming.downloadName(from: "2026 expenses", original: "download") == "2026 expenses")
    }

    @Test func titleUsesAShortCleanLineOrKeepsTheFallback() {
        #expect(AuxNaming.title(from: "Title: \"Garden watering plan\"\nMore text") == "Garden watering plan")
        #expect(AuxNaming.title(from: "") == nil)
        #expect(AuxNaming.title(from: String(repeating: "a", count: 81)) == nil)
    }

    @Test func auxiliaryNamingCallsForceThinkingOff() async throws {
        let anthropicStream = """
        event: content_block_delta
        data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Weekend itinerary"}}

        event: message_stop
        data: {"type":"message_stop"}


        """
        let anthropic = Harness(.anthropic, stubs: [
            StubResponse(body: Data(anthropicStream.utf8)),
            StubResponse(body: Data(anthropicStream.utf8)),
        ])
        let anthropicModel = AIModelChoice(provider: .anthropic, modelID: "claude-sonnet-4-6", thinking: .max)
        let title = await anthropic.service.proposeChatTitle(for: "Plan a trip to Lisbon", model: anthropicModel)
        let download = await anthropic.service.proposeDownloadName(for: "download.pdf", mimeType: "application/pdf", host: "example.com", pageTitle: "Lisbon", model: anthropicModel)
        #expect(title == "Weekend itinerary")
        #expect(download == "Weekend itinerary.pdf")
        #expect(anthropic.requests.count == 2)
        #expect(anthropic.requests.allSatisfy { $0.json["thinking"] == nil })

        let openAIStream = "data: {\"choices\":[{\"delta\":{\"content\":\"Trip plan\"},\"finish_reason\":null}]}\n\ndata: [DONE]\n\n"
        let openAI = Harness(.openAI, stub: StubResponse(body: Data(openAIStream.utf8)))
        _ = await openAI.service.proposeChatTitle(for: "Plan a trip", model: AIModelChoice(provider: .openAI, modelID: "gpt-5.2", thinking: .high))
        #expect(openAI.requests.first?.json["reasoning_effort"] as? String == "none")

        let gemini = Harness(.gemini, stub: StubResponse(body: Data(openAIStream.utf8)))
        _ = await gemini.service.proposeChatTitle(for: "Plan a trip", model: AIModelChoice(provider: .gemini, modelID: "gemini-2.5-pro", thinking: .high))
        #expect(gemini.requests.first?.json["reasoning_effort"] == nil)
    }
}
