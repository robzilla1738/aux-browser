import AppKit
import CoreVideo
import ScreenCaptureKit

/// Share a stream among people watching the same window and release it when its viewers leave.
final class WindowStreams: @unchecked Sendable {
    static let shared = WindowStreams()
    private struct Target: Hashable { let window: CGWindowID; let pid: pid_t }
    private struct Entry { let stream: WindowStream; var deadline: DispatchTime }
    private let lock = NSLock()
    private let timer = DispatchSource.makeTimerSource(queue: DispatchQueue(label: "dev.aux.computer-use.stream-idle"))
    private let idle: DispatchTimeInterval = .seconds(3)
    private var streams: [Target: Entry] = [:]

    private init() {
        timer.setEventHandler { [weak self] in self?.expire() }
        timer.schedule(deadline: .distantFuture)
        timer.resume()
    }

    func stream(for window: CGWindowID, pid: pid_t) -> WindowStream {
        let target = Target(window: window, pid: pid)
        return lock.withLock {
            let stream = streams[target]?.stream ?? WindowStream()
            streams[target] = Entry(stream: stream, deadline: .now() + idle)
            scheduleExpiry()
            return stream
        }
    }

    func stop() {
        let old = lock.withLock {
            let old = streams.values.map(\.stream)
            streams.removeAll()
            scheduleExpiry()
            return old
        }
        old.forEach { $0.stop() }
    }

    private func expire() {
        let old = lock.withLock {
            let now = DispatchTime.now()
            let expired = streams.filter { $0.value.deadline <= now }.keys
            let old = expired.compactMap { streams.removeValue(forKey: $0)?.stream }
            scheduleExpiry()
            return old
        }
        old.forEach { $0.stop() }
    }

    private func scheduleExpiry() {
        timer.schedule(deadline: streams.values.map(\.deadline).min() ?? .distantFuture, leeway: .milliseconds(100))
    }
}

