import Foundation
import XCTest
@testable import AuxMemory

final class ModelCacheTests: XCTestCase {
    private var root: URL!

    override func setUpWithError() throws {
        root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws { try? FileManager.default.removeItem(at: root) }

    func testLoadsNeverOverlapAndRecordTheHolder() throws {
        let cache = ModelCache(directory: root.appendingPathComponent("aux-memory"))
        let lock = cache.directory.appendingPathComponent(ModelCache.lockName)
        let state = NSLock()
        var inside = 0, most = 0, holders: [String] = []
        DispatchQueue.concurrentPerform(iterations: 8) { _ in
            try? cache.exclusive {
                state.lock(); inside += 1; most = max(most, inside)
                holders.append(String(decoding: FileManager.default.contents(atPath: lock.path)!, as: UTF8.self))
                state.unlock()
                usleep(20_000)
                state.lock(); inside -= 1; state.unlock()
            }
        }
        XCTAssertEqual(most, 1, "two model loads compiled at once")
        XCTAssertEqual(Set(holders), ["\(getpid())\n"])
        XCTAssertEqual(FileManager.default.contents(atPath: lock.path)?.count, 0, "the holder record outlived the load")
        var info = stat()
        XCTAssertEqual(stat(cache.directory.path, &info), 0)
        XCTAssertEqual(info.st_mode & 0o777, 0o700)
    }

    func testEndingWaitsForTheLoadInProgressAndRefusesTheNext() throws {
        let cache = ModelCache(directory: root.appendingPathComponent("aux-memory"))
        let started = DispatchSemaphore(value: 0), ended = DispatchSemaphore(value: 0)
        var finished = false
        DispatchQueue.global().async {
            try? cache.exclusive {
                started.signal()
                usleep(200_000)
                finished = true
            }
        }
        started.wait()
        DispatchQueue.global().async { cache.end(); ended.signal() }
        XCTAssertEqual(ended.wait(timeout: .now() + 5), .success)
        XCTAssertTrue(finished, "the helper ended in the middle of a load")
        XCTAssertThrowsError(try cache.exclusive { XCTFail("a load started after the helper began to end") })
    }

    /// Records what `cache` says about waiting, readable from any thread.
    private final class Heard {
        private let lock = NSLock()
        private var values: [Bool] = []
        func add(_ value: Bool) { lock.lock(); values.append(value); lock.unlock() }
        var all: [Bool] { lock.lock(); defer { lock.unlock() }; return values }
    }

    func testAWaitForAnotherHelpersLoadIsAnnouncedClearedAndBounded() throws {
        let directory = root.appendingPathComponent("aux-memory")
        let holder = ModelCache(directory: directory), waiter = ModelCache(directory: directory, lockWait: 5)
        let heard = Heard()
        waiter.onWaiting = heard.add
        let held = DispatchSemaphore(value: 0), release = DispatchSemaphore(value: 0), done = DispatchSemaphore(value: 0)
        DispatchQueue.global().async { try? holder.exclusive { held.signal(); release.wait() } }
        held.wait()
        DispatchQueue.global().async { try? waiter.exclusive {}; done.signal() }
        while heard.all.isEmpty { usleep(5_000) }
        release.signal()
        XCTAssertEqual(done.wait(timeout: .now() + 5), .success)
        XCTAssertEqual(heard.all, [true, false])
        try waiter.exclusive {}
        XCTAssertEqual(heard.all, [true, false], "a free lock is no wait")

        let impatient = ModelCache(directory: directory, lockWait: 0.2)
        let stuck = Heard()
        impatient.onWaiting = stuck.add
        DispatchQueue.global().async { try? holder.exclusive { held.signal(); release.wait() } }
        held.wait()
        XCTAssertThrowsError(try impatient.exclusive { XCTFail("loaded while another helper held the lock") }) {
            XCTAssertTrue("\($0)".contains("past"), "\($0)")
        }
        release.signal()
        XCTAssertEqual(stuck.all, [true, false])
    }

    func testALoadWaitingForItsTurnInTheSameHelperCountsAsAWait() throws {
        let cache = ModelCache(directory: root.appendingPathComponent("aux-memory"))
        let heard = Heard()
        cache.onWaiting = heard.add
        try cache.exclusive {}
        XCTAssertEqual(heard.all, [], "a free turn is no wait")
        DispatchQueue.concurrentPerform(iterations: 4) { _ in try? cache.exclusive { usleep(50_000) } }
        XCTAssertEqual(heard.all, [true, false], "loads queued behind another of the same helper kept the client's clock running")
    }

    func testStatusNeverWaitsForAModelLoad() throws {
        let model = root.appendingPathComponent("model"), directory = root.appendingPathComponent("memory")
        try FileManager.default.createDirectory(at: model, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try Data(#"{"formatVersion":1,"id":"\#(Memory.coreMLModelId)","files":{}}"#.utf8).write(to: model.appendingPathComponent("model.json"))
        try Data("[PAD]\n[UNK]\n[CLS]\n[SEP]\n[MASK]\n".utf8).write(to: model.appendingPathComponent("router-vocab.txt"))
        let caches = root.appendingPathComponent("aux-memory")
        let otherHelper = ModelCache(directory: caches), cache = ModelCache(directory: caches)
        let heard = Heard()
        cache.onWaiting = heard.add
        let memory = try Memory(modelDirectory: model, cache: cache)
        let account = try memory.account(directory.path)
        defer { try? memory.close(directory.path) }

        let held = DispatchSemaphore(value: 0), release = DispatchSemaphore(value: 0), loads = DispatchGroup()
        DispatchQueue.global().async { try? otherHelper.exclusive { held.signal(); release.wait() } }
        held.wait()
        for _ in 0..<2 { DispatchQueue.global().async(group: loads) { _ = try? memory.intentRouter() } }
        let waitingSince = Date()
        while heard.all.isEmpty && Date().timeIntervalSince(waitingSince) < 5 { usleep(5_000) }
        XCTAssertEqual(heard.all, [true], "the router's load never reached the compile lock")

        let asked = Date()
        _ = account.status()
        XCTAssertFalse(memory.modelLoaded)
        XCTAssertLessThan(Date().timeIntervalSince(asked), 0.5, "status waited for a model load")
        release.signal()
        XCTAssertEqual(loads.wait(timeout: .now() + 10), .success)
    }

    func testOtherBuildsCompiledModelsGoOnlyOnceThisBuildsFolderIsThere() throws {
        let cache = ModelCache(directory: root, osBuild: "26C5056a")
        let bundles = root.appendingPathComponent(ModelCache.bundleCacheName)
        func make(_ name: String) throws {
            try FileManager.default.createDirectory(at: bundles.appendingPathComponent(name).appendingPathComponent("x.bundle"), withIntermediateDirectories: true)
        }
        for name in ["26B131", "25A100"] { try make(name) }
        try cache.exclusive {}
        XCTAssertEqual(Set(try FileManager.default.contentsOfDirectory(atPath: bundles.path)), ["26B131", "25A100"],
                       "with no folder named for this build, the name may not be the build's: nothing goes")
        try cache.exclusive { try make("26C5056a") }
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: bundles.path), ["26C5056a"])
    }

    private func accelerator(build: String = "26C5056a", model: String = "m1") -> Accelerator {
        Accelerator(directory: root, model: model, osBuild: build)
    }

    func testAnAcceleratedLoadRecordsPendingFirstAndTwoUnfinishedAttemptsMakeAVerdict() throws {
        let cache = ModelCache(directory: root.appendingPathComponent("aux-memory"))
        let record = accelerator()
        XCTAssertEqual(record.state, .unknown)
        XCTAssertEqual(try record.probe {
            let loaded = try cache.accelerated(record, {
                XCTAssertTrue(String(decoding: record.saved() ?? Data(), as: UTF8.self).contains(#""accelerator":"pending","attempts":1"#))
                return 1
            }, else: { 2 })
            XCTAssertTrue(loaded == (1, true))
        }, .ready)
        var ran = false
        XCTAssertEqual(try record.probe { ran = true }, .ready)
        XCTAssertFalse(ran, "a proven build is probed again")

        // A helper ended inside the load once (an abort, or a SIGKILL after a stop): no verdict, the build is tried again.
        try record.record(.pending)
        XCTAssertEqual(record.state, .unknown)
        XCTAssertNil(record.ifReady, "a bulk build used the accelerator after an unfinished load")
        // Twice in a row: the CPU from then on.
        try record.record(.pending)
        XCTAssertEqual(record.state, .unavailable)
        XCTAssertEqual(try record.probe { XCTFail("an unavailable build is probed again") }, .unavailable)

        // A finished attempt starts the count again.
        let fresh = accelerator(build: "26D1")
        try fresh.record(.pending)
        _ = try cache.accelerated(fresh, {}, else: {})
        XCTAssertEqual(fresh.state, .ready)
        try fresh.record(.pending)
        XCTAssertEqual(fresh.state, .unknown)
    }

    func testAnAcceleratorThatFailsWhereTheCPULoadsRecordsUnavailable() throws {
        let cache = ModelCache(directory: root.appendingPathComponent("aux-memory"))
        let record = accelerator()
        try record.record(.ready)
        let loaded = try cache.accelerated(record, { () throws -> Int in throw HelperError("MPSGraph refused") }, else: { 2 })
        XCTAssertTrue(loaded == (2, false), "the bulk build goes on, on the CPU")
        XCTAssertEqual(record.state, .unavailable)
        XCTAssertEqual(try record.probe { XCTFail("an unavailable build is probed again") }, .unavailable)
    }

    func testAModelThatLoadsNowhereIsNoVerdictOnTheAccelerator() throws {
        let cache = ModelCache(directory: root.appendingPathComponent("aux-memory"))
        let record = accelerator()
        XCTAssertThrowsError(try record.probe {
            _ = try cache.loadAccelerated(root.appendingPathComponent("missing.mlmodelc"), accelerator: record) { $0 }
        })
        XCTAssertEqual(record.state, .unknown, "a missing model file said the GPU can't")
        XCTAssertNil(record.saved())

        try record.record(.ready)
        XCTAssertThrowsError(try cache.accelerated(record, { () throws -> Int in throw HelperError("unreadable") }, else: { throw HelperError("unreadable") }))
        XCTAssertEqual(record.state, .ready)
    }

    func testAProbeThatNeverLoadedLeavesTheBuildUnknownForTheNextTry() throws {
        let cache = ModelCache(directory: root.appendingPathComponent("aux-memory"))
        let record = accelerator()
        cache.end()
        XCTAssertThrowsError(try record.probe { _ = try cache.accelerated(record, { XCTFail("loaded after the helper began to end") }, else: {}) })
        XCTAssertEqual(record.state, .unknown)
        let blocked = ModelCache(directory: root.appendingPathComponent("not-a-folder"))
        try Data().write(to: root.appendingPathComponent("not-a-folder"))
        XCTAssertThrowsError(try record.probe { _ = try blocked.accelerated(record, {}, else: {}) })
        XCTAssertEqual(record.state, .unknown, "a lock that can't be taken is no verdict")
    }

    func testARecordCountsOnlyForItsBuildModelAndProbeVersion() throws {
        try accelerator().record(.ready)
        XCTAssertEqual(accelerator().state, .ready)
        XCTAssertEqual(accelerator(build: "26D1").state, .unknown)
        XCTAssertEqual(accelerator(model: "m2").state, .unknown)
        let file = root.appendingPathComponent(".local-memory/accelerator.json")
        let older = String(decoding: try Data(contentsOf: file), as: UTF8.self)
            .replacingOccurrences(of: "\"version\":\(Accelerator.version)", with: "\"version\":\(Accelerator.version - 1)")
        try Data(older.utf8).write(to: file)
        XCTAssertEqual(accelerator().state, .unknown, "a fix to how Aux loads the graph is probed again")
    }

    func testAcceleratorRequestParses() throws {
        let request = try Request(Array(#"{"id":3,"method":"accelerator","params":{"directory":"/m","probe":true}}"#.utf8))
        guard case .accelerator("/m", probe: true) = request.command else { return XCTFail("\(request.command)") }
        let plain = try Request(Array(#"{"id":4,"method":"accelerator","params":{"directory":"/m"}}"#.utf8))
        guard case .accelerator("/m", probe: false) = plain.command else { return XCTFail("\(plain.command)") }
        XCTAssertThrowsError(try Request(Array(#"{"id":5,"method":"accelerator","params":{"directory":"/m","probe":1}}"#.utf8)))
    }
}
