import AppKit
import Vision

/// Text read off a window's picture (`act.recognize`, protocol 6), for what an app draws without telling Accessibility (a
/// canvas, a game, a remote desktop, a PDF page). Each piece becomes a target `t1`, `t2`… with its box in window points,
/// which a pointer gesture aims at by name (`target`) and `marks` can label.
///
/// Fast recognition is the default. Accurate recognition can read smaller
/// text and may need extra time to initialize the on-device model.
enum TextTargets {
    struct Target { let text: String; let box: CGRect; let confidence: Float }
    struct Found {
        let pid: pid_t
        let windowId: CGWindowID
        let generation: Int
        let windowSize: CGSize
        let scale: Double
        let region: CGRect
        let explicitRegion: Bool
        let accurate: Bool
        let find: String?
        let contentSerial: Int?
        let mutation: Int
        var targets: [String: Target]
        var all: [Target]
    }

    enum Rematch {
        case matched(Target)
        case ambiguous([Target])
        case missing
    }

    /// The pieces of text in `image`, a picture of `region` (window points), each with its box in window points, top to
    /// bottom then left to right.
    static func recognize(_ image: CGImage, region: CGRect, accurate: Bool = false) throws -> [Target] {
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = accurate ? .accurate : .fast
        request.usesLanguageCorrection = false
        try VNImageRequestHandler(cgImage: image, options: [:]).perform([request])
        let found = (request.results ?? []).compactMap { observation -> Target? in
            guard let best = observation.topCandidates(1).first else { return nil }
            // Vision's box is normalised with a bottom-left origin.
            let box = observation.boundingBox
            let rect = CGRect(x: region.minX + box.minX * region.width, y: region.minY + (1 - box.maxY) * region.height,
                              width: box.width * region.width, height: box.height * region.height)
            return Target(text: best.string, box: rect, confidence: best.confidence)
        }
        return found.sorted { ($0.box.minY.rounded(), $0.box.minX) < ($1.box.minY.rounded(), $1.box.minX) }
    }

    /// Keeps the targets whose text holds every word of `find`, ignoring case.
    static func filter(_ targets: [Target], find: String?) -> [Target] {
        let words = (find ?? "").lowercased().split(whereSeparator: \.isWhitespace)
        guard !words.isEmpty else { return targets }
        return targets.filter { target in let text = target.text.lowercased(); return words.allSatisfy { text.contains($0) } }
    }

    /// Backing pixel-to-point scale of the display holding `bounds`.
    static func displayScale(for bounds: CGRect) -> Double {
        var display = CGMainDisplayID()
        var count: UInt32 = 0
        let center = CGRect(x: bounds.midX, y: bounds.midY, width: 1, height: 1)
        if CGGetDisplaysWithRect(center, 1, &display, &count) != .success || count == 0 {
            _ = CGGetDisplaysWithRect(bounds, 1, &display, &count)
        }
        guard let mode = CGDisplayCopyDisplayMode(display), mode.width > 0 else { return 1.0 }
        return Double(mode.pixelWidth) / Double(mode.width)
    }

    /// Pure window moves (translations) stay zero-cost with no extra OCR. Resizes, display-scale changes,
    /// PID/window changes, Aux mutations, or AX content changes trigger a refresh before clicking.
    static func needsRefresh(found: Found, pid: pid_t, windowId: CGWindowID, windowSize: CGSize,
                             scale: Double, contentSerial: Int?, mutation: Int) -> Bool {
        guard found.pid == pid, found.windowId == windowId else { return true }
        if abs(found.windowSize.width - windowSize.width) > 1 || abs(found.windowSize.height - windowSize.height) > 1 { return true }
        if abs(found.scale - scale) > 0.01 { return true }
        if found.mutation != mutation { return true }
        if let oldSerial = found.contentSerial, let newSerial = contentSerial, oldSerial != newSerial { return true }
        return false
    }

    static func normalized(_ text: String) -> String {
        text.lowercased().split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }

