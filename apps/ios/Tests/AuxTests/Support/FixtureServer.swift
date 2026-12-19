import Foundation
import Network

/// A tiny local web server for agent tests and timing runs. Pages carry the slow parts of the
/// real web (late images, scripts that render content, APIs with latency) so changes to how
/// the agent loads, reads and drives pages show up in the numbers.
final class FixtureServer: @unchecked Sendable {
    struct Response: Sendable {
        var status = 200
        var type = "text/html; charset=utf-8"
        var body: Data
        var delay: Duration = .zero
        var headers: [String: String] = [:]

        static func html(_ text: String, delay: Duration = .zero, headers: [String: String] = [:]) -> Response {
            Response(body: Data(text.utf8), delay: delay, headers: headers)
        }
    }

    typealias Route = @Sendable (_ path: String, _ query: [String: String]) -> Response?

    /// A request as it arrived: its path and headers (names lowercased).
    struct Request: Sendable {
        var path: String
        var headers: [String: String]

        /// WebKit sent it: every request a web view makes carries WebKit's user agent.
        var isFromWebKit: Bool { headers["user-agent"]?.contains("AppleWebKit") == true }
    }

    private let listener: NWListener
    private let queue = DispatchQueue(label: "fixture-server")
    private let route: @Sendable (String, [String: String], Data) -> Response?
    private let heard: @Sendable (Request) -> Void
    private(set) var port: UInt16 = 0

    var base: URL { URL(string: "http://127.0.0.1:\(port)")! }

    /// `heard` hears every request, whoever sent it. The server's port is open to the whole Mac the simulator runs on,
    /// and other programs there probe new local ports (a menu bar tool sends `GET /`), so a test that counts requests
    /// counts the ones from its web views (`Request.isFromWebKit`).
    init(route: @escaping Route, heard: @escaping @Sendable (Request) -> Void = { _ in }) throws {
        listener = try NWListener(using: .tcp, on: .any)
        self.route = { path, query, _ in route(path, query) }
        self.heard = heard
    }


    static func readingBody(_ post: @escaping @Sendable (String, Data) -> Response?) throws -> FixtureServer {
        try FixtureServer(post: post)
    }

    private init(post: @escaping @Sendable (String, Data) -> Response?) throws {
        listener = try NWListener(using: .tcp, on: .any)
        self.route = { path, _, body in post(path, body) }
        self.heard = { _ in }
    }

    func start() async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            let resumed = Flag()
            listener.stateUpdateHandler = { [weak self] state in
                switch state {
                case .ready:
                    self?.port = self?.listener.port?.rawValue ?? 0
                    if resumed.set() { continuation.resume() }
                case .failed(let error):
                    if resumed.set() { continuation.resume(throwing: error) }
                default: break
                }
            }
            listener.newConnectionHandler = { [weak self] connection in self?.serve(connection) }
            listener.start(queue: queue)
        }
    }

    func stop() { listener.cancel() }

    private func serve(_ connection: NWConnection) {
        connection.start(queue: queue)
        read(connection, buffer: Data())
    }

    private func read(_ connection: NWConnection, buffer: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [weak self] data, _, done, error in
            guard let self else { return }
            var buffer = buffer
            if let data { buffer.append(data) }
            if let end = buffer.range(of: Data("\r\n\r\n".utf8)) {
                let head = String(decoding: buffer[..<end.lowerBound], as: UTF8.self)
                let length = head.split(separator: "\r\n").first { $0.lowercased().hasPrefix("content-length:") }
                    .flatMap { Int($0.dropFirst("content-length:".count).trimmingCharacters(in: .whitespaces)) } ?? 0
                if buffer.count - end.upperBound < length {
                    if done || error != nil { connection.cancel() } else { self.read(connection, buffer: buffer) }
                    return
                }
                self.respond(to: head, body: buffer[end.upperBound...].prefix(length), on: connection)
            } else if done || error != nil {
                connection.cancel()
            } else {
                self.read(connection, buffer: buffer)
            }
        }
    }

    private func respond(to head: String, body: Data, on connection: NWConnection) {
        let target = head.split(separator: " ").dropFirst().first.map(String.init) ?? "/"
        let components = URLComponents(string: target)
        let path = components?.path ?? "/"
        var headers: [String: String] = [:]
        for line in head.split(separator: "\r\n").dropFirst() {
            let parts = line.split(separator: ":", maxSplits: 1)
            if parts.count == 2 { headers[parts[0].lowercased()] = parts[1].trimmingCharacters(in: .whitespaces) }
        }
        heard(Request(path: path, headers: headers))
        var query: [String: String] = [:]
        for item in components?.queryItems ?? [] { query[item.name] = item.value ?? "" }
        let response = route(path, query, body) ?? Response(status: 404, body: Data("Not found".utf8))
        let send: @Sendable () -> Void = {
            let extra = response.headers.map { "\($0.key): \($0.value)\r\n" }.joined()
            var header = "HTTP/1.1 \(response.status) OK\r\nContent-Type: \(response.type)\r\nContent-Length: \(response.body.count)\r\nCache-Control: no-store\r\n\(extra)Connection: close\r\n\r\n"
            if response.status == 302 { header = "HTTP/1.1 302 Found\r\nLocation: \(String(decoding: response.body, as: UTF8.self))\r\nContent-Length: 0\r\nConnection: close\r\n\r\n" }
            var data = Data(header.utf8)
            if response.status != 302 { data.append(response.body) }
            connection.send(content: data, completion: .contentProcessed { _ in connection.cancel() })
        }
        let delay = response.delay
        if delay == .zero {
            send()
        } else {
            let (seconds, attoseconds) = delay.components
            queue.asyncAfter(deadline: .now() + Double(seconds) + Double(attoseconds) / 1e18, execute: send)
        }
    }

    private final class Flag: @unchecked Sendable {
        private let lock = NSLock()
        private var done = false
        func set() -> Bool {
            lock.lock(); defer { lock.unlock() }
            if done { return false }
            done = true
            return true
        }
    }
}

