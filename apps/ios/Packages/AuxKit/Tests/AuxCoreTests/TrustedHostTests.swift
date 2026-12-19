import AuxCore
import Testing

@Suite("TrustedHost")
struct TrustedHostTests {
    @Test(arguments: [
        ("example.com", "example.com"),
        ("  WWW.Example.COM  ", "example.com"),
        ("https://www.example.com:8080/checkout?item=1#pay", "example.com"),
        ("http://shop.example.com/cart", "shop.example.com"),
        ("example.com:8080", "example.com"),
        ("example.com?a=1", "example.com"),
        ("example.com#section", "example.com"),
        ("example.com/path/to/page", "example.com"),
        ("example.com.", "example.com"),
        ("[::1]:3000", "::1"),
        ("http://[::1]:3000/test", "::1"),
        ("::1", "::1"),
        ("192.168.1.10:8080", "192.168.1.10"),
        ("localhost:3000", "localhost"),
        ("", nil),
        ("   ", nil),
        ("this site", nil),
        ("www.", nil),
        ("javascript:alert(1)", nil),
        ("mailto:user@example.com", nil),
        ("ftp://example.com/file", nil),
        ("example..com", nil),
    ])
    func normalizesHosts(raw: String, expected: String?) {
        #expect(TrustedHost.normalize(raw) == expected)
    }

    @Test func matchesExactWwwStrippedAndSubdomainsSafely() {
        let trusted: Set<String> = ["example.com", "WWW.Legacy.Org", "https://pay.bank.test:8443/v1", "192.168.1.10", "[::1]:3000"]

        #expect(TrustedHost.matches(host: "example.com", trusted: trusted))
        #expect(TrustedHost.matches(host: "www.example.com", trusted: trusted))
        #expect(TrustedHost.matches(host: "shop.example.com", trusted: trusted))
        #expect(TrustedHost.matches(host: "a.b.example.com", trusted: trusted))
        #expect(TrustedHost.matches(host: "https://checkout.example.com/pay?id=1", trusted: trusted))
        #expect(TrustedHost.matches(host: "legacy.org", trusted: trusted))
        #expect(TrustedHost.matches(host: "docs.legacy.org", trusted: trusted))
        #expect(TrustedHost.matches(host: "pay.bank.test", trusted: trusted))
        #expect(TrustedHost.matches(host: "192.168.1.10", trusted: trusted))
        #expect(TrustedHost.matches(host: "::1", trusted: trusted))

        #expect(!TrustedHost.matches(host: "evil-example.com", trusted: trusted))
        #expect(!TrustedHost.matches(host: "notexample.com", trusted: trusted))
        #expect(!TrustedHost.matches(host: "bank.test", trusted: trusted))
        #expect(!TrustedHost.matches(host: "1.192.168.1.10", trusted: trusted))
        #expect(!TrustedHost.matches(host: "this site", trusted: trusted))
        #expect(!TrustedHost.matches(host: "", trusted: trusted))
    }
}
