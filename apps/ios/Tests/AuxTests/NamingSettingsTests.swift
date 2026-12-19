@testable import Aux
import Foundation
import Testing

struct NamingSettingsTests {
    @Test func bothNamingOptionsRequireOptInAndPersistIndependently() throws {
        var settings = try JSONDecoder().decode(AppSettings.self, from: Data(#"{"onboarded":true}"#.utf8))
        #expect(!settings.autoChatTitles)
        #expect(!settings.autoDownloadNames)
        settings.autoDownloadNames = true
        let reloaded = try JSONDecoder().decode(AppSettings.self, from: JSONEncoder().encode(settings))
        #expect(reloaded.onboarded)
        #expect(!reloaded.autoChatTitles)
        #expect(reloaded.autoDownloadNames)
    }
}