    /// Re-matches a previously recognised target inside a refreshed OCR result. A unique normalized text match
    /// relocates seamlessly; duplicate labels are disambiguated by surrounding row/spatial neighbor context and
    /// otherwise fail closed as `.ambiguous`.
    static func rematch(original: Target, in candidates: [Target], oldSize: CGSize, newSize: CGSize, oldAll: [Target]) -> Rematch {
        let wanted = normalized(original.text)
        let matches = candidates.filter { normalized($0.text) == wanted }
        guard !matches.isEmpty else { return .missing }
        let duplicatedBefore = oldAll.lazy.filter { normalized($0.text) == wanted }.prefix(2).count > 1
        if matches.count == 1 && !duplicatedBefore { return .matched(matches[0]) }

        func context(of target: Target, in pool: [Target]) -> (sameRow: Set<String>, nearby: Set<String>) {
            let center = CGPoint(x: target.box.midX, y: target.box.midY)
            var sameRow: Set<String> = []
            var scored: [(Double, String)] = []
            for other in pool {
                if other.box == target.box { continue }
                let label = normalized(other.text)
                if label.isEmpty || label == wanted { continue }
                let dy = abs(other.box.midY - center.y)
                let dx = other.box.midX - center.x
                let rowBand = max(16.0, max(target.box.height, other.box.height) * 0.75)
                if dy <= rowBand { sameRow.insert(label) }
                scored.append((hypot(dx, dy), label))
            }
            let nearby = Set(scored.sorted { $0.0 < $1.0 }.prefix(6).map(\.1))
            return (sameRow, nearby)
        }

        let oldContext = context(of: original, in: oldAll)
        var bestScore = 0
        var bestMatches: [Target] = []
        for candidate in matches {
            let candContext = context(of: candidate, in: candidates)
            // If one of two identical actions disappeared, a nearby label
            // alone cannot identify the surviving row.
            if duplicatedBefore && !oldContext.sameRow.isEmpty && oldContext.sameRow.isDisjoint(with: candContext.sameRow) { continue }
            let score = 2 * oldContext.sameRow.intersection(candContext.sameRow).count
                + oldContext.nearby.intersection(candContext.nearby).count
            if score > bestScore {
                bestScore = score
                bestMatches = [candidate]
            } else if score == bestScore, score > 0 {
                bestMatches.append(candidate)
            }
        }
        if bestScore > 0, bestMatches.count == 1 {
            return .matched(bestMatches[0])
        }
        return .ambiguous(matches)
    }

    // An implicit refresh must never give another label a ref already sent
    // to the caller. Preserve unambiguous labels and the resolved control.
    static func refreshedNames(previous: [String: Target], shown: [Target], requested: String,
                               resolution: Rematch, next: inout Int) -> [(name: String, target: Target)] {
        let old = Dictionary(grouping: previous, by: { normalized($0.value.text) })
        let counts = Dictionary(grouping: shown, by: { normalized($0.text) })
        var assigned = false
        return shown.map { target in
            let label = normalized(target.text)
            if !assigned, case .matched(let resolved) = resolution, target.box == resolved.box && target.text == resolved.text {
                assigned = true
                return (requested, target)
            }
            if counts[label]?.count == 1, let prior = old[label], prior.count == 1, prior[0].key != requested {
                return (prior[0].key, target)
            }
            next += 1
            return ("t\(next)", target)
        }
    }

    static func formatTarget(name: String?, target: Target) -> String {
        let prefix = name.map { "[\($0)] " } ?? ""
        return "\(prefix)\"\(target.text)\" @\(Int(target.box.minX.rounded())),\(Int(target.box.minY.rounded())) \(Int(target.box.width.rounded()))×\(Int(target.box.height.rounded()))"
    }
}

