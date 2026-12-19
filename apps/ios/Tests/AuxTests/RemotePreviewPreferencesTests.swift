import AuxRemote
import Foundation
import Testing
import UserNotifications
@testable import Aux

@MainActor
struct RemotePreviewPreferencesTests {
    @Test func aPreviewAlertWithoutItsDestinationOnScreenCanPlayABanner() async {
        let notifier = Notifier()
        let info = ["registrationId": UUID().uuidString, "noticeId": UUID().uuidString]
        let options = await notifier.presentationOptions(category: Notifier.Category.previewReady.rawValue, info: info)
        #expect(options == [.banner, .list, .sound])
    }

    @Test func aPairedPageKeepsItsOwnRedirectsFollowsSignInAndOpensDirectLinksInTheBrowser() throws {
        let preview = try #require(RemotePairedDevelopmentPreview.demo(session: "chat"))
        let origin = UUID()
        let destination = try #require(preview.destination(for: preview.localURL, origin: origin))
        let route = PairedPreviewPresentation(id: UUID(), origin: origin, account: "account", host: "mac",
                                              session: "chat", preview: preview, destination: destination)
        #expect(route.navigation(to: destination.appending(path: "next"), tapped: true) == .sameOrigin)
        let callback = try #require(URL(string: "http://localhost:5173/auth/callback?token=a%2Fb#ready"))
        let privateCallback = try #require(preview.destination(for: callback, origin: origin))
        #expect(route.navigation(to: callback, tapped: false) == .rewrite(privateCallback))
        let anotherLocalServer = try #require(URL(string: "http://localhost:8000/"))
        #expect(route.navigation(to: anotherLocalServer, tapped: true) == .refused)
        let tailnet = try #require(URL(string: "https://dev.example.ts.net:8443/app#details"))
        #expect(route.navigation(to: tailnet, tapped: true) == .browser(tailnet))
        // A sign-in redirect goes to the provider here, over the internet, and its callback comes back to the preview.
        let signIn = try #require(URL(string: "https://accounts.google.com/o/oauth2/auth?redirect_uri=http%3A%2F%2Flocalhost%3A5173%2Fauth%2Fcallback"))
        #expect(route.navigation(to: signIn, tapped: false) == .direct)
        #expect(route.navigation(to: try #require(URL(string: "http://example.com/")), tapped: false) == .refused)
        #expect(route.navigation(to: try #require(URL(string: "http://192.168.1.10/login")), tapped: false) == .direct)
        #expect(route.navigation(to: try #require(URL(string: "http://auth.local:8080/")), tapped: false) == .direct)
        let subdomain = try #require(URL(string: "http://app.localhost:5173/"))
        #expect(route.navigation(to: subdomain, tapped: false) == .rewrite(try #require(preview.destination(for: URL(string: "http://localhost:5173/")!, origin: origin))))
    }

    @Test func followsAnExplicitProjectMacAndServiceOncePerReadyEventAcrossRelaunch() throws {
        let suite = UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let selected = RemotePreviewPreferences.Key(account: "me", host: "work", project: "app", service: "web")
        let samePortOnAnotherMac = RemotePreviewPreferences.Key(account: "me", host: "personal", project: "app", service: "web")
        let prior = Date(timeIntervalSince1970: 1_000), ready = prior.addingTimeInterval(60)
        let preferences = RemotePreviewPreferences(defaults: defaults)
        preferences.setFollow(true, key: selected, ready: prior)
        #expect(!preferences.take(prior, key: selected))
        #expect(!preferences.take(ready, key: samePortOnAnotherMac))
        #expect(preferences.take(ready, key: selected))
        let reopened = RemotePreviewPreferences(defaults: defaults)
        #expect(reopened.follows(selected))
        #expect(!reopened.take(ready, key: selected))
        reopened.setFollow(false, key: selected, ready: nil)
        #expect(!reopened.follows(selected))
    }

    @Test func anAlertRouteSurvivesRelaunchOnlyForItsAccountAndIsRemovedOnSignOut() throws {
        let suite = UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let work = RemotePreviewPreferences.Key(account: "me", host: "work", project: "app", service: "paired")
        let personal = RemotePreviewPreferences.Key(account: "me", host: "personal", project: "app", service: "paired")
        let other = RemotePreviewPreferences.Key(account: "other", host: "work", project: "app", service: "paired")
        let alert = UUID(), second = UUID()
        let preferences = RemotePreviewPreferences(defaults: defaults)
        preferences.setAlert(alert, for: work)
        preferences.setAlert(second, for: other)
        let reopened = RemotePreviewPreferences(defaults: defaults)
        #expect(reopened.alert(personal) == nil)
        #expect(reopened.keyForAlert(alert, account: "me") == work)
        #expect(reopened.keyForAlert(alert, account: "other") == nil)
        reopened.clearAlerts(account: "me")
        let signedOut = RemotePreviewPreferences(defaults: defaults)
        #expect(signedOut.keyForAlert(alert, account: "me") == nil)
        #expect(signedOut.keyForAlert(second, account: "other") == other)
    }
}
