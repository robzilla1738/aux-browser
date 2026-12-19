import SwiftUI
import Testing
@testable import Aux

@MainActor
struct LoadingSkeletonTests {
    @Test func placeholderFootprintsAdaptWithoutExceedingTheViewport() throws {
        for size in [CGSize(width: 354, height: 780), CGSize(width: 780, height: 354)] {
            for layout in LoadingSkeleton.Layout.allCases {
                let renderer = ImageRenderer(content: LoadingSkeleton(layout)
                    .environment(\.dynamicTypeSize, .large))
                renderer.proposedSize = ProposedViewSize(size)
                let image = try #require(renderer.uiImage)
                #expect(image.size.width == size.width)
                #expect(image.size.height > 0 && image.size.height <= size.height, "\(layout) measured \(image.size) in \(size)")
                if layout == .widget { #expect(image.size.height == 144) }
                if layout == .preview { #expect(image.size.height == size.height) }
            }
        }
    }
}