extension Actuator {
    /// Reads the text a window shows off its picture (`act.recognize`): `{targets: [{target, text, frame, confidence}]}`,
    /// frames in window points. The targets replace the window's earlier ones.
    func recognize(_ command: JSON) throws -> JSON {
        guard let windowId = (command["windowId"] as? NSNumber)?.uint32Value, let pid = (command["pid"] as? NSNumber)?.int32Value,
              let bundleId = command["bundleId"] as? String else { throw HelperError.usage("act.recognize requires windowId, pid and bundleId") }
        _ = try Self.scopedApp(pid: pid, bundleId: bundleId)
        guard Permission.screenRecording.granted else { ComputerUseAccess.ask(for: .screenRecording); throw WindowCapture.required }
        guard let bounds = AXActions.windowBounds(windowId, pid: pid) else { throw HelperError(code: "stale-target", message: "The window was closed. Take a new snapshot.") }
        let explicitRegion = command["region"] != nil
        let region = try CapturedFrame.region(command["region"] as? [Double], in: bounds)
        let contentSerial = ChangeWatch.shared.contentSerial(pid: pid)
        let mutation = locked { mutations[pid] ?? 0 }
        // At the window's own pixels: small text reads better sharp.
        let image = try WindowCapture.grab(windowId: windowId, pid: pid, edge: WindowCapture.maxEdge, region: explicitRegion ? region : nil)
        let accurate = command["level"] as? String == "accurate"
        // The accurate recogniser's first use compiles its model: progress keeps the request alive meanwhile.
        let requestId = command["id"] as? String ?? ""
        let beat = DispatchSource.makeTimerSource(queue: .global())
        beat.schedule(deadline: .now() + 1, repeating: 1)
        beat.setEventHandler { Output.send("progress", ["id": requestId, "recognising": true]) }
        beat.resume()
        defer { beat.cancel() }
        let all = try TextTargets.recognize(image, region: region, accurate: accurate)
        let find = command["find"] as? String
        let shown = TextTargets.filter(all, find: find)
        let first = locked { let prior = nextTextTarget; nextTextTarget += shown.count; return prior }
        var targets: [String: TextTargets.Target] = [:], entries: [JSON] = []
        for (index, target) in shown.enumerated() {
            let name = "t\(first + index + 1)"
            targets[name] = target
            entries.append(["target": name, "text": target.text, "confidence": Double(target.confidence),
                            "frame": [target.box.minX, target.box.minY, target.box.width, target.box.height].map { ($0 * 10).rounded() / 10 }])
        }
        let key = WindowScope(session: command["sessionScope"] as? String ?? "", window: windowId)
        let scale = TextTargets.displayScale(for: bounds)
        locked {
            recognizeGeneration += 1
            textTargets[key] = TextTargets.Found(
                pid: pid, windowId: windowId, generation: recognizeGeneration,
                windowSize: bounds.size, scale: scale, region: region,
                explicitRegion: explicitRegion, accurate: accurate, find: find,
                contentSerial: contentSerial, mutation: mutation,
                targets: targets, all: all
            )
        }
        return ["windowId": Int(windowId), "level": accurate ? "accurate" : "fast", "targets": entries, "recognised": all.count, "region": [region.minX, region.minY, region.width, region.height]]
    }

    /// Resolves a recognised text target `tN` for `act.pointer`. Pure window moves use the cached box with zero
    /// extra OCR; layout/scale/content changes re-recognise, refresh `textTargets`, and either relocate uniquely or
    /// fail closed with `stale-target` (`ocr-ambiguous` / `ocr-missing`).
    func resolveTextTarget(_ targetName: String, session: String, windowId: CGWindowID, pid: pid_t, frame: CGRect, requestId: String) throws -> TextTargets.Target {
        let key = WindowScope(session: session, window: windowId)
        guard let found = locked({ textTargets[key] }), let original = found.targets[targetName] else {
            throw HelperError(code: "not-found", message: "\(targetName) is not a text Aux recognised in this window. Recognise the window's text again.")
        }
        let scale = TextTargets.displayScale(for: frame)
        let contentSerial = ChangeWatch.shared.contentSerial(pid: pid)
        let mutation = locked { mutations[pid] ?? 0 }
        if !TextTargets.needsRefresh(found: found, pid: pid, windowId: windowId, windowSize: frame.size, scale: scale, contentSerial: contentSerial, mutation: mutation) {
            return original
        }
        guard found.pid == pid else {
            throw HelperError(code: "stale-target", message: "Another app owns this window. Recognise its text again.")
        }
        guard Permission.screenRecording.granted else { throw WindowCapture.required }
        let windowRect = CGRect(origin: .zero, size: frame.size)
        let refreshRegion = found.explicitRegion ? found.region.intersection(windowRect) : windowRect
        guard !refreshRegion.isNull, refreshRegion.width >= 1, refreshRegion.height >= 1 else {
            throw HelperError(code: "stale-target", message: "Recognised text \"\(original.text)\" is outside the resized window. Recognise the window's text again.", reason: "ocr-missing")
        }
        let image = try WindowCapture.grab(windowId: windowId, pid: pid, edge: WindowCapture.maxEdge, region: found.explicitRegion ? refreshRegion : nil)
        let beat = DispatchSource.makeTimerSource(queue: .global())
        beat.schedule(deadline: .now() + 1, repeating: 1)
        beat.setEventHandler { Output.send("progress", ["id": requestId, "recognising": true]) }
        beat.resume()
        defer { beat.cancel() }
        let newAll = try TextTargets.recognize(image, region: refreshRegion, accurate: found.accurate)
        let newShown = TextTargets.filter(newAll, find: found.find)
        try checkCancelled(requestId)
        let resolution = TextTargets.rematch(original: original, in: newAll, oldSize: found.windowSize, newSize: frame.size, oldAll: found.all)
        let orderedNames = try locked {
            guard textTargets[key]?.generation == found.generation else {
                throw HelperError(code: "stale-target", message: "The text was recognised again. Use the newest targets.")
            }
            let ordered = TextTargets.refreshedNames(previous: found.targets, shown: newShown, requested: targetName,
                                                       resolution: resolution, next: &nextTextTarget)
            let newTargets = Dictionary(uniqueKeysWithValues: ordered.map { ($0.name, $0.target) })
            recognizeGeneration += 1
            textTargets[key] = TextTargets.Found(
                pid: pid, windowId: windowId, generation: recognizeGeneration,
                windowSize: frame.size, scale: scale, region: refreshRegion,
                explicitRegion: found.explicitRegion, accurate: found.accurate, find: found.find,
                contentSerial: contentSerial, mutation: mutation,
                targets: newTargets, all: newAll
            )
            return ordered
        }
        switch resolution {
        case .matched(let relocated):
            return relocated
        case .ambiguous(let matches):
            let formatted = matches.map { match in
                let name = orderedNames.first { $0.target.box == match.box && $0.target.text == match.text }?.name
                return TextTargets.formatTarget(name: name, target: match)
            }.joined(separator: ", ")
            throw HelperError(code: "stale-target", message: "Multiple \"\(original.text)\" targets match after the window changed: \(formatted). Choose one of the refreshed targets.", reason: "ocr-ambiguous")
        case .missing:
            throw HelperError(code: "stale-target", message: "Recognised text \"\(original.text)\" is no longer visible after the window changed. Recognise the window's text again.", reason: "ocr-missing")
        }
    }
}

