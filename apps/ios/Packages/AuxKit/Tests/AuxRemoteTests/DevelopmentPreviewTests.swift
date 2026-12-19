import Foundation
import Testing
@testable import AuxRemote

struct DevelopmentPreviewTests {
    @Test func devServerListenAddressesKeepTheirPortAndPathWhileTailnetLinksStayDirect() throws {
        let local = try #require(URL(string: "http://0.0.0.0:8000/work/a%2Fb?open=%2F#row"))
        #expect(RemoteDevelopmentPreview.macPreviewURL(local)?.absoluteString == "http://localhost:8000/work/a%2Fb?open=%2F#row")
        for direct in ["https://build.example.ts.net:8443/a", "http://100.88.1.42:8000/a", "http://[fd7a:115c:a1e0::1]:8000/a"] {
            #expect(try RemoteDevelopmentPreview.macPreviewURL(#require(URL(string: direct))) == nil)
        }
        #expect(RemoteDevelopmentPreview.macPreviewURL(try #require(URL(string: "http://app.localhost:5173/x")))?.absoluteString == "http://localhost:5173/x")
        for address in ["192.168.1.10", "10.0.0.2", "172.20.1.1", "100.88.1.42", "169.254.169.254", "fd7a:115c::1", "nas.local", "router"] {
            #expect(RemoteDevelopmentPreview.isPrivateAddress(address), "\(address)")
        }
        for address in ["accounts.google.com", "8.8.8.8", "172.32.0.1"] {
            #expect(!RemoteDevelopmentPreview.isPrivateAddress(address), "\(address)")
        }
    }

    @Test func privateAddressChecksClassifyIPv6UnspecifiedLinkLocalMappedAndExpandedLoopback() {
        let shouldBePrivate = [
            "::", "[::]", "0:0:0:0:0:0:0:0",
            "::1", "[::1]", "0:0:0:0:0:0:0:1", "[0:0:0:0:0:0:0:1]",
            "fe80::1", "fe80::1%en0", "fe81::1", "fe9f::1", "febf:ffff::1",
            "fc00::1", "fd12:3456::1",
            "::ffff:127.0.0.1", "::ffff:10.0.0.1", "::ffff:172.16.0.1",
            "::ffff:192.168.1.5", "::ffff:100.64.0.1", "::ffff:169.254.1.1",
            "::ffff:0.0.0.0", "::ffff:7f00:1", "0:0:0:0:0:ffff:c0a8:101",
        ]
        for address in shouldBePrivate {
            #expect(RemoteDevelopmentPreview.isPrivateAddress(address), "expected private: \(address)")
        }

        let shouldBePublic = [
            "2606:4700:4700::1111", "2001:4860:4860::8888",
            "fe00::1", "fe7f::1", "fec0::1",
            "::ffff:8.8.8.8", "::ffff:1.1.1.1", "::ffff:172.32.0.1", "::ffff:100.128.0.1",
            "::notanip",
        ]
        for address in shouldBePublic {
            #expect(!RemoteDevelopmentPreview.isPrivateAddress(address), "expected public: \(address)")
        }
    }

    private func preview(local: String = "http://127.0.0.1:5173", mobile: String = "https://build-mac.example.ts.net:8443",
                         ready: String? = nil) -> RemoteDevelopmentPreview? {
        var json: [String: JSONValue] = ["id": "serve:8443", "title": "Checkout", "localURL": .string(local),
                                         "mobileURL": .string(mobile), "readyAt": 1_795_410_000_000]
        if let ready { json["readyURL"] = .string(ready) }
        return RemoteDevelopmentPreview(json: .object(json))
    }

    @Test func resolvesOnlyTheAdvertisedLoopbackServiceWithTheSamePathQueryAndFragment() throws {
        let route = try #require(preview(ready: "http://localhost:5173/checkout"))
        #expect(route.readyAt?.timeIntervalSince1970 == 1_795_410_000)
        #expect(route.readyURL?.absoluteString == "http://localhost:5173/checkout")
        let link = try #require(URL(string: "http://[::1]:5173/a%2Fb/?next=%2Fcheckout%3Fok%3D1#billing%20address"))
        #expect(route.mobileDestination(for: link)?.absoluteString == "https://build-mac.example.ts.net:8443/a%2Fb/?next=%2Fcheckout%3Fok%3D1#billing%20address")
        for unrelated in ["https://localhost:5173/checkout", "http://localhost:9000/checkout", "http://localhost.example.org:5173/checkout",
                          "http://user@localhost:5173/checkout", "file:///checkout", "https://example.org/"] {
            let url = try #require(URL(string: unrelated))
            #expect(route.mobileDestination(for: url) == nil, "\(unrelated)")
        }
    }

    @Test func ignoresInvalidPreviewAdvertisementsAndUnrelatedReadyTargets() {
        #expect(preview(mobile: "http://build-mac.example.ts.net") == nil)
        #expect(preview(mobile: "https://build-mac.example.ts.net.evil.org") == nil)
        #expect(preview(mobile: "https://build-mac.example.ts.net/preview") == nil)
        #expect(preview(mobile: "https://build-mac.example.ts.net/?auth=yes") == nil)
        #expect(preview(local: "http://192.168.1.2:5173") == nil)
        #expect(preview(ready: "http://localhost:5174/checkout")?.readyURL == nil)
    }

    @Test func explicitlyRequestsMobilePreviewDiscoveryAndKeepsTheDefaultCallNarrow() async throws {
        let fake = FakeServer.make(credentials: signedIn()) { _ in
            .init(body: ["result": ["repo": true, "mobilePreviews": [
                ["id": "serve:443", "title": "Docs", "localURL": "http://localhost:4000", "mobileURL": "https://docs-mac.example.ts.net"],
            ]]])
        }
        _ = try await fake.client.codeStatus(of: "chat", host: "mac")
        let status = try await fake.client.codeStatus(of: "chat", host: "mac", previewOnly: true)
        #expect(status.mobilePreviews.first?.title == "Docs")
        #expect(fake.requests.count == 2)
        #expect(fake.requests.first?.body["mobilePreviews"] == nil)
        #expect(fake.requests.last?.body["mobilePreviews"]?.bool == true)
        #expect(fake.requests.last?.body["previewOnly"]?.bool == true)
    }
}
