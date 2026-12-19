import AuxComputerUseKit
import CoreGraphics
import Foundation

/// Coordinates in a model-visible image, bound to the window in which it was captured.
struct CapturedFrame {
    let id: String
    let windowBounds: CGRect
    let region: CGRect
    let pixels: CGSize

    static func region(_ values: [Double]?, in bounds: CGRect) throws -> CGRect {
        let window = CGRect(origin: .zero, size: bounds.size)
        guard let values else { return window }
        guard values.count == 4, values.allSatisfy(\.isFinite) else { throw HelperError.usage("region takes [x, y, width, height] in window points") }
        let region = CGRect(x: values[0], y: values[1], width: values[2], height: values[3])
        guard values[2] > 0, values[3] > 0, window.contains(region) else { throw HelperError.usage("the region must fit inside the window") }
        return region
    }

    func windowPoints(_ points: [CGPoint], in bounds: CGRect) throws -> [CGPoint] {
        guard bounds.size == windowBounds.size else { throw Self.stale }
        guard pixels.width > 0, pixels.height > 0,
              points.allSatisfy({ $0.x >= 0 && $0.y >= 0 && $0.x <= pixels.width && $0.y <= pixels.height }) else {
            throw HelperError.usage("every point must be inside the captured image")
        }
        let geometry = FrameGeometry(windowBounds: windowBounds, region: region, pixels: pixels)
        return geometry.projectValidated(points)
    }

    static var stale: HelperError { HelperError(code: "stale-frame", message: "The window or its captured frame changed. Use mac_look again before pointing.") }
}
