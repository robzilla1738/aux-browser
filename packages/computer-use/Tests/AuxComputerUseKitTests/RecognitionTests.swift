import CoreGraphics
import CoreText
import Foundation
import Testing
@testable import AuxComputerUseKit

// Exercise Vision without enumerating windows or requesting screen access.
@Test(arguments: [false, true])
func recognizesRenderedText(dark: Bool) throws {
    let width = 800, height = 144
    let context = try #require(CGContext(
        data: nil, width: width, height: height, bitsPerComponent: 8,
        bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ))
    let bounds = CGRect(x: 0, y: 0, width: width, height: height)
    context.setFillColor(CGColor(gray: dark ? 0 : 1, alpha: 1))
    context.fill(bounds)
    let text = "Review project notes"
    let line = NSAttributedString(string: text, attributes: [
        NSAttributedString.Key(kCTFontAttributeName as String): CTFontCreateWithName("Helvetica" as CFString, 56, nil),
        NSAttributedString.Key(kCTForegroundColorAttributeName as String): CGColor(gray: dark ? 1 : 0, alpha: 1)
    ])
    context.textPosition = CGPoint(x: 48, y: 54)
    CTLineDraw(CTLineCreateWithAttributedString(line), context)
    let frame = try WindowImage(window: ComputerWindow(pid: 1, windowID: 1),
                                image: #require(context.makeImage()),
                                geometry: FrameGeometry(windowBounds: bounds, region: bounds, pixels: bounds.size))
    let recognized = try frame.recognizedText()
    #expect(recognized.joined(separator: " ") == text)
}
