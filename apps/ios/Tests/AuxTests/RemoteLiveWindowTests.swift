import AuxRemote
import Foundation
import Synchronization
import Testing
import UIKit
@testable import Aux

@MainActor
struct RemoteLiveWindowTests {
    @Test(arguments: [RemoteLiveView.Kind.browser, .mac])
    func losingTheSourceKeepsItsLastFrameWithoutControl(kind: RemoteLiveView.Kind) async throws {
        let image = UIGraphicsImageRenderer(size: CGSize(width: 8, height: 8)).jpegData(withCompressionQuality: 1) { _ in }
        let feed = LiveFeed()
        await feed.show(.init(kind: kind, live: true, at: 1, image: image, controllable: true, controlled: true))
        let picture = try #require(feed.picture)
        feed.driving = true

        await feed.show(nil)
        #expect(feed.picture === picture)
        #expect(feed.view?.kind == kind)
        #expect(feed.view?.live == false)
        #expect(feed.view?.controllable == false)
        #expect(feed.view?.controlled == false)
        #expect(!feed.driving)
    }

    @Test func aRefusedWindowStaysUnavailableUntilItHasANewFrame() async {
        let image = UIGraphicsImageRenderer(size: CGSize(width: 8, height: 8)).jpegData(withCompressionQuality: 1) { _ in }
        let feed = LiveFeed()
        let first = RemoteLiveView(kind: .mac, live: false, at: 1, image: image, controllable: true)
        await feed.show(first)
        feed.rejectControl()
        await feed.show(first)
        #expect(!feed.canDrive)

        await feed.show(.init(kind: .mac, live: true, at: 2, image: image, controllable: true))
        #expect(feed.canDrive)
        #expect(!feed.shouldFollow(running: false))
    }

    @Test func aRetainedMacPictureCanStillBeControlled() async throws {
        let image = UIGraphicsImageRenderer(size: CGSize(width: 8, height: 8)).jpegData(withCompressionQuality: 1) { _ in }
        let feed = LiveFeed()
        await feed.show(.init(kind: .mac, live: false, at: 2, image: image, controllable: true))
        let picture = try #require(feed.picture)
        feed.keepLastPicture()

        #expect(feed.picture === picture)
        #expect(feed.canDrive)
        #expect(!feed.shouldFollow(running: false))

        let control = LiveControl(client: nil, host: "sample", session: "chat")
        await control.take()
        #expect(control.state == .on)
        feed.driving = control.state == .on
        #expect(feed.shouldFollow(running: false))

        control.handBack()
        #expect(control.state == .off)
        feed.driving = control.state == .on
        #expect(!feed.shouldFollow(running: false))
        #expect(feed.canDrive)
    }

    @Test func finishingARunKeepsAnExistingControlLease() async throws {
        let image = UIGraphicsImageRenderer(size: CGSize(width: 8, height: 8)).jpegData(withCompressionQuality: 1) { _ in }
        let feed = LiveFeed()
        await feed.show(.init(kind: .mac, live: true, at: 1, image: image, controllable: true, controlled: true))
        feed.driving = true

        await feed.show(.init(kind: .mac, live: false, at: 1, controllable: true, controlled: true))
        #expect(feed.canDrive)
        #expect(feed.shouldFollow(running: false))
        #expect(feed.view?.live == false)
        #expect(feed.view?.controlled == true)
    }

    @Test func aFinishedBrowserPictureStaysStillAndDoesNotOfferControl() async throws {
        let image = UIGraphicsImageRenderer(size: CGSize(width: 8, height: 8)).jpegData(withCompressionQuality: 1) { _ in }
        let feed = LiveFeed()
        await feed.show(.init(kind: .browser, live: true, at: 1, image: image))
        let picture = try #require(feed.picture)
        feed.keepLastPicture()
        await feed.show(.init(kind: .browser, live: false, at: feed.cursor(for: .browser)))
        #expect(feed.picture === picture)
        #expect(feed.view?.live == false)
        #expect(feed.cursor(for: .browser) == 1)
        #expect(feed.cursor(for: .mac) == 0)
        #expect(!feed.shouldFollow(running: false))
        #expect(!feed.canDrive)
    }

