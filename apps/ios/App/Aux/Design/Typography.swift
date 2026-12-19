import SwiftUI

/// The app's nine text styles, in Geist as on the desktop. Each scales with Dynamic Type from its system style, so every
/// screen grows to the accessibility sizes together. Use these by name; a screen that needs another size is a new style
/// here, never a one-off.
enum AuxFont {
    /// A screen's own title: Code, a project, onboarding, an empty state's headline.
    static let display = Font.custom("Geist-SemiBold", size: 30, relativeTo: .largeTitle)
    /// A card's or sheet section's title; a Markdown heading.
    static let title = Font.custom("Geist-SemiBold", size: 20, relativeTo: .title3)
    /// A strong line above body text: a card's question, an empty list's first line.
    static let headline = Font.custom("Geist-SemiBold", size: 17, relativeTo: .headline)
    /// What people read and type: messages, replies, fields.
    static let body = Font.custom("Geist-Regular", size: 17, relativeTo: .body)
    /// A row's title, a button's word, a menu's choice.
    static let row = Font.custom("Geist-Medium", size: 15, relativeTo: .subheadline)
    /// Secondary paragraphs: notices, explanations, a step's words.
    static let callout = Font.custom("Geist-Regular", size: 15, relativeTo: .callout)
    /// A row's second line, a time, a status, a section's heading.
    static let meta = Font.custom("Geist-Medium", size: 13, relativeTo: .footnote)
    /// Badges and the smallest labels.
    static let label = Font.custom("Geist-Medium", size: 11, relativeTo: .caption2)
    /// Commands, paths, code and diffs.
    static let code = Font.custom("GeistMono-Regular", size: 14, relativeTo: .callout)

    static func uiFont(_ name: String, size: CGFloat, style: UIFont.TextStyle) -> UIFont {
        let font = UIFont(name: name, size: size) ?? .systemFont(ofSize: size)
        return UIFontMetrics(forTextStyle: style).scaledFont(for: font)
    }
}

extension View {
    /// Display type sits tight, like desktop's headings.
    func displayTracking() -> some View { tracking(-0.6) }
}
