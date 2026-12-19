import CoreGraphics
import Testing
@testable import AuxComputerUseKit

@Test func imagePixelsAreRelativeToTheWindow() throws {
    let original = CGRect(x: -100, y: 20, width: 500, height: 300)
    let moved = original.offsetBy(dx: 900, dy: 120)
    let frame = FrameGeometry(windowBounds: original, region: CGRect(x: 10, y: 20, width: 50, height: 30),
                              pixels: CGSize(width: 100, height: 60))
    let local = try frame.windowPoints([CGPoint(x: 40, y: 20), CGPoint(x: 100, y: 60)], in: moved)
    #expect(local == [CGPoint(x: 30, y: 30), CGPoint(x: 59.5, y: 49.5)])
    #expect(throws: ComputerError.invalidArgument) {
        _ = try frame.windowPoints([CGPoint(x: -1, y: 0)], in: moved)
    }
    #expect(throws: ComputerError.staleWindow) {
        _ = try frame.windowPoints([], in: moved.insetBy(dx: 1, dy: 1))
    }
}

@Test func windowSelectionRequiresUniqueBounds() {
    let box = CGRect(x: 25, y: 90, width: 700, height: 450)
    let near = box.offsetBy(dx: 1, dy: -1)
    #expect(Accessibility.pick([.null, near], bounds: box) == 1)
    #expect(Accessibility.pick([box, near], bounds: box) == nil)
    let size = FrameGeometry.size(window: box.size, edge: 1050)
    #expect(size.width == 1050 && size.height == 675)
}

@Test func helperMotionAndVisibility() {
    let end = CGPoint(x: 120, y: 180)
    #expect(CursorMotion.point(at: 1, from: .zero, to: end) == end)
    let clip = CGRect(x: 10, y: 0, width: 100, height: 100)
    #expect(VisibleWalk.isOutside(CGRect(x: 0, y: 0, width: 5, height: 5), clip: clip))
    #expect(Settle.isNoisy(recent: [1, 1.1, 1.2], now: 1.3))
    var now = 0.0
    let result = MoveWait.follow(from: clip, bounds: { clip }, now: { now }, sleep: { now += $0 })
    #expect(result == .steady(clip))
}