    @Test func aDifferentSurfaceCanAskForPermissionWithoutShowingAnOldPicture() async {
        let image = UIGraphicsImageRenderer(size: CGSize(width: 8, height: 8)).jpegData(withCompressionQuality: 1) { _ in }
        let feed = LiveFeed()
        await feed.show(.init(kind: .browser, live: true, at: 1, image: image))
        await feed.show(.init(kind: .mac, live: true, at: 2, needs: "screen-recording"))
        #expect(feed.picture == nil)
        #expect(feed.view?.needs == "screen-recording")
    }

    @Test func resetClearsFeedPictureViewAndRejectedFrame() async {
        let image = UIGraphicsImageRenderer(size: CGSize(width: 8, height: 8)).jpegData(withCompressionQuality: 1) { _ in }
        let feed = LiveFeed()
        await feed.show(.init(kind: .mac, live: true, at: 5, image: image, controllable: true))
        feed.driving = true
        feed.rejectControl()
        #expect(!feed.canDrive)

        feed.reset()
        #expect(feed.view == nil)
        #expect(feed.picture == nil)
        #expect(feed.previous == nil)
        #expect(feed.frame == 0)
        #expect(!feed.driving)

        await feed.show(.init(kind: .mac, live: true, at: 5, image: image, controllable: true))
        #expect(feed.canDrive)
    }

    @Test func fullScreenZoomPanIsBoundedAndResetsAtOneX() {
        let viewport = CGSize(width: 400, height: 300)
        let picture = CGSize(width: 800, height: 600)
        #expect(RemoteLiveFullScreen.clampedPan(CGSize(width: 120, height: -90), scale: 1, viewport: viewport, picture: picture) == .zero)
        // At 2x, fitted 400x300 scales to 800x600 so max pan is (200, 150).
        let clamped = RemoteLiveFullScreen.clampedPan(CGSize(width: 500, height: -500), scale: 2, viewport: viewport, picture: picture)
        #expect(clamped == CGSize(width: 200, height: -150))
        let inside = RemoteLiveFullScreen.clampedPan(CGSize(width: -40, height: 60), scale: 2, viewport: viewport, picture: picture)
        #expect(inside == CGSize(width: -40, height: 60))
    }

    @Test func staleReleasedInputReplyCannotEndANewLiveControlSession() async throws {
        let account = UUID().uuidString.lowercased()
        let host = "\(account)-mac"
        let inputCalls = Mutex(0)
        let server = try FixtureServer { path, _ in
            switch path {
            case "/remote/hosts/\(host)/trpc/chats.liveControl":
                let count = inputCalls.withLock { c -> Int in
                    c += 1
                    return c
                }
                // Call 1: take #1 -> ok. Call 2: input #1 -> delayed "released". Call 3: handBack. Call 4: take #2 -> ok.
                if count == 2 {
                    return .init(type: "application/json", body: Data(#"{"result":{"ok":false,"code":"released","message":"Released"}}"#.utf8), delay: .milliseconds(250))
                }
                return .init(type: "application/json", body: Data(#"{"result":{"ok":true}}"#.utf8))
            default:
                return .init(type: "application/json", body: Data(#"{"result":{"ok":true}}"#.utf8))
            }
        }
        try await server.start()
        defer { server.stop() }
        let user = RemoteUser(id: account, email: "live@example.test")
        let creds = RemoteCredentials(user: user, accessToken: "fixture", refreshToken: "fixture", expiresAt: .distantFuture)
        let client = RemoteControl(endpoints: .init(api: server.base, relay: server.base), store: MemoryRemoteCredentialStore(creds),
                                   pairStore: RemotePairStore(service: "org.example.aux.live-test.\(account)"))
        let control = LiveControl(client: client, host: host, session: "chat-1")

        await control.take()
        #expect(control.state == .on)
        let firstGen = control.sessionGeneration
        control.send(.click(CGPoint(x: 0.5, y: 0.5)))
        // Wait briefly so sendLiveInput is in flight on the fixture server.
        try await Task.sleep(for: .milliseconds(50))

        control.handBack()
        #expect(control.state == .off)
        await control.take()
        #expect(control.state == .on)
        #expect(control.sessionGeneration > firstGen)

        // Wait past the delayed stale "released" reply from session 1.
        try await Task.sleep(for: .milliseconds(350))
        #expect(control.state == .on)
        #expect(!control.windowUnavailable)
        control.handBack()
    }
}
