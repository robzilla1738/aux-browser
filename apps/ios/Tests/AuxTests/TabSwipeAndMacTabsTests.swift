import AuxCore
import AuxRemote
import Foundation
import Testing
import UIKit
@testable import Aux

struct TabSwipeAndMacTabsTests {
    // MARK: - TabCardClosePan

    @Test func tabCardClosePanRejectsHorizontalFlicksAndAcceptsUpwardDrags() {
        // Fast horizontal flicks in either direction must fail immediately so TabDeck's ScrollView keeps 120Hz tracking.
        #expect(!TabCardClosePan.shouldBegin(translation: CGPoint(x: -24, y: -4), velocity: CGPoint(x: -2200, y: -120)))
        #expect(!TabCardClosePan.shouldBegin(translation: CGPoint(x: 32, y: -6), velocity: CGPoint(x: 1800, y: -200)))
        // Shallow diagonal upward swipe stays with horizontal scroll.
        #expect(!TabCardClosePan.shouldBegin(translation: CGPoint(x: -20, y: -22), velocity: CGPoint(x: -400, y: -450)))
        // Downward pull does not trigger close.
        #expect(!TabCardClosePan.shouldBegin(translation: CGPoint(x: 0, y: 24), velocity: CGPoint(x: 0, y: 600)))
        // Noisy first velocity sample opposing translation does not begin.
        #expect(!TabCardClosePan.shouldBegin(translation: CGPoint(x: -18, y: -4), velocity: CGPoint(x: -50, y: -300)))
        // Crisp upward vertical drag begins cleanly.
        #expect(TabCardClosePan.shouldBegin(translation: CGPoint(x: 3, y: -16), velocity: CGPoint(x: 40, y: -650)))
    }

    @Test func tabCardClosePanClosesOnDistanceOrFastUpwardFlick() {
        #expect(TabCardClosePan.shouldClose(lift: -140, velocityY: -100))
        #expect(TabCardClosePan.shouldClose(lift: -55, velocityY: -1100))
        #expect(!TabCardClosePan.shouldClose(lift: -80, velocityY: -200))
        // Tiny accidental flick doesn't close even with spiky velocity.
        #expect(!TabCardClosePan.shouldClose(lift: -20, velocityY: -1200))
    }

    // MARK: - BrowserBar & BrowseComposer horizontal flicks

