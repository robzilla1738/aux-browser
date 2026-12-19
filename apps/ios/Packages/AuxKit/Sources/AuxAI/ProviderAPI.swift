import CryptoKit
import Foundation

extension AIProviderKind {
    var baseURL: URL? {
        switch self {
        case .onDevice: nil
        case .anthropic: URL(string: "https://api.anthropic.com/v1")
        case .openAI: URL(string: "https://api.openai.com/v1")
        case .gemini: URL(string: "https://generativelanguage.googleapis.com/v1beta/openai")
        case .xai: URL(string: "https://api.x.ai/v1")
        case .openRouter: URL(string: "https://openrouter.ai/api/v1")
        case .aiGateway: URL(string: "https://ai-gateway.vercel.sh/v1")
        case .customOpenAI, .customAnthropic: CustomEndpointStore.baseURL(for: self)
        }
    }

    var isAnthropicProtocol: Bool { self == .anthropic || self == .customAnthropic }
}

/// Internal wrapper carrying an HTTP `Retry-After` interval without changing the public `AIError.http` shape.
struct RetriableHTTPError: Error {
    let error: AIError
    let retryAfter: TimeInterval?
}

/// Request building and response parsing for the HTTP providers.
enum ProviderAPI {
    static let anthropicVersion = "2023-06-01"
    /// A reply's budget for a model neither its catalog nor its maker states a limit for. A provider that allows less
    /// says so, and the request is made again at its number (`allowedOutput(in:)`).
    static let defaultOutputLimit = 65_536

