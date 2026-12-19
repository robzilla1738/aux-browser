import Foundation

protocol AuxUtilitySystem {
    var custody: AuxOSJobCustody { get }
    func exists(_ path: String) -> Bool
    func prepare(_ directory: URL)
    func lookup(_ bundleID: String) -> URL?
    func handlers(for file: URL) -> (preferred: URL?, candidates: [URL])
    func label(for application: URL) -> String
    func icon(for application: URL, directory: URL) -> String?
    func copy(_ file: URL) -> Bool
    func open(_ file: URL, application: URL) -> String?
    func render(_ file: URL, thumbnail: URL, icon: URL) -> (thumbnail: Bool, icon: Bool)
}

final class AuxMacOSUtilityCommandCore {
    private enum Operation: String, CaseIterable {
        case preview = "generate-thumbnail"
        case applications = "list-open-apps"
        case icons = "app-icons"
        case copy = "copy-file"
        case open = "open-with"
    }

    static let commands = Set(Operation.allCases.map(\.rawValue))
    private let boundary: AuxUtilitySystem
    private static let closed = #"{"error":"Native OS utility admission is closed"}"#

    init(boundary: AuxUtilitySystem) {
        self.boundary = boundary
    }

    func closeAdmission() {
        boundary.custody.closeAdmission()
    }

    func closeAdmissionAndDrain(timeout: TimeInterval) -> AuxOSDrainResult {
        boundary.custody.closeAdmissionAndDrain(timeout: timeout)
    }

    func run(command: String, input: String) -> String? {
        guard let operation = Operation(rawValue: command) else { return nil }
        guard let job = boundary.custody.begin(.command) else { return Self.closed }
        defer { job.complete() }
        let inputObject = try? JSONSerialization.jsonObject(with: Data(input.utf8))
        let reply = execute(operation, fields: inputObject as? [String: Any] ?? [:])
        guard let data = try? JSONSerialization.data(withJSONObject: reply) else {
            return #"{"error":"JSON serialization failed"}"#
        }
        let output = String(decoding: data, as: UTF8.self)
        return boundary.custody.isAccepting ? output : Self.closed
    }

    private func execute(_ operation: Operation, fields: [String: Any]) -> [String: Any] {
        let path = fields["filePath"] as? String
        let directory = (fields["iconDirectory"] as? String).map { URL(fileURLWithPath: $0) }
        switch operation {
        case .icons:
            guard let ids = fields["bundleIds"] as? [String], let directory else {
                return ["error": "app-icons requires bundleIds and iconDirectory"]
            }
            boundary.prepare(directory)
            var icons = [String: String]()
            for id in ids {
                guard let app = boundary.lookup(id),
                      let output = boundary.icon(for: app, directory: directory) else { continue }
                icons[id] = output
            }
            return ["icons": icons]
        case .preview:
            guard let path, let icon = fields["iconOutputPath"] as? String,
                  let thumbnail = fields["thumbnailOutputPath"] as? String else {
                return ["error": "generate-thumbnail requires filePath, iconOutputPath, and thumbnailOutputPath"]
            }
            let result = boundary.render(URL(fileURLWithPath: path),
                                         thumbnail: URL(fileURLWithPath: thumbnail),
                                         icon: URL(fileURLWithPath: icon))
            return ["success": result.icon, "iconGenerated": result.icon, "thumbnailGenerated": result.thumbnail]
        case .applications, .copy, .open:
            let appPath = fields["appPath"] as? String
            if operation == .open && (path == nil || appPath == nil) {
                return ["error": "open-with requires filePath and appPath"]
            }
            guard let path else { return ["error": "\(operation.rawValue) requires filePath"] }
            guard boundary.exists(path) else { return ["error": "File not found"] }
            let file = URL(fileURLWithPath: path)
            if operation == .applications {
                return ["apps": applications(for: file, directory: directory)]
            }
            if operation == .copy {
                return boundary.copy(file) ? ["success": true] : ["error": "Failed to copy file to clipboard"]
            }
            guard let appPath, boundary.exists(appPath) else { return ["error": "Application not found"] }
            if let failure = boundary.open(file, application: URL(fileURLWithPath: appPath)) {
                return ["error": failure]
            }
            return ["success": true]
        }
    }

    private func applications(for file: URL, directory: URL?) -> [[String: Any]] {
        if let directory { boundary.prepare(directory) }
        let choices = boundary.handlers(for: file)
        let preferred = choices.preferred?.standardizedFileURL
        var candidates = choices.candidates
        if let preferred { candidates.append(preferred) }
        var seen = Set<String>()
        var rows = [(isDefault: Bool, name: String, value: [String: Any])]()
        for application in candidates {
            let path = application.standardizedFileURL.path
            guard seen.insert(path).inserted else { continue }
            let name = boundary.label(for: application)
            let isDefault = path == preferred?.path
            var row: [String: Any] = ["appName": name, "appPath": path]
            if isDefault { row["default"] = true }
            if let directory {
                row["iconPath"] = boundary.icon(for: application, directory: directory)
            }
            rows.append((isDefault, name, row))
        }
        return rows.sorted { lhs, rhs in
            if lhs.isDefault != rhs.isDefault { return lhs.isDefault }
            return lhs.name.localizedCaseInsensitiveCompare(rhs.name) == .orderedAscending
        }.map(\.value)
    }
}