/// Whether input changed what a window shows (`verdict`, protocol 6): a small picture before and after, compared cell by
/// cell, so a gesture on a canvas that Accessibility can't see still says whether it landed.
enum Verdict {
    struct Sample { let pixels: [UInt8]; let width: Int; let height: Int }
    static let side = 96, tolerance: UInt8 = 10

    /// Never without Screen Recording: the input it judges needs none, and a capture then is what makes macOS ask.
    /// When `reuseStream` is true (pre-action baseline), reuses an active WindowStream buffer in <1 ms instead of
    /// paying a cold `SCScreenshotManager.captureImage()` round trip.
    static func sample(_ windowId: CGWindowID, pid: pid_t, allowed: Bool = Permission.screenRecording.granted, reuseStream: Bool = false) throws -> Sample {
        guard allowed else { throw WindowCapture.required }
        if reuseStream, let frame = WindowStreams.shared.stream(for: windowId, pid: pid).frame(of: windowId),
           let live = WindowStream.image(from: frame.buffer, corner: 0) {
            return sample(live.image)
        }
        return sample(try WindowCapture.grab(windowId: windowId, pid: pid, edge: WindowCapture.minEdge))
    }

    /// The picture as `side` × `side` grey levels.
    static func sample(_ image: CGImage) -> Sample {
        var pixels = [UInt8](repeating: 0, count: side * side)
        pixels.withUnsafeMutableBytes { buffer in
            guard let context = CGContext(data: buffer.baseAddress, width: side, height: side, bitsPerComponent: 8, bytesPerRow: side,
                                          space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue) else { return }
            context.interpolationQuality = .medium
            context.draw(image, in: CGRect(x: 0, y: 0, width: side, height: side))
        }
        return Sample(pixels: pixels, width: side, height: side)
    }

    /// `{changed, changedFraction, box?}`: how much of the picture changed, and where (a box in fractions of the window,
    /// top-left origin). Pure, so it is unit-tested.
    static func compare(_ before: Sample, _ after: Sample?) -> JSON {
        guard let after, after.pixels.count == before.pixels.count else { return ["changed": NSNull(), "unknown": true] }
        var count = 0, minX = Int.max, minY = Int.max, maxX = -1, maxY = -1
        for index in before.pixels.indices {
            let a = before.pixels[index], b = after.pixels[index]
            guard (a > b ? a - b : b - a) > tolerance else { continue }
            count += 1
            // A bitmap context's first row in memory is the picture's top.
            let x = index % before.width, y = index / before.width
            minX = min(minX, x); maxX = max(maxX, x); minY = min(minY, y); maxY = max(maxY, y)
        }
        var result: JSON = ["changed": count > 0, "changedFraction": Double(count) / Double(before.pixels.count)]
        if count > 0 {
            let w = Double(before.width), h = Double(before.height)
            result["box"] = [Double(minX) / w, Double(minY) / h, Double(maxX - minX + 1) / w, Double(maxY - minY + 1) / h]
        }
        return result
    }
}