/// The sites the agent tests run against.
enum Fixtures {
    static let slowAsset: Duration = .milliseconds(1_500)

    static func route(_ path: String, _ query: [String: String]) -> FixtureServer.Response? {
        switch path {
        case "/slow.png":
            return FixtureServer.Response(type: "image/png", body: pixel, delay: slowAsset)
        case "/slow.js":
            return FixtureServer.Response(type: "text/javascript", body: Data("window.slowLoaded = true;".utf8), delay: slowAsset)
        case "/api/cart":
            return FixtureServer.Response(type: "application/json", body: Data(#"{"count":1}"#.utf8), delay: .milliseconds(400))
        case "/shop":
            return .html(shopHome)
        case "/shop/search":
            return .html(shopResults(query["q"] ?? ""), delay: .milliseconds(150))
        case "/shop/p/1":
            return .html(product, delay: .milliseconds(150))
        case "/checkout":
            return .html(checkout(next: "/checkout/payment"), delay: .milliseconds(100))
        case "/checkout/payment":
            return .html("<html><head><title>Payment</title></head><body><h1>Payment</h1><p>Shipping to 35203</p></body></html>", delay: .milliseconds(100))
        case "/framed":
            return .html(framed(src: query["frame"] ?? ""))
        case "/frame":
            return .html(#"<html><head><meta name="viewport" content="width=device-width"></head><body><input aria-label="Card ZIP"><button onclick="parent.postMessage('saved', '*')">Save card</button></body></html>"#)
        case "/strict":
            // Trusted Types and no inline styles: pages like this reject innerHTML and <style>.
            return .html(#"<html><head><title>Strict</title><meta name="viewport" content="width=device-width"></head><body><h1>Strict page</h1><button onclick="document.title='tapped'">Tap me</button></body></html>"#,
                         headers: ["Content-Security-Policy": "require-trusted-types-for 'script'; trusted-types 'none'; style-src 'none'; script-src 'self' 'unsafe-inline'"])
        default:
            if path.hasPrefix("/article/"), let n = Int(path.dropFirst("/article/".count)) { return .html(article(n)) }
            if path.hasPrefix("/spa/"), let n = Int(path.dropFirst("/spa/".count)) { return .html(spa(n)) }
            return nil
        }
    }

    /// A one-page checkout whose Continue stays disabled until the contact email and a valid ZIP
    /// are in, with a progress bar, an error tied to the ZIP field, and the email far above Continue.
    /// Without `next`, Continue only sets the title.
    static func checkout(next: String? = nil) -> String {
        """
        <html><head><title>Checkout</title><meta name="viewport" content="width=device-width"></head><body>
        <ol class="checkout-steps"><li class="step done">Cart</li><li class="step" aria-current="step">Shipping</li><li class="step">Payment</li></ol>
        <h2>Contact</h2>
        <form onsubmit="event.preventDefault()">
          <label for="email">Email *</label><input id="email" type="email" required>
          <div style="height:2400px"></div>
          <h2>Delivery</h2>
          <label for="zip">ZIP</label><input id="zip" aria-invalid="true" aria-describedby="zip-err" value="12">
          <p id="zip-err" role="alert">Enter a 5-digit ZIP code</p>
          <button id="next" type="button" disabled>Continue to payment</button>
        </form>
        <script>
          const email = document.getElementById('email'), zip = document.getElementById('zip'), next = document.getElementById('next'), err = document.getElementById('zip-err');
          document.addEventListener('input', () => {
            const ok = /^\\d{5}$/.test(zip.value);
            zip.setAttribute('aria-invalid', ok ? 'false' : 'true');
            err.hidden = ok;
            next.disabled = !(email.value && ok);
          });
          next.onclick = () => { \(next.map { "location.href = '\($0)'" } ?? "document.title = 'payment'"); };
        </script>
        </body></html>
        """
    }

    /// A page with a card form in a frame from another origin.
    static func framed(src: String) -> String {
        """
        <html><head><title>Framed</title><meta name="viewport" content="width=device-width"></head><body>
        <h1>Pay</h1><iframe src="\(src)" style="width:360px;height:200px;border:0"></iframe>
        <script>window.addEventListener('message', e => { document.title = 'frame:' + e.data; });</script>
        </body></html>
        """
    }

    static let pixel = Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=")!

    static let filler = (1...14).map { "Paragraph \($0) of background that a reader skims past. It talks about history, context and other details that rarely answer the question being asked, but it fills the page the way real articles do." }

    static func article(_ n: Int) -> String {
        let body = filler.prefix(7).map { "<p>\($0)</p>" }.joined()
            + "<h2>Key facts</h2><p>The answer marker for article \(n) is ANSWER-\(n). The battery lasts \(10 + n) hours.</p>"
            + filler.suffix(7).map { "<p>\($0)</p>" }.joined()
        return """
        <html><head><title>Article \(n)</title><meta name="viewport" content="width=device-width">
        <meta name="description" content="Article \(n) description">
        <script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"Widget \(n)","offers":{"@type":"Offer","price":"\(100 + n).00","priceCurrency":"USD","availability":"https://schema.org/InStock"},"aggregateRating":{"@type":"AggregateRating","ratingValue":"4.\(n % 10)","reviewCount":"\(200 + n)"}}</script>
        <script type="application/ld+json">{"@context":"https://schema.org","@type":"NewsArticle","headline":"Article \(n)","datePublished":"2026-10-0\(n % 9 + 1)T09:00:00Z"}</script>
        </head><body>
        <nav><a href="/">Home</a> <a href="/about">About</a></nav>
        <main><article><h1>Article \(n)</h1>
        <img src="/slow.png" width="300" height="200" alt="Hero">
        \(body)
        <table><tr><th>Model</th><th>Price</th></tr><tr><td>Basic</td><td>$\(100 + n)</td></tr><tr><td>Pro</td><td>$\(200 + n)</td></tr></table>
        </article></main>
        <img src="/slow.png?b" width="300" height="250" alt="Ad">
        <script src="/slow.js"></script>
        <footer>Footer links</footer>
        </body></html>
        """
    }

    /// A page whose text only exists after its script runs.
    static func spa(_ n: Int) -> String {
        """
        <html><head><title>App \(n)</title><meta name="viewport" content="width=device-width"></head><body>
        <div id="root">Loading…</div>
        <script>
          setTimeout(() => {
            document.getElementById('root').innerHTML = '<main><h1>App article \(n)</h1>' + \(String(describing: filler.prefix(4).map { "<p>\($0)</p>" }.joined()).debugDescription) + '<p>The SPA marker is SPA-\(n).</p></main>';
          }, 300);
        </script>
        <img src="/slow.png" width="10" height="10">
        </body></html>
        """
    }

    static let shopHome = """
    <html><head><title>Shop</title><meta name="viewport" content="width=device-width"></head><body>
    <form action="/shop/search" method="get"><input type="search" name="q" aria-label="Search the shop"><button>Search</button></form>
    <a href="/shop/cart" id="cart">Cart (<span id="count">0</span>)</a>
    <img src="/slow.png" width="300" height="200">
    </body></html>
    """

    static func shopResults(_ q: String) -> String {
        """
        <html><head><title>Results for \(q)</title><meta name="viewport" content="width=device-width"></head><body>
        <h1>Results for \(q)</h1>
        <div><a href="/shop/p/1">Sponsored: Cheap knockoff</a></div>
        <div><a href="/shop/p/1">AirPods Pro (2nd generation)</a> <span>$249.00</span></div>
        <img src="/slow.png" width="300" height="200">
        </body></html>
        """
    }

    static let product = """
    <html><head><title>AirPods Pro</title><meta name="viewport" content="width=device-width"></head><body>
    <h1>AirPods Pro (2nd generation)</h1><p>$249.00</p>
    <a href="/shop/cart">Cart (<span id="count">0</span>)</a>
    <button id="add" onclick="this.disabled=true; fetch('/api/cart').then(r => r.json()).then(j => { document.getElementById('count').textContent = j.count; document.getElementById('msg').textContent = 'Added to cart'; this.disabled=false; })">Add to Cart</button>
    <p id="msg"></p>
    <img src="/slow.png" width="300" height="200">
    </body></html>
    """
}