    @Test func horizontalSwipePhysicsHonorsFastFlicksAndRTL() {
        // Slow drag beyond threshold advances in LTR.
        #expect(TabSwipePhysics.horizontalStep(
            translation: CGSize(width: -72, height: 8),
            predicted: CGSize(width: -80, height: 8),
            distanceThreshold: 64,
            flickMinimumDistance: 20,
            predictedThreshold: 140,
            isRTL: false
        ) == 1)

        // Short fast flick (distance < 64, predicted > 140) now registers instead of dropping.
        #expect(TabSwipePhysics.horizontalStep(
            translation: CGSize(width: -30, height: 4),
            predicted: CGSize(width: -210, height: 6),
            distanceThreshold: 64,
            flickMinimumDistance: 20,
            predictedThreshold: 140,
            isRTL: false
        ) == 1)

        // Same flick in RTL steps in the mirrored direction.
        #expect(TabSwipePhysics.horizontalStep(
            translation: CGSize(width: -30, height: 4),
            predicted: CGSize(width: -210, height: 6),
            distanceThreshold: 64,
            flickMinimumDistance: 20,
            predictedThreshold: 140,
            isRTL: true
        ) == -1)

        // Vertical-dominant swipe never triggers horizontal step.
        #expect(TabSwipePhysics.horizontalStep(
            translation: CGSize(width: -35, height: -45),
            predicted: CGSize(width: -180, height: -260),
            distanceThreshold: 64,
            flickMinimumDistance: 20,
            predictedThreshold: 140,
            isRTL: false
        ) == 0)

        // Fast upward flick opens tab overview.
        #expect(TabSwipePhysics.opensTabOverview(
            translation: CGSize(width: 6, height: -30),
            predicted: CGSize(width: 8, height: -190)
        ))
        #expect(!TabSwipePhysics.opensTabOverview(
            translation: CGSize(width: -40, height: -30),
            predicted: CGSize(width: -180, height: -190)
        ))

        // A bar at the top of the screen opens it with a downward flick, and only that.
        #expect(TabSwipePhysics.opensTabOverview(
            translation: CGSize(width: 6, height: 30), predicted: CGSize(width: 8, height: 190), downward: true
        ))
        #expect(!TabSwipePhysics.opensTabOverview(
            translation: CGSize(width: 6, height: -30), predicted: CGSize(width: 8, height: -190), downward: true
        ))
        #expect(!TabSwipePhysics.opensTabOverview(
            translation: CGSize(width: 6, height: 30), predicted: CGSize(width: 8, height: 190)
        ))
    }

    // MARK: - DrawerPan edge & horizontal scroll yielding

    @MainActor
    @Test func drawerPanRespectsRTLEdgeAndYieldsToHorizontalScrollViews() {
        #expect(DrawerPan.isLeadingEdge(x: 20, width: 393, isRTL: false))
        #expect(!DrawerPan.isLeadingEdge(x: 80, width: 393, isRTL: false))
        #expect(DrawerPan.isLeadingEdge(x: 370, width: 393, isRTL: true))
        #expect(!DrawerPan.isLeadingEdge(x: 20, width: 393, isRTL: true))

        #expect(DrawerPan.matchesDirection(velocity: CGPoint(x: 400, y: 20), open: false, isRTL: false))
        #expect(DrawerPan.matchesDirection(velocity: CGPoint(x: -400, y: 20), open: false, isRTL: true))
        #expect(DrawerPan.matchesDirection(velocity: CGPoint(x: -400, y: 20), open: true, isRTL: false))
        #expect(DrawerPan.matchesDirection(velocity: CGPoint(x: 400, y: 20), open: true, isRTL: true))

        let scrollView = UIScrollView(frame: CGRect(x: 0, y: 0, width: 393, height: 600))
        scrollView.contentSize = CGSize(width: 1200, height: 600)
        // At leading edge: cannot scroll further right (velocityInScrollViewX > 0), so DrawerPan may open.
        scrollView.contentOffset = CGPoint(x: 0, y: 0)
        #expect(!DrawerPan.scrollViewCanScrollHorizontally(scrollView, velocityInScrollViewX: 500))
        #expect(DrawerPan.scrollViewCanScrollHorizontally(scrollView, velocityInScrollViewX: -500))

        // Mid-deck: can scroll right to previous tabs, so DrawerPan yields to TabDeck.
        scrollView.contentOffset = CGPoint(x: 260, y: 0)
        #expect(DrawerPan.scrollViewCanScrollHorizontally(scrollView, velocityInScrollViewX: 500))

        // RTL flipped scroll view: screen swipe left (-500) transforms to +500 in the scroll view's local space.
        let container = UIView(frame: CGRect(x: 0, y: 0, width: 393, height: 600))
        let rtlScrollView = UIScrollView(frame: container.bounds)
        rtlScrollView.transform = CGAffineTransform(scaleX: -1, y: 1)
        rtlScrollView.contentSize = CGSize(width: 1200, height: 600)
        container.addSubview(rtlScrollView)
        let localVelocity = rtlScrollView.convert(CGPoint(x: -500, y: 0), from: container).x - rtlScrollView.convert(.zero, from: container).x
        #expect(localVelocity > 0)
        rtlScrollView.contentOffset = .zero
        #expect(!DrawerPan.scrollViewCanScrollHorizontally(rtlScrollView, velocityInScrollViewX: localVelocity))
        rtlScrollView.contentOffset = CGPoint(x: 260, y: 0)
        #expect(DrawerPan.scrollViewCanScrollHorizontally(rtlScrollView, velocityInScrollViewX: localVelocity))
    }

    // MARK: - MacTabsSpaceFilter & MacTabsCache

    @Test func macTabsSpaceFilterSelectionAndEmptySpaceRetention() {
        let work = RemoteMacSpace(
            id: "sp-work", label: "Work",
            tabs: [RemoteMacTab(id: "t1", url: URL(string: "https://linear.app")!, title: "Linear")],
            spaceID: "sp-work", icon: "glyph:work", colorHex: "#1f62ff", order: 0
        )
        let personal = RemoteMacSpace(
            id: "sp-personal", label: "Personal",
            tabs: [RemoteMacTab(id: "t2", url: URL(string: "https://withaux.com")!, title: "Aux")],
            spaceID: "sp-personal", icon: "glyph:home", order: 1
        )
        let empty = RemoteMacSpace(id: "sp-empty", label: "Empty", tabs: [], spaceID: "sp-empty", order: 2)
        let unloaded = RemoteMacSpace(id: "sp-fin", label: "Finance", tabs: [], spaceID: "sp-fin", order: 3, isLoaded: false)
        let all = [work, personal, empty, unloaded]

        // Only loaded Spaces with tabs appear by default; unloaded Spaces are omitted from chips.
        #expect(MacTabsSpaceFilter.pickerSpaces(from: all, activeSelection: nil).map(\.id) == ["sp-work", "sp-personal"])

        // If the currently selected Space drops to 0 tabs mid-session, its chip stays put (doesn't jump under finger).
        #expect(MacTabsSpaceFilter.pickerSpaces(from: all, activeSelection: "sp-empty").map(\.id) == ["sp-work", "sp-personal", "sp-empty"])
        #expect(MacTabsSpaceFilter.pickerSpaces(from: all, activeSelection: "sp-fin").map(\.id) == ["sp-work", "sp-personal"])

        // First open defaults to matching phone active Space if it has open tabs, else All (nil).
        #expect(MacTabsSpaceFilter.initialSelection(spaces: all, rememberedChoice: nil, phoneActiveSpaceID: "sp-personal") == "sp-personal")
        #expect(MacTabsSpaceFilter.initialSelection(spaces: all, rememberedChoice: nil, phoneActiveSpaceID: "sp-empty") == nil)

        // Explicit persisted All stays All even when phone active Space matches.
        #expect(MacTabsSpaceFilter.initialSelection(spaces: all, rememberedChoice: RemoteStore.allMacTabSpacesChoice, phoneActiveSpaceID: "sp-personal") == nil)

        // Persisted Space selection sticks while open, and falls back to All if that Space is now empty/gone on next open.
        #expect(MacTabsSpaceFilter.initialSelection(spaces: all, rememberedChoice: "sp-work", phoneActiveSpaceID: "sp-personal") == "sp-work")
        #expect(MacTabsSpaceFilter.initialSelection(spaces: all, rememberedChoice: "sp-empty", phoneActiveSpaceID: "sp-personal") == nil)
    }

    @Test func macTabsCachePersistsPerAccountAndClearsByHostOrAccount() async {
        let dir = FileManager.default.temporaryDirectory.appending(path: "mac-tabs-cache-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: dir) }
        let file = dir.appending(path: "MacTabs.json")
        let cache = MacTabsCache(file: file)

        let spaces = [
            RemoteMacSpace(
                id: "sp-work", label: "Work",
                tabs: [RemoteMacTab(id: "t1", url: URL(string: "https://example.com")!, title: "Example", active: true)],
                spaceID: "sp-work", icon: "glyph:work", colorHex: "#1f62ff", order: 0
            ),
        ]
        await cache.save(spaces, syncedAt: Date(timeIntervalSince1970: 1_700_000_000), account: "acct-1", host: "host-a")

        let reloaded = MacTabsCache(file: file)
        let entry = await reloaded.load(account: "acct-1", host: "host-a")
        #expect(entry?.spaces == spaces)
        #expect(await reloaded.load(account: "acct-1", host: "host-b") == nil)

        await reloaded.clear(host: "host-a")
        #expect(await reloaded.load(account: "acct-1", host: "host-a") == nil)
    }
}
