// Copyright 2026 Aux Authors.
// Licensed under the Apache License, Version 2.0.
// Where the daemon's Keychain items live. The release keeps them in the data
// protection keychain under its signed access group. A development build is
// signed locally and can't carry an access group, so its items go to the login
// keychain, where their names (scoped by the development home's path) keep them
// apart from an installed Aux's.
import Foundation
import Security

enum AuxKeychainPlacement {
#if AUX_DEVELOPMENT_BUILD
    /// The account's login keychain. A development build runs with HOME set to its development home, where macOS
    /// finds no keychain, so it is named from the account's own home rather than found through HOME.
    static let loginKeychain: SecKeychain? = {
        guard let account = getpwuid(getuid()), let home = account.pointee.pw_dir else { return nil }
        var keychain: SecKeychain?
        let path = URL(fileURLWithPath: String(cString: home)).appendingPathComponent("Library/Keychains/login.keychain-db").path
        return SecKeychainOpen(path, &keychain) == errSecSuccess ? keychain : nil
    }()
#endif

    /// `query` with the keychain and access group this build keeps its items in.
    static func place(_ query: [String: Any], accessGroup: String) -> [String: Any] {
        var placed = query
#if AUX_DEVELOPMENT_BUILD
        // Accessibility classes belong to the data protection keychain.
        placed.removeValue(forKey: kSecAttrAccessible as String)
        placed[kSecUseDataProtectionKeychain as String] = false
        // Items are added to and looked up in the login keychain only.
        if let keychain = loginKeychain {
            placed[kSecUseKeychain as String] = keychain
            placed[kSecMatchSearchList as String] = [keychain]
        }
#else
        placed[kSecAttrAccessGroup as String] = accessGroup
        placed[kSecUseDataProtectionKeychain as String] = true
#endif
        return placed
    }
}
