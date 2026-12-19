import Foundation

/// Where you left each chat, so it opens there again: the message that was at the top of the screen, or nothing when
/// you were at its end. Kept on this device for the chats opened most lately.
enum ChatReadPlaces {
    private static let key = "chat.readPlaces"
    /// How many chats' places are kept; older ones open at their end.
    private static let kept = 200

    static func place(in chat: String?) -> String? {
        guard let chat else { return nil }
        return entries.first { $0.first == chat }?.last
    }

    static func remember(_ message: String?, in chat: String) {
        var list = entries.filter { $0.first != chat }
        if let message { list.insert([chat, message], at: 0) }
        UserDefaults.standard.set(Array(list.prefix(kept)), forKey: key)
    }

    private static var entries: [[String]] {
        (UserDefaults.standard.array(forKey: key) as? [[String]]) ?? []
    }
}
