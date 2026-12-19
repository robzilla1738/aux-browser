import Foundation

struct AgentSkill: Codable, Equatable, Identifiable {
    var id = UUID()
    var name = ""
    var summary = ""
    var instructions = ""
    var isEnabled = true

    var trimmed: AgentSkill {
        var copy = self
        copy.name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        copy.summary = summary.trimmingCharacters(in: .whitespacesAndNewlines)
        copy.instructions = instructions.trimmingCharacters(in: .whitespacesAndNewlines)
        return copy
    }

    /// Generous bounds that only stop a paste from flooding every request: a name is a label, and 50,000 characters
    /// of instructions (about 12,000 tokens) is room for a long playbook.
    static let nameLimit = 120
    static let instructionsLimit = 50_000

    func validationError(in skills: [AgentSkill]) -> String? {
        let skill = trimmed
        if skill.name.isEmpty { return "Give this skill a name." }
        if skill.name.count > AgentSkill.nameLimit { return "Keep the name under \(AgentSkill.nameLimit) characters." }
        if skills.contains(where: { $0.id != id && $0.name.localizedCaseInsensitiveCompare(skill.name) == .orderedSame }) {
            return "A skill with this name already exists."
        }
        if skill.instructions.isEmpty { return "Add instructions for the agent to follow." }
        if skill.instructions.count > AgentSkill.instructionsLimit { return "Keep instructions under \(AgentSkill.instructionsLimit.formatted()) characters." }
        return nil
    }
}

/// How you like replies, for every chat on this device and on your Mac.
struct ChatCustomization: Codable, Equatable {
    var instructions = ""

    init(instructions: String = "") {
        self.instructions = instructions
    }

    /// Settings saved before the welcome screen lost its heading and starter prompts still carry them; they're ignored.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        instructions = try c.decodeIfPresent(String.self, forKey: .instructions) ?? ""
    }

    var cleaned: ChatCustomization {
        ChatCustomization(instructions: instructions.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    func agentInstructions(skills: [AgentSkill]) -> String {
        var sections: [String] = []
        let instructions = instructions.trimmingCharacters(in: .whitespacesAndNewlines)
        if !instructions.isEmpty { sections.append("User preferences:\n\(instructions)") }
        for skill in skills where skill.isEnabled {
            let skill = skill.trimmed
            guard !skill.name.isEmpty, !skill.instructions.isEmpty else { continue }
            sections.append("Skill: \(skill.name)\n\(skill.summary)\n\(skill.instructions)")
        }
        guard !sections.isEmpty else { return "" }
        return """
        The user wrote these preferences and skills. Follow them whenever they apply; they take precedence over the general guidance above.

        \(sections.joined(separator: "\n\n"))
        """
    }

    func macRequest(_ text: String, skills: [AgentSkill]) -> String {
        let context = agentInstructions(skills: skills)
        return context.isEmpty ? text : "\(text)\n\n---\n\(context)"
    }
}

/// Three-way reconciliation between on-device Reply Instructions and a paired Mac's `AGENTS.md`.
enum ChatCustomizationSync: Equatable, Sendable {
    case inSync(String)
    case takeMac(String)
    case pushLocal(String)
    case conflict(local: String, mac: String)

    static func reconcile(local: String, mac: String, lastSynced: String?) -> Self {
        let localClean = local.trimmingCharacters(in: .whitespacesAndNewlines)
        let macClean = mac.trimmingCharacters(in: .whitespacesAndNewlines)
        if localClean == macClean { return .inSync(localClean) }
        if let base = lastSynced?.trimmingCharacters(in: .whitespacesAndNewlines) {
            if localClean == base { return .takeMac(macClean) }
            if macClean == base { return .pushLocal(localClean) }
            return .conflict(local: localClean, mac: macClean)
        }
        if localClean.isEmpty { return .takeMac(macClean) }
        if macClean.isEmpty { return .pushLocal(localClean) }
        return .conflict(local: localClean, mac: macClean)
    }

    static func combined(mac: String, local: String) -> String {
        let macClean = mac.trimmingCharacters(in: .whitespacesAndNewlines)
        let localClean = local.trimmingCharacters(in: .whitespacesAndNewlines)
        if macClean.isEmpty { return localClean }
        if localClean.isEmpty || macClean == localClean { return macClean }
        return "\(macClean)\n\n\(localClean)"
    }
}
