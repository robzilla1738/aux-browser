import CoreGraphics
import Foundation
import ScreenCaptureKit
import Vision

/// The image covers a region in window-local points. Moving a window preserves
/// the mapping. A resize invalidates it.
public struct FrameGeometry: Sendable {
    public let windowBounds: CGRect
    public let region: CGRect
    public let pixels: CGSize

    public init(windowBounds: CGRect, region: CGRect, pixels: CGSize) {
        self.windowBounds = windowBounds
        self.region = region
        self.pixels = pixels
    }

    public func windowPoints(_ points: [CGPoint], in bounds: CGRect) throws -> [CGPoint] {
        guard bounds.size == windowBounds.size else { throw ComputerError.staleWindow }
        guard pixels.width > 0, pixels.height > 0, pixels.width.isFinite, pixels.height.isFinite,
              region.size.width > 0, region.size.height > 0,
              CGRect(origin: .zero, size: bounds.size).contains(region),
              points.allSatisfy({ $0.x >= 0 && $0.y >= 0 && $0.x <= pixels.width && $0.y <= pixels.height })
        else { throw ComputerError.invalidArgument }
        return projectValidated(points)
    }

    /// Transform already validated image coordinates. Adapters with their own
    /// region, size and point checks can preserve their existing error semantics.
    public func projectValidated(_ points: [CGPoint]) -> [CGPoint] {
        let maxX = max(0, pixels.width - 1), maxY = max(0, pixels.height - 1)
        return points.map { point in
            let cx = min(point.x, maxX), cy = min(point.y, maxY)
            return CGPoint(x: region.minX + cx * region.width / pixels.width,
                           y: region.minY + cy * region.height / pixels.height)
        }
    }

    public static let minEdge = 320, maxEdge = 16_384

    public static func size(window: CGSize, edge: Int, native: CGFloat = 2) -> (width: Int, height: Int, scale: CGFloat) {
        guard window.width.isFinite, window.height.isFinite, window.width >= 0, window.height >= 0,
              native.isFinite else { return (1, 1, 0) }
        let scale = pixelScale(window: window, edge: edge, native: native)
        return (max(1, Int((window.width * scale).rounded())), max(1, Int((window.height * scale).rounded())), scale)
    }

    /// Pixels per point for a window at the requested longest edge.
    public static func pixelScale(window: CGSize, edge: Int, native: CGFloat) -> CGFloat {
        let longest = max(window.width, window.height, 1)
        return min(max(native, 1), 2, CGFloat(min(max(edge, minEdge), maxEdge)) / longest)
    }
}

public struct WindowImage: Sendable {
    public let window: ComputerWindow
    public let image: CGImage
    public let geometry: FrameGeometry

    /// On-device OCR. Pixels may contain sensitive text, including text outside
    /// the Accessibility tree. The host controls storage and disclosure.
    public func recognizedText() throws -> [String] {
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = true
        try VNImageRequestHandler(cgImage: image).perform([request])
        return (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }
    }
}

extension ComputerSession {
    /// Takes a single image of the authorized window without cursor or shadows.
    /// The host must opt in at session creation and hold Screen Recording permission.
    public func capture(maxEdge: Int = 1_280) async throws -> WindowImage {
        guard maxEdge > 0 else { throw ComputerError.invalidArgument }
        let ticket = try begin()
        let bounds = try captureBounds(ticket: ticket)
        guard CGPreflightScreenCaptureAccess() else { throw ComputerError.screenRecordingRequired }
        do {
            try Task.checkCancellation()
            let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
            guard let match = content.windows.first(where: {
                $0.windowID == window.windowID && $0.owningApplication?.processID == window.pid
            }) else { throw ComputerError.staleWindow }
            let filter = SCContentFilter(desktopIndependentWindow: match)
            let size = FrameGeometry.size(window: bounds.size, edge: maxEdge, native: CGFloat(filter.pointPixelScale))
            let configuration = SCStreamConfiguration()
            configuration.width = size.width
            configuration.height = size.height
            configuration.scalesToFit = true
            configuration.showsCursor = false
            configuration.ignoreShadowsSingleWindow = true
            try Task.checkCancellation()
            guard try captureBounds(ticket: ticket).size == bounds.size else { throw ComputerError.staleWindow }
            let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
            try Task.checkCancellation()
            guard try captureBounds(ticket: ticket).size == bounds.size else { throw ComputerError.staleWindow }
            let geometry = FrameGeometry(windowBounds: bounds, region: CGRect(origin: .zero, size: bounds.size),
                                         pixels: CGSize(width: image.width, height: image.height))
            return WindowImage(window: window, image: image, geometry: geometry)
        } catch let error as ComputerError {
            throw error
        } catch is CancellationError {
            throw ComputerError.cancelled
        } catch {
            throw ComputerError.captureFailed
        }
    }
}