    /// The most `model` may write in one reply: the provider's catalog first (`ModelLimitsStore`), then the maker's
    /// published numbers, then the default. Anthropic and the resellers need a number; sending the model's own maximum
    /// means a long answer or a long think is never cut off by Aux.
    static func outputLimit(for model: String, provider: AIProviderKind? = nil) -> Int {
        if let stated = ModelLimitsStore.limits(for: model, provider: provider)?.maxOutput, stated > 0 { return stated }
        let id = model.lowercased()
        guard id.contains("claude") else { return defaultOutputLimit }
        if id.contains("opus-4-6") || id.contains("opus-4.6") { return 128_000 }
        if id.contains("claude-3-7") || id.contains("claude-3.7") { return 64_000 }
        if id.contains("claude-3") { return 8_192 }
        if id.contains("opus-4-1") || id.contains("opus-4.1") || id.range(of: #"opus-4(-0|-2025|$|[^.\-0-9])"#, options: .regularExpression) != nil { return 32_000 }
        return 64_000
    }

    /// The output budget a provider says it allows, from its refusal: Anthropic's "max_tokens: 64000 > 32000, which
    /// is the maximum allowed", or OpenRouter's "You requested up to 64000 tokens, but can only afford 9000".
    static func allowedOutput(in message: String) -> Int? {
        // "input length and `max_tokens` exceed context limit: 150000 + 64000 > 200000": the room left after the input.
        if let match = message.range(of: #"(\d+) \+ (\d+) > (\d+)"#, options: .regularExpression) {
            let numbers = message[match].split { !$0.isNumber }.compactMap { Int($0) }
            if numbers.count == 3, numbers[2] - numbers[0] >= 1_024 { return numbers[2] - numbers[0] }
        }
        let patterns = [#"> ?(\d+), which is the maximum"#, #"can only afford (\d+)"#, #"maximum (?:allowed )?(?:output tokens|max_tokens)[^\d]{0,40}(\d+)"#]
        for pattern in patterns {
            guard let match = message.range(of: pattern, options: .regularExpression) else { continue }
            let digits = message[match].split { !$0.isNumber }.last.flatMap { Int($0) }
            if let digits, digits >= 256 { return digits }
        }
        return nil
    }

    /// How many tokens `model` reads at once: the provider's catalog first, then the maker's published window, then
    /// 128K, which every current cloud chat model meets. Apple's on-device model reads 4K.
    static func contextWindow(for model: String, provider: AIProviderKind? = nil) -> Int {
        if let stated = ModelLimitsStore.limits(for: model, provider: provider)?.contextWindow, stated > 0 { return stated }
        if model == AIModelChoice.onDevice.modelID { return 4_096 }
        let id = model.lowercased()
        if id.contains("gemini") || id.contains("gpt-4.1") || id.contains("llama-4") { return 1_000_000 }
        if id.contains("claude") && (id.contains("4-6") || id.contains("4.6") || id.contains("4-5") || id.contains("4.5") || id.contains("claude-5")) { return 1_000_000 }
        if id.contains("gpt-5") { return 400_000 }
        if id.contains("grok-4") { return 256_000 }
        if id.contains("claude") || id.contains("o3") || id.contains("o4") || id.contains("o1") { return 200_000 }
        return 128_000
    }

    /// The bytes of conversation a chat with `model` keeps: its window, less room for the reply (a quarter of the
    /// window at most) and up to 16K tokens for instructions, tools and pages, at 3 UTF-8 bytes a token: about right for
    /// CJK text, generous for English.
    public static func contextBudget(for model: String, provider: AIProviderKind? = nil) -> Int {
        let window = contextWindow(for: model, provider: provider)
        // Room for the reply, and for instructions, tools and pages: 16K tokens, or a quarter of a small window.
        let reserve = min(outputLimit(for: model, provider: provider), window / 4) + min(16_000, window / 4)
        let budget = max(window - reserve, window / 2) * 3
        // Keep the 240,000-byte baseline for standard 128K+ cloud windows; smaller models scale with their real window.
        return window >= 128_000 ? max(budget, 240_000) : max(budget, 1)
    }

    /// Characters of one page a chat with `model` gets: a quarter of what the conversation keeps, rising to all of it
    /// for 4K windows where the page is the turn, monotonically across every window size.
    public static func pageBudget(for model: String, provider: AIProviderKind? = nil) -> Int {
        let budget = contextBudget(for: model, provider: provider)
        return min(budget, max(budget / 4, 6_144))
    }
    /// Characters of a selection: an eighth of what the conversation keeps, up to half of a small window's.
    public static func selectionBudget(for model: String, provider: AIProviderKind? = nil) -> Int {
        let budget = contextBudget(for: model, provider: provider)
        return min(budget / 2, max(budget / 8, 3_072))
    }
    /// What a Mac chat takes in one message (the Mac's own selection limit); the Mac's model fits it to its window.
    public static let macMessageCharacters = 400_000

    /// OpenAI models that answer through the Responses API: GPT-6, pro, Codex and deep research models.
    static func usesResponses(_ provider: AIProviderKind, model: String) -> Bool {
        guard provider == .openAI else { return false }
        let id = model.lowercased()
        return id.hasPrefix("gpt-6") || id.contains("-pro") || id.contains("codex") || id.contains("deep-research")
    }

    enum StreamFormat { case anthropic, openAICompatible, openAIResponses }

    static func format(for provider: AIProviderKind, model: String) -> StreamFormat {
        provider.isAnthropicProtocol ? .anthropic : usesResponses(provider, model: model) ? .openAIResponses : .openAICompatible
    }
    enum Step: Equatable { case proceed, stop }

    static func supportsAnthropicThinking(_ model: String) -> Bool {
        let id = model.lowercased()
        if id.contains("claude-3-5") || id.contains("claude-3.5") || id.contains("claude-3-opus") || id.contains("claude-3-sonnet") || id.contains("claude-3-haiku") {
            return false
        }
        return id.contains("claude")
    }

    static func supportsOpenAIReasoning(_ model: String) -> Bool {
        let id = model.lowercased()
        return id.contains("gpt-5") || id.contains("gpt-6") || id.hasPrefix("o1") || id.hasPrefix("o3") || id.hasPrefix("o4") || id.contains("/o1") || id.contains("/o3") || id.contains("/o4")
    }

    /// OpenAI models that accept `reasoning.effort = "none"` / `reasoning_effort = "none"` to disable thinking
    /// (GPT-5.1+, GPT-6+; GPT-5.0, o-series, pro, codex, and deep-research reject `"none"`).
    static func supportsOpenAINoneReasoning(_ model: String) -> Bool {
        let raw = model.lowercased()
        let id = raw.split(separator: "/").last.map(String.init) ?? raw
        guard !id.contains("codex"), !id.contains("-pro"), !id.contains("deep-research") else { return false }
        if id.hasPrefix("gpt-6") { return true }
        guard id.hasPrefix("gpt-5.") else { return false }
        let minor = id.dropFirst("gpt-5.".count).prefix(while: \.isNumber)
        return (Int(minor) ?? 0) >= 1
    }

    static func supportsGeminiThinking(_ model: String) -> Bool {
        let id = model.lowercased()
        if id.contains("gemma") || id.contains("gemini-1.") { return false }
        if id.contains("thinking") { return true }
        if id.contains("gemini-2.0") { return false }
        return id.contains("gemini")
    }

    private static func openAIReasoningEffort(_ thinking: ThinkingLevel, model: String) -> String {
        guard thinking == .max else { return thinking.openAIValue }
        let id = model.lowercased()
        if id.hasPrefix("gpt-6") || id.hasPrefix("gpt-5.6") { return "max" }
        if ["gpt-5.2", "gpt-5.3-codex", "gpt-5.4", "gpt-5.5"].contains(where: id.hasPrefix) { return "xhigh" }
        return "high"
    }

    private static func reasoningEffort(_ thinking: ThinkingLevel, provider: AIProviderKind, model: String) -> String {
        guard thinking == .max else { return thinking.openAIValue }
        let id = model.lowercased()
        let bare = id.split(separator: "/").last.map(String.init) ?? id
        switch provider {
        case .openAI:
            return openAIReasoningEffort(thinking, model: bare)
        case .openRouter:
            return "xhigh"
        case .aiGateway:
            if id.hasPrefix("google/") || id.hasPrefix("xai/") { return "high" }
            if id.hasPrefix("openai/") { return openAIReasoningEffort(thinking, model: bare) }
            return "max"
        case .customOpenAI:
            return supportsOpenAIReasoning(bare) ? openAIReasoningEffort(thinking, model: bare) : "xhigh"
        case .gemini, .xai, .onDevice, .anthropic, .customAnthropic:
            return "high"
        }
    }

    private static func hasUnthoughtAssistantInCurrentTurn(_ turns: [AITurn]) -> Bool {
        let lastUser = turns.lastIndex { turn in
            guard case .user(let text) = turn else { return false }
            return text != AIService.outdatedScreenshot && text != AIService.droppedScreenshot
        }
        let tail = lastUser.map { turns[turns.index(after: $0)...] } ?? turns[...]
        return tail.contains { turn in
            if case .assistant(_, _, let thinking) = turn { return thinking.isEmpty }
            return false
        }
    }

    // MARK: Requests

    static func streamRequest(
        provider: AIProviderKind,
        key: String,
        model: String,
        system: String,
        messages: [AIMessage],
        thinking: ThinkingLevel? = nil,
        serviceTier: String? = nil,
        responseFormat: AIResponseFormat? = nil
    ) throws -> URLRequest {
        let turns = messages.map { $0.role == .user ? AITurn.user($0.text) : AITurn.assistant($0.text) }
        return try streamRequest(
            provider: provider,
            key: key,
            model: model,
            system: system,
            turns: turns,
            tools: [],
            toolsLocked: false,
            thinking: thinking,
            serviceTier: serviceTier,
            responseFormat: responseFormat
        )
    }

    static func streamRequest(
        provider: AIProviderKind,
        key: String,
        model: String,
        system: String,
        turns: [AITurn],
        tools: [AITool],
        toolsLocked: Bool,
        conversationID: String? = nil,
        maxTokens: Int? = nil,
        thinking: ThinkingLevel? = nil,
        serviceTier: String? = nil,
        responseFormat: AIResponseFormat? = nil
    ) throws -> URLRequest {
        guard let base = provider.baseURL else { throw AIError.badResponse("\(provider.title) has no web API.") }
        let turns = normalized(turns, leadingUser: provider.isAnthropicProtocol)
        let trimmedSystem = system.trimmingCharacters(in: .whitespacesAndNewlines)
        let outputLimit = maxTokens ?? outputLimit(for: model, provider: provider)
        var body: [String: Any] = ["model": model, "stream": true]
        let path: String
        if usesResponses(provider, model: model) {
            path = "responses"
            body["store"] = false
            if !trimmedSystem.isEmpty { body["instructions"] = trimmedSystem }
            body["input"] = responsesInput(turns)
            if let conversationID {
                body["prompt_cache_key"] = SHA256.hash(data: Data(conversationID.utf8)).map { String(format: "%02x", $0) }.joined()
            }
            if let tier = serviceTier?.trimmingCharacters(in: .whitespacesAndNewlines), !tier.isEmpty {
                body["service_tier"] = tier
            }
            if let responseFormat {
                switch responseFormat {
                case .text: break
                case .jsonObject:
                    body["text"] = ["format": ["type": "json_object"]]
                case .jsonSchema(let name, let schema, let strict):
                    body["text"] = ["format": ["type": "json_schema", "name": name, "schema": schema.foundation, "strict": strict]]
                }
            }
            if let thinking {
                if thinking != .off {
                    body["reasoning"] = ["effort": openAIReasoningEffort(thinking, model: model)]
                } else if supportsOpenAINoneReasoning(model) {
                    body["reasoning"] = ["effort": "none"]
                }
            }
            if model.lowercased().contains("deep-research") {
                // Deep research reads the web itself and takes no function tools.
                body["tools"] = [["type": "web_search_preview"]]
            } else if !tools.isEmpty {
                body["tools"] = tools.map { ["type": "function", "name": $0.name, "description": $0.description, "parameters": $0.parameters.foundation] }
                if toolsLocked { body["tool_choice"] = "none" }
            }
        } else if provider.isAnthropicProtocol {
            path = "messages"
            // Never inflate max_tokens above the model's or provider's allowed cap; disable thinking if <= 1,024 tokens remain.
            if let thinking, thinking != .off,
               (provider == .customAnthropic || supportsAnthropicThinking(model)),
               !hasUnthoughtAssistantInCurrentTurn(turns),
               outputLimit > 1_024 {
                let budget = min(thinking.anthropicBudget, max(1_024, outputLimit - 1_024))
                body["thinking"] = ["type": "enabled", "budget_tokens": budget]
            }
            body["max_tokens"] = outputLimit
            var effectiveSystem = trimmedSystem
            if let responseFormat {
                switch responseFormat {
                case .text: break
                case .jsonObject:
                    let jsonRule = "Respond with a single valid JSON object and no surrounding markdown or commentary."
                    effectiveSystem = effectiveSystem.isEmpty ? jsonRule : effectiveSystem + "\n\n" + jsonRule
                case .jsonSchema(_, let schema, _):
                    body["output_config"] = ["format": ["type": "json_schema", "schema": schema.foundation]]
                }
            }
            if !effectiveSystem.isEmpty { body["system"] = effectiveSystem }
            body["messages"] = anthropicMessages(turns)
            if !tools.isEmpty {
                body["tools"] = tools.map { ["name": $0.name, "description": $0.description, "input_schema": $0.parameters.foundation] }
                if toolsLocked { body["tool_choice"] = ["type": "none"] }
            }
            cacheAgentPrefix(&body, continuing: !tools.isEmpty || conversationID != nil)
        } else {
            path = "chat/completions"
            let continuing = !tools.isEmpty || conversationID != nil
            if provider == .openAI {
                body["stream_options"] = ["include_usage": true]
                if let tier = serviceTier?.trimmingCharacters(in: .whitespacesAndNewlines), !tier.isEmpty {
                    body["service_tier"] = tier
                }
            }
            if let responseFormat {
                switch responseFormat {
                case .text: break
                case .jsonObject:
                    body["response_format"] = ["type": "json_object"]
                case .jsonSchema(let name, let schema, let strict):
                    body["response_format"] = [
                        "type": "json_schema",
                        "json_schema": ["name": name, "schema": schema.foundation, "strict": strict],
                    ]
                }
            }
            if let conversationID {
                let key = SHA256.hash(data: Data(conversationID.utf8)).map { String(format: "%02x", $0) }.joined()
                switch provider {
                case .openAI:
                    body["prompt_cache_key"] = key
                case .openRouter:
                    body["session_id"] = key
                    if model.hasPrefix("anthropic/") { body["cache_control"] = ["type": "ephemeral"] }
                case .aiGateway:
                    body["session_id"] = key
                case .onDevice, .anthropic, .gemini, .xai, .customOpenAI, .customAnthropic:
                    break
                }
            }
            if let thinking {
                switch provider {
                case .openAI:
                    if thinking != .off, supportsOpenAIReasoning(model) {
                        body["reasoning_effort"] = reasoningEffort(thinking, provider: provider, model: model)
                    } else if thinking == .off, supportsOpenAINoneReasoning(model) {
                        body["reasoning_effort"] = "none"
                    }
                case .gemini:
                    if thinking != .off, supportsGeminiThinking(model) {
                        body["reasoning_effort"] = reasoningEffort(thinking, provider: provider, model: model)
                    }
                case .openRouter:
                    body["reasoning"] = thinking == .off ? ["enabled": false] : ["effort": reasoningEffort(thinking, provider: provider, model: model)]
                case .aiGateway, .xai, .customOpenAI:
                    if thinking != .off {
                        body["reasoning_effort"] = reasoningEffort(thinking, provider: provider, model: model)
                    }
                case .onDevice, .anthropic, .customAnthropic:
                    break
                }
            }
            // Only ask Vercel AI Gateway for automatic conversation-tail caching on continuing chats/tool loops;
            // one-shot summaries cache only their shared system prompt instead of paying a write surcharge on the user prompt.
            if provider == .aiGateway, continuing { body["caching"] = "auto" }
            let cacheSystemOnly = !continuing && (provider == .aiGateway || provider == .openRouter) && model.hasPrefix("anthropic/")
            let systemTurn: [[String: Any]] = trimmedSystem.isEmpty ? [] : [[
                "role": "system",
                "content": cacheSystemOnly ? [["type": "text", "text": trimmedSystem, "cache_control": ["type": "ephemeral"]]] : trimmedSystem,
            ]]
            body["messages"] = systemTurn + chatMessages(turns)
            // Resellers reserve credit for the model's full output limit when none is given, which
            // fails outright on keys with a spending cap.
            if provider == .openRouter || provider == .aiGateway {
                body["max_tokens"] = outputLimit
            }
            if !tools.isEmpty {
                body["tools"] = tools.map { ["type": "function", "function": ["name": $0.name, "description": $0.description, "parameters": $0.parameters.foundation]] }
                if toolsLocked { body["tool_choice"] = "none" }
            }
        }
        var request = authorized(URLRequest(url: base.appending(path: path)), provider: provider, key: key)
        // Pro, deep research, and heavy-thinking turns can think for minutes before their first word.
        if path == "responses" {
            request.timeoutInterval = 900
        } else if thinking == .high || thinking == .max {
            request.timeoutInterval = 600
        }
        request.httpMethod = "POST"
        request.httpBody = try JSONSerialization.data(withJSONObject: body, options: [.sortedKeys])
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.setValue("text/event-stream", forHTTPHeaderField: "accept")
        return request
    }

    /// Chat steps resend the conversation. Anthropic can always reuse shared instructions;
    /// message checkpoints are only worth their cache-write cost when the conversation continues.
    /// Besides the moving tail, place stable checkpoints every few content blocks:
    /// cache lookup only walks twenty blocks backward, so a lone checkpoint quickly falls out of reach
    /// in a tool loop. The positions are content-derived rather than conversation-derived, which keeps
    /// them stable as later turns append.
    private static func cacheAgentPrefix(_ body: inout [String: Any], continuing: Bool) {
        let ephemeral = ["type": "ephemeral"]
        if let system = body["system"] as? String {
            body["system"] = [["type": "text", "text": system, "cache_control": ephemeral]]
        }
        guard continuing, let messages = body["messages"] as? [[String: Any]] else { return }

        var positions: [(message: Int, block: Int)] = []
        for (messageIndex, message) in messages.enumerated() {
            if message["content"] is String {
                positions.append((messageIndex, 0))
            } else if let blocks = message["content"] as? [[String: Any]] {
                for (blockIndex, block) in blocks.enumerated() {
                    let type = block["type"] as? String
                    guard type != "thinking", type != "redacted_thinking" else { continue }
                    positions.append((messageIndex, blockIndex))
                }
            }
        }
        guard let last = positions.indices.last else { return }
        var targets: Set<Int> = [last]
        let spacing = 12
        var anchor = ((last + 1) / spacing) * spacing - 1
        if anchor == last { anchor -= spacing }
        if anchor >= 0 { targets.insert(anchor) }
        if anchor - spacing >= 0 { targets.insert(anchor - spacing) }

        var edited = messages
        for target in targets {
            let position = positions[target]
            var message = edited[position.message]
            var blocks: [[String: Any]]
            if let text = message["content"] as? String {
                blocks = [["type": "text", "text": text]]
            } else {
                blocks = message["content"] as? [[String: Any]] ?? []
            }
            guard position.block < blocks.count else { continue }
            blocks[position.block]["cache_control"] = ephemeral
            message["content"] = blocks
            edited[position.message] = message
        }
        body["messages"] = edited
    }


    /// Anthropic wants alternating user and assistant messages, tool results inside a user message.
    private static func anthropicMessages(_ turns: [AITurn]) -> [[String: Any]] {
        var messages: [(role: String, blocks: [[String: Any]])] = []
        func add(_ role: String, _ blocks: [[String: Any]]) {
            if messages.last?.role == role {
                messages[messages.count - 1].blocks += blocks
            } else {
                messages.append((role, blocks))
            }
        }
        for turn in turns {
            switch turn {
            case .user(let text):
                add("user", [["type": "text", "text": text]])
            case .assistant(let text, let calls, let thinking):
                var blocks: [[String: Any]] = thinking.compactMap { block in
                    if let redacted = block.redactedData {
                        return ["type": "redacted_thinking", "data": redacted]
                    }
                    guard let text = block.thinking, let signature = block.signature, !signature.isEmpty else { return nil }
                    return ["type": "thinking", "thinking": text, "signature": signature]
                }
                if !text.isEmpty { blocks.append(["type": "text", "text": text]) }
                blocks += calls.map { ["type": "tool_use", "id": $0.id, "name": $0.name, "input": $0.input.foundation] }
                if !blocks.isEmpty { add("assistant", blocks) }
            case .tool(let callID, _, let content):
                add("user", [["type": "tool_result", "tool_use_id": callID, "content": content]])
            case .image(let data):
                add("user", [["type": "image", "source": ["type": "base64", "media_type": "image/jpeg", "data": data.base64EncodedString()]]])
            }
        }
        return messages.map { message in
            // Plain text turns stay plain strings, the simplest shape every model version takes.
            if message.blocks.count == 1, message.blocks[0]["type"] as? String == "text", let text = message.blocks[0]["text"] {
                return ["role": message.role, "content": text]
            }
            return ["role": message.role, "content": message.blocks]
        }
    }

    private static func chatMessages(_ turns: [AITurn]) -> [[String: Any]] {
        turns.map { turn -> [String: Any] in
            switch turn {
            case .user(let text):
                return ["role": "user", "content": text]
            case .assistant(let text, let calls, _):
                guard !calls.isEmpty else { return ["role": "assistant", "content": text] }
                return [
                    "role": "assistant",
                    "content": text.isEmpty ? NSNull() : text,
                    "tool_calls": calls.map { ["id": $0.id, "type": "function", "function": ["name": $0.name, "arguments": $0.arguments.isEmpty ? "{}" : $0.arguments]] },
                ]
            case .tool(let callID, let name, let content):
                return ["role": "tool", "tool_call_id": callID, "name": name, "content": content]
            case .image(let data):
                return ["role": "user", "content": [
                    ["type": "text", "text": "Screenshot of the page:"],
                    ["type": "image_url", "image_url": ["url": "data:image/jpeg;base64,\(data.base64EncodedString())"]],
                ]]
            }
        }
    }

    /// The Responses API's input items: messages, the model's own function calls, and their outputs.
    private static func responsesInput(_ turns: [AITurn]) -> [[String: Any]] {
        turns.flatMap { turn -> [[String: Any]] in
            switch turn {
            case .user(let text):
                return [["role": "user", "content": text]]
            case .assistant(let text, let calls, _):
                let message: [[String: Any]] = text.isEmpty ? [] : [["role": "assistant", "content": text]]
                return message + calls.map { ["type": "function_call", "call_id": $0.id, "name": $0.name, "arguments": $0.arguments.isEmpty ? "{}" : $0.arguments] }
            case .tool(let callID, _, let content):
                return [["type": "function_call_output", "call_id": callID, "output": content]]
            case .image(let data):
                return [["role": "user", "content": [
                    ["type": "input_text", "text": "Screenshot of the page:"],
                    ["type": "input_image", "image_url": "data:image/jpeg;base64,\(data.base64EncodedString())"],
                ]]]
            }
        }
    }

    static func modelsRequest(provider: AIProviderKind, key: String) throws -> URLRequest {
        guard let base = provider.baseURL else { throw AIError.badResponse("\(provider.title) has no web API.") }
        var url = base.appending(path: "models")
        if provider.isAnthropicProtocol { url.append(queryItems: [URLQueryItem(name: "limit", value: "1000")]) }
        var request = authorized(URLRequest(url: url), provider: provider, key: key)
        request.httpMethod = "GET"
        return request
    }

    private static func authorized(_ request: URLRequest, provider: AIProviderKind, key: String) -> URLRequest {
        var request = request
        request.timeoutInterval = 120
        if provider.isAnthropicProtocol {
            if !key.isEmpty { request.setValue(key, forHTTPHeaderField: "x-api-key") }
            request.setValue(anthropicVersion, forHTTPHeaderField: "anthropic-version")
        } else if !key.isEmpty {
            request.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization")
        }
        if provider == .openRouter {
            request.setValue("https://withaux.com", forHTTPHeaderField: "HTTP-Referer")
            request.setValue("Aux", forHTTPHeaderField: "X-Title")
        }
        return request
    }

    /// Drops empty turns and merges consecutive turns from the same speaker, which strict APIs reject.
    /// Anthropic also needs the conversation to open with the user.
    static func normalized(_ messages: [AIMessage], leadingUser: Bool) -> [AIMessage] {
        normalized(messages.map { $0.role == .user ? AITurn.user($0.text) : AITurn.assistant($0.text) }, leadingUser: leadingUser).compactMap {
            switch $0 {
            case .user(let text): AIMessage(role: .user, text: text)
            case .assistant(let text, _, _): AIMessage(role: .assistant, text: text)
            case .tool, .image: nil
            }
        }
    }

    /// Same for turns with tool use. Text-only turns are trimmed and merged; tool and image turns pass through.
    static func normalized(_ turns: [AITurn], leadingUser: Bool) -> [AITurn] {
        var result: [AITurn] = []
        for turn in turns {
            switch turn {
            case .user(let raw):
                let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !text.isEmpty else { continue }
                if case .user(let previous) = result.last {
                    result[result.count - 1] = .user(previous + "\n\n" + text)
                } else {
                    result.append(.user(text))
                }
            case .assistant(let raw, let calls, let thinking):
                let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !text.isEmpty || !calls.isEmpty || !thinking.isEmpty else { continue }
                if leadingUser, result.isEmpty { continue }
                if calls.isEmpty, thinking.isEmpty, case .assistant(let previous, let previousCalls, let previousThinking) = result.last, previousCalls.isEmpty, previousThinking.isEmpty {
                    result[result.count - 1] = .assistant(previous + "\n\n" + text)
                } else {
                    result.append(.assistant(text, calls: calls, thinking: thinking))
                }
            case .tool, .image:
                result.append(turn)
            }
        }
        return result
    }
    // MARK: Responses

    static func parseRetryAfter(from response: HTTPURLResponse, now: Date = .now) -> TimeInterval? {
        guard let raw = response.value(forHTTPHeaderField: "Retry-After")?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return nil }
        if let seconds = Double(raw), seconds.isFinite, seconds >= 0 { return min(seconds, 300) }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        for format in ["EEE, dd MMM yyyy HH:mm:ss zzz", "EEEE, dd-MMM-yy HH:mm:ss zzz", "EEE MMM d HH:mm:ss yyyy"] {
            formatter.dateFormat = format
            if let date = formatter.date(from: raw) {
                return min(max(0, date.timeIntervalSince(now)), 300)
            }
        }
        return nil
    }

    /// Returns the status code, or throws `AIError.http` (wrapped in `RetriableHTTPError` when `Retry-After` is set).
    static func ensureSuccess(_ response: URLResponse, body: URLSession.AsyncBytes) async throws -> Int {
        guard let http = response as? HTTPURLResponse else { throw AIError.badResponse("No HTTP response.") }
        guard (200..<300).contains(http.statusCode) else {
            var data = Data()
            for try await byte in body {
                data.append(byte)
                if data.count >= 65_536 { break }
            }
            let error = httpError(status: http.statusCode, body: data)
            if let retryAfter = parseRetryAfter(from: http) {
                throw RetriableHTTPError(error: error, retryAfter: retryAfter)
            }
            throw error
        }
        return http.statusCode
    }

    static func ensureSuccess(_ response: URLResponse, data: Data) throws {
        guard let http = response as? HTTPURLResponse else { throw AIError.badResponse("No HTTP response.") }
        guard (200..<300).contains(http.statusCode) else { throw httpError(status: http.statusCode, body: data) }
    }

    static func httpError(status: Int, body: Data) -> AIError {
        let fallback = HTTPURLResponse.localizedString(forStatusCode: status)
        return .http(status: status, message: errorMessage(from: body) ?? fallback.prefix(1).uppercased() + fallback.dropFirst())
    }

    /// Pulls a human message out of the error shapes providers use: `{error:{message}}`,
    /// `{error:"…"}`, `{message}`, or Gemini's `[{error:{message}}]`. Falls back to short plain text.
    static func errorMessage(from data: Data) -> String? {
        if let json = try? JSONSerialization.jsonObject(with: data), let message = errorMessage(in: json) {
            return message
        }
        let text = String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, !text.hasPrefix("<"), !text.hasPrefix("{"), !text.hasPrefix("[") else { return nil }
        return text.count > 300 ? String(text.prefix(300)) + "…" : text
    }

    private static func errorMessage(in json: Any) -> String? {
        if let array = json as? [Any] { return array.lazy.compactMap(errorMessage(in:)).first }
        guard let object = json as? [String: Any] else { return nil }
        if let error = object["error"] as? [String: Any] {
            if let message = nonEmpty(error["message"]) { return message }
            if let metadata = error["metadata"] as? [String: Any], let raw = nonEmpty(metadata["raw"]) { return raw }
        }
        if let error = nonEmpty(object["error"]) { return error }
        if let message = nonEmpty(object["message"]) { return message }
        if let detail = nonEmpty(object["detail"]) { return detail }
        return nil
    }

    private static func nonEmpty(_ value: Any?) -> String? {
        guard let string = (value as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !string.isEmpty else { return nil }
        return string
    }

    // MARK: Streams

    /// A piece of a streamed reply.
    enum Piece: Equatable {
        case text(String)
        /// A tool call begins. `index` is the provider's slot for it; `id` and `name` may come later.
        case toolStart(index: Int, id: String?, name: String?)
        case toolArguments(index: Int, String)
        /// The call's arguments are complete.
        case toolEnd(index: Int)
        case thinkingStart(index: Int, redactedData: String?)
        case thinkingDelta(index: Int, String)
        case signatureDelta(index: Int, String)
        case usage(outputTokens: Int)
    }

    /// Assembles tool calls and Anthropic thinking blocks from their streamed pieces, in the order they started.
    struct CallCollector {
        private struct Part {
            var id: String?
            var name = ""
            var arguments = ""
            let fallbackID: String
            var done = false
        }

        private struct ThinkingPart {
            var thinking = ""
            var signature = ""
            var redactedData: String?
        }

        private let closesOnNewSlot: Bool
        private var order: [Int] = []
        private var parts: [Int: Part] = [:]
        private var thinkingOrder: [Int] = []
        private var thinkingParts: [Int: ThinkingPart] = [:]

        init(closesOnNewSlot: Bool = true) {
            self.closesOnNewSlot = closesOnNewSlot
        }

        /// Adds a piece and returns the calls it completed.
        @discardableResult
        mutating func add(_ piece: Piece) -> [AIToolCall] {
            switch piece {
            case .text, .usage:
                return []
            case .toolStart(let index, let id, let name):
                let finished = open(index)
                if let id, !id.isEmpty { parts[index]?.id = id }
                if let name, !name.isEmpty, parts[index]?.name.isEmpty == true { parts[index]?.name = name }
                return finished
            case .toolArguments(let index, let text):
                let finished = open(index)
                parts[index]?.arguments += text
                return finished
            case .toolEnd(let index):
                return finish([index])
            case .thinkingStart(let index, let redactedData):
                if thinkingParts[index] == nil {
                    thinkingOrder.append(index)
                    thinkingParts[index] = ThinkingPart(redactedData: redactedData)
                } else if let redactedData {
                    thinkingParts[index]?.redactedData = redactedData
                }
                return []
            case .thinkingDelta(let index, let text):
                if thinkingParts[index] == nil {
                    thinkingOrder.append(index)
                    thinkingParts[index] = ThinkingPart()
                }
                thinkingParts[index]?.thinking += text
                return []
            case .signatureDelta(let index, let sig):
                if thinkingParts[index] == nil {
                    thinkingOrder.append(index)
                    thinkingParts[index] = ThinkingPart()
                }
                thinkingParts[index]?.signature += sig
                return []
            }
        }

        var calls: [AIToolCall] {
            order.compactMap { parts[$0].flatMap(Self.call) }
        }

        var thinkingBlocks: [AIThinkingBlock] {
            thinkingOrder.compactMap { index in
                guard let part = thinkingParts[index] else { return nil }
                if let redacted = part.redactedData { return AIThinkingBlock(redactedData: redacted) }
                guard !part.signature.isEmpty else { return nil }
                return AIThinkingBlock(thinking: part.thinking, signature: part.signature)
            }
        }

        private mutating func open(_ index: Int) -> [AIToolCall] {
            guard parts[index] == nil else { return [] }
            let finished = closesOnNewSlot ? finishComplete(order) : []
            order.append(index)
            parts[index] = Part(fallbackID: "call_\(index)_\(UUID().uuidString.prefix(8))")
            return finished
        }

        private mutating func finishComplete(_ indexes: [Int]) -> [AIToolCall] {
            indexes.compactMap { index in
                guard let part = parts[index], !part.done, Self.hasCompleteJSONObject(part.arguments) else { return nil }
                parts[index]?.done = true
                return Self.call(part)
            }
        }

        private mutating func finish(_ indexes: [Int]) -> [AIToolCall] {
            indexes.compactMap { index in
                guard let part = parts[index], !part.done else { return nil }
                parts[index]?.done = true
                return Self.call(part)
            }
        }

        private static func hasCompleteJSONObject(_ arguments: String) -> Bool {
            let trimmed = arguments.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return false }
            if case .object = JSONValue.parse(trimmed) { return true }
            return false
        }

        private static func call(_ part: Part) -> AIToolCall? {
            guard !part.name.isEmpty else { return nil }
            return AIToolCall(id: part.id.flatMap { $0.isEmpty ? nil : $0 } ?? part.fallbackID, name: part.name, arguments: part.arguments)
        }
    }

    static func handle(_ event: SSEEvent, format: StreamFormat, yield: (Piece) -> Void) throws -> Step {
        switch format {
        case .anthropic: try handleAnthropic(event, yield: yield)
        case .openAICompatible: try handleOpenAI(event, yield: yield)
        case .openAIResponses: try handleResponses(event, yield: yield)
        }
    }

    private struct ResponsesEvent: Decodable {
        struct Item: Decodable { let type: String?; let callId: String?; let name: String? }
        struct Failure: Decodable { let code: String?; let message: String? }
        struct Usage: Decodable { let outputTokens: Int? }
        struct Response: Decodable { let error: Failure?; let usage: Usage? }
        let type: String
        let delta: String?
        let outputIndex: Int?
        let item: Item?
        let response: Response?
        let code: String?
        let message: String?
    }

    private static func handleResponses(_ event: SSEEvent, yield: (Piece) -> Void) throws -> Step {
        guard let decoded = try? snakeDecoder.decode(ResponsesEvent.self, from: Data(event.data.utf8)) else { return .proceed }
        let index = decoded.outputIndex ?? 0
        switch decoded.type {
        case "response.output_text.delta":
            if let text = decoded.delta, !text.isEmpty { yield(.text(text)) }
        case "response.output_item.added":
            if decoded.item?.type == "function_call" { yield(.toolStart(index: index, id: decoded.item?.callId, name: decoded.item?.name)) }
        case "response.function_call_arguments.delta":
            if let json = decoded.delta, !json.isEmpty { yield(.toolArguments(index: index, json)) }
        case "response.output_item.done":
            if decoded.item?.type == "function_call" { yield(.toolEnd(index: index)) }
        case "response.completed", "response.incomplete":
            if let outputTokens = decoded.response?.usage?.outputTokens, outputTokens > 0 {
                yield(.usage(outputTokens: outputTokens))
            }
            return .stop
        case "response.failed":
            throw AIError.http(status: 500, message: decoded.response?.error?.message ?? "The response failed.")
        case "error":
            let status = decoded.code == "rate_limit_exceeded" ? 429 : 500
            throw AIError.http(status: status, message: decoded.message ?? decoded.code ?? "The stream stopped with an error.")
        default:
            break
        }
        return .proceed
    }

    private struct AnthropicEvent: Decodable {
        struct Delta: Decodable { let type: String?; let text: String?; let partialJson: String?; let thinking: String?; let signature: String? }
        struct Block: Decodable { let type: String?; let id: String?; let name: String?; let data: String? }
        struct Usage: Decodable { let outputTokens: Int? }
        struct Failure: Decodable { let type: String?; let message: String? }
        let type: String
        let index: Int?
        let delta: Delta?
        let contentBlock: Block?
        let usage: Usage?
        let error: Failure?
    }

    private static let snakeDecoder: JSONDecoder = {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        return decoder
    }()

    private static func handleAnthropic(_ event: SSEEvent, yield: (Piece) -> Void) throws -> Step {
        guard let decoded = try? snakeDecoder.decode(AnthropicEvent.self, from: Data(event.data.utf8)) else {
            if event.event == "error" { throw AIError.badResponse(event.data) }
            return .proceed
        }
        switch decoded.type {
        case "content_block_start":
            let index = decoded.index ?? 0
            switch decoded.contentBlock?.type {
            case "tool_use":
                yield(.toolStart(index: index, id: decoded.contentBlock?.id, name: decoded.contentBlock?.name))
            case "thinking":
                yield(.thinkingStart(index: index, redactedData: nil))
            case "redacted_thinking":
                yield(.thinkingStart(index: index, redactedData: decoded.contentBlock?.data))
            default:
                break
            }
            return .proceed
        case "content_block_delta":
            let index = decoded.index ?? 0
            switch decoded.delta?.type {
            case "text_delta":
                if let text = decoded.delta?.text, !text.isEmpty { yield(.text(text)) }
            case "input_json_delta":
                if let json = decoded.delta?.partialJson, !json.isEmpty { yield(.toolArguments(index: index, json)) }
            case "thinking_delta":
                if let thinking = decoded.delta?.thinking, !thinking.isEmpty { yield(.thinkingDelta(index: index, thinking)) }
            case "signature_delta":
                if let signature = decoded.delta?.signature, !signature.isEmpty { yield(.signatureDelta(index: index, signature)) }
            default:
                break
            }
            return .proceed
        case "content_block_stop":
            yield(.toolEnd(index: decoded.index ?? 0))
            return .proceed
        case "message_delta":
            if let outputTokens = decoded.usage?.outputTokens, outputTokens > 0 {
                yield(.usage(outputTokens: outputTokens))
            }
            return .proceed
        case "message_stop":
            return .stop
        case "error":
            let kind = decoded.error?.type ?? ""
            throw AIError.http(status: anthropicStatus(for: kind), message: decoded.error?.message ?? kind)
        default:
            return .proceed
        }
    }

    /// Anthropic reports mid-stream failures as `error` events without a status; map the type to the status it uses for the same error over HTTP.
    static func anthropicStatus(for errorType: String) -> Int {
        switch errorType {
        case "invalid_request_error": 400
        case "authentication_error": 401
        case "permission_error": 403
        case "not_found_error": 404
        case "request_too_large": 413
        case "rate_limit_error": 429
        case "overloaded_error": 529
        default: 500
        }
    }

    private struct ChatChunk: Decodable {
        struct Choice: Decodable {
            struct Delta: Decodable {
                struct ToolCall: Decodable {
                    struct Function: Decodable { let name: String?; let arguments: String? }
                    let index: Int?
                    let id: String?
                    let function: Function?
                }
                let content: String?
                let toolCalls: [ToolCall]?
            }
            let delta: Delta?
        }
        struct Failure: Decodable {
            let message: String?
            let code: Code?
        }
        /// OpenAI sends string codes, OpenRouter numeric ones.
        enum Code: Decodable {
            case number(Int), text(String)
            init(from decoder: Decoder) throws {
                let container = try decoder.singleValueContainer()
                if let number = try? container.decode(Int.self) { self = .number(number) } else { self = .text(try container.decode(String.self)) }
            }
        }
        struct Usage: Decodable {
            let completionTokens: Int?
            let outputTokens: Int?
        }
        let choices: [Choice]?
        let usage: Usage?
        let error: Failure?
    }

    private static func handleOpenAI(_ event: SSEEvent, yield: (Piece) -> Void) throws -> Step {
        let payload = event.data.trimmingCharacters(in: .whitespaces)
        if payload == "[DONE]" { return .stop }
        guard let chunk = try? snakeDecoder.decode(ChatChunk.self, from: Data(payload.utf8)) else { return .proceed }
        if let error = chunk.error {
            var status = 500
            if case .number(let code) = error.code, (400..<600).contains(code) { status = code }
            throw AIError.http(status: status, message: error.message ?? "The stream stopped with an error.")
        }
        if let outputTokens = chunk.usage?.completionTokens ?? chunk.usage?.outputTokens, outputTokens > 0 {
            yield(.usage(outputTokens: outputTokens))
        }
        let delta = chunk.choices?.first?.delta
        if let text = delta?.content, !text.isEmpty { yield(.text(text)) }
        for (position, call) in (delta?.toolCalls ?? []).enumerated() {
            // Gemini can send whole calls without an index; key those by id, or by position as a last resort.
            let index = call.index ?? call.id.map { 10_000 + abs($0.hashValue % 1_000_000) } ?? position
            if call.id != nil || call.function?.name != nil {
                yield(.toolStart(index: index, id: call.id, name: call.function?.name))
            }
            if let arguments = call.function?.arguments, !arguments.isEmpty {
                yield(.toolArguments(index: index, arguments))
            }
        }
        return .proceed
    }
}
