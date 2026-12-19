import Foundation

/// The app and its extensions receive the same value from XcodeGen. SwiftPM
/// clients use an independent development identity without a signing team.
public enum AuxIdentity {
    public static let namespace = Bundle.main.object(forInfoDictionaryKey: "AuxNamespace") as? String ?? "com.withaux.dev"
}