/// A live ScreenCaptureKit stream. The OS shows its sharing indicator while the stream runs.
final class WindowStream: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    static let framesPerSecond: Int32 = 8

    private let lock = NSLock()
    private let frames = DispatchQueue(label: "dev.aux.computer-use.stream")
    private var stream: SCStream?
    private var target: CGWindowID = 0, size = CGSize.zero, scale: CGFloat = 0, captureEdge = 0, generation = 0
    private var latest: CVPixelBuffer?, serial = 0
    // The actuator's serial queue is the only reader or writer of the encoded result.
    var sentFrame: WindowCapture.StreamFrame?

    /// The newest frame of `window` and its number, once the stream has one.
    func frame(of window: CGWindowID) -> (buffer: CVPixelBuffer, serial: Int)? {
        lock.withLock { target == window ? latest.map { ($0, serial) } : nil }
    }

    /// Whether a stream made for a window of `size` on a display of `scale` pixels a point still fits the
    /// window as it is now. A stream is a fixed number of pixels: once the user resizes the window, or
    /// drags it to a sharper or coarser display, its frames have the old shape or the old sharpness.
    static func fits(size: CGSize, scale: CGFloat, edge: Int, now: CGSize, nowScale: CGFloat, nowEdge: Int) -> Bool {
        abs(size.width - now.width) < 2 && abs(size.height - now.height) < 2 && scale == nowScale && edge == nowEdge
    }

    /// Pixels a point on the display the window's centre is on (1 where that can't be told).
    static func displayScale(at bounds: CGRect) -> CGFloat {
        var display: CGDirectDisplayID = 0, count: UInt32 = 0
        guard CGGetDisplaysWithPoint(CGPoint(x: bounds.midX, y: bounds.midY), 1, &display, &count) == .success, count > 0,
              let mode = CGDisplayCopyDisplayMode(display), mode.width > 0 else { return 1 }
        return CGFloat(mode.pixelWidth) / CGFloat(mode.width)
    }

    /// Starts streaming `window`, replacing any other stream; nothing when it already streams the window
    /// as it is now (`fits`). Every capture asks, so a resized window is streamed anew from the next one,
    /// and until the new stream has a frame the capture takes a single picture: no frame of the old shape
    /// is ever answered for the new one.
    func start(window: CGWindowID, pid: pid_t, edge: Int) {
        guard let bounds = AXActions.windowBounds(window, pid: pid) else { return }
        let nowScale = Self.displayScale(at: bounds)
        let plan: (mine: Int, old: SCStream?)? = lock.withLock {
            if target == window && Self.fits(size: size, scale: scale, edge: captureEdge, now: bounds.size, nowScale: nowScale, nowEdge: edge) { return nil }
            generation += 1
            target = window; size = bounds.size; scale = nowScale; captureEdge = edge; latest = nil
            // Taken out here, so a frame the old stream still delivers is not kept as this window's newest.
            let old = stream
            stream = nil
            return (generation, old)
        }
        guard let plan else { return }
        let mine = plan.mine
        Task.detached { [self] in
            if let old = plan.old { try? await old.stopCapture() }
            do {
                let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
                guard let found = content.windows.first(where: { $0.windowID == window }), found.owningApplication?.processID == pid else { return forget(mine) }
                let configuration = SCStreamConfiguration(), filter = SCContentFilter(desktopIndependentWindow: found)
                let pixels = WindowCapture.size(window: found.frame.size, edge: edge, native: CGFloat(filter.pointPixelScale))
                configuration.width = pixels.width
                configuration.height = pixels.height
                configuration.scalesToFit = true
                configuration.showsCursor = false
                configuration.ignoreShadowsSingleWindow = true
                // What the window doesn't draw (outside its rounded corners) stays clear, so it can be measured.
                configuration.backgroundColor = .clear
                configuration.pixelFormat = kCVPixelFormatType_32BGRA
                configuration.minimumFrameInterval = CMTime(value: 1, timescale: Self.framesPerSecond)
                configuration.queueDepth = 3
                let made = SCStream(filter: filter, configuration: configuration, delegate: self)
                try made.addStreamOutput(self, type: .screen, sampleHandlerQueue: frames)
                // Only the current stream's frames are kept; another start or a stop may have come first.
                let wanted = lock.withLock { () -> Bool in
                    guard generation == mine else { return false }
                    stream = made
                    return true
                }
                guard wanted else { return }
                try await made.startCapture()
                if lock.withLock({ generation != mine }) { try? await made.stopCapture() }
            } catch {
                Output.log("window stream did not start: \(error.localizedDescription)")
                forget(mine)
            }
        }
    }

    func stop() {
        let running = lock.withLock {
            generation += 1; target = 0; size = .zero; scale = 0; latest = nil
            let running = stream
            stream = nil
            return running
        }
        if let running { Task.detached { try? await running.stopCapture() } }
    }

    private func forget(_ mine: Int) {
        lock.withLock { if generation == mine { stream = nil; target = 0; size = .zero; scale = 0; latest = nil } }
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, sampleBuffer.isValid, let buffer = sampleBuffer.imageBuffer,
              let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let raw = attachments.first?[.status] as? Int, SCFrameStatus(rawValue: raw) == .complete else { return }
        // A frame whose dirty rectangle list is empty paints nothing the last one didn't: the stream
        // still ticks at its cadence while a window is idle, and counting those frames as new would have
        // every live-view poll copy megabytes and encode a JPEG of a picture it already answered. The
        // newest frame stays what it was and the serial doesn't move, so the poll answers `unchanged`
        // without touching the pixels. A stream's first frame is always kept, and a missing or
        // unreadable list counts as dirty.
        if let rects = attachments.first?[.dirtyRects] as? [Any], rects.isEmpty {
            let hasFrame = lock.withLock { self.stream === stream && latest != nil }
            if hasFrame { return }
        }
        lock.withLock { if self.stream === stream { latest = buffer; serial += 1 } }
    }

    /// A frame's pixels as an image, without copying them: the provider reads the pixel buffer it was
    /// made from, which stays locked and retained until the image is released — a few milliseconds, the
    /// length of one encode, so the stream's other queued buffers keep flowing. (CoreImage would start
    /// Metal, which the helper's sandbox refuses: it aborted the helper at its first snapshot on 544
    /// and 545.) Also how far the window's rounded corner reaches into it (WindowCapture.corner).
    static func image(from buffer: CVPixelBuffer, corner cached: Int? = nil) -> (image: CGImage, corner: Int)? {
        guard CVPixelBufferGetPixelFormatType(buffer) == kCVPixelFormatType_32BGRA,
              CVPixelBufferLockBaseAddress(buffer, .readOnly) == kCVReturnSuccess else { return nil }
        let width = CVPixelBufferGetWidth(buffer), height = CVPixelBufferGetHeight(buffer), rowBytes = CVPixelBufferGetBytesPerRow(buffer)
        guard width > 0, height > 0, let base = CVPixelBufferGetBaseAddress(buffer) else {
            CVPixelBufferUnlockBaseAddress(buffer, .readOnly)
            return nil
        }
        // BGRA: a pixel's alpha is its fourth byte. A corner not already measured is measured here, while
        // the pixels are locked.
        let pixels = base.assumingMemoryBound(to: UInt8.self)
        let corner = cached ?? WindowCapture.corner(width: width, height: height) { x, y in pixels[y * rowBytes + x * 4 + 3] }
        let retained = Unmanaged.passRetained(buffer).toOpaque()
        guard let provider = CGDataProvider(dataInfo: retained, data: base, size: rowBytes * height, releaseData: { info, _, _ in
            guard let info else { return }
            let pixelBuffer = Unmanaged<CVPixelBuffer>.fromOpaque(info).takeRetainedValue()
            CVPixelBufferUnlockBaseAddress(pixelBuffer, .readOnly)
        }) else {
            CVPixelBufferUnlockBaseAddress(buffer, .readOnly)
            Unmanaged<CVPixelBuffer>.fromOpaque(retained).release()
            return nil
        }
        return CGImage(width: width, height: height, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: rowBytes,
                       space: CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB(),
                       bitmapInfo: CGBitmapInfo(rawValue: CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.noneSkipFirst.rawValue),
                       provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent).map { ($0, corner) }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        Output.log("window stream stopped: \(error.localizedDescription)")
        lock.withLock { if self.stream === stream { self.stream = nil; target = 0; size = .zero; scale = 0; latest = nil } }
    }
}
