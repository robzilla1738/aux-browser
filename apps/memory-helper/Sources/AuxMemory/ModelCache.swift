import CoreML
import Foundation

/// Core ML's compiled-model cache, `~/Library/Caches/aux-memory`, which every account's helper shares (the native host
/// creates it before a helper starts and names it in the sandbox). Core ML compiles a model into
/// `com.apple.e5rt.e5bundlecache/<OS build>/` there, taking MPSGraph's own `.lock` files and swapping directories as it
/// goes; two compiles at once, or a helper ended mid-compile, can leave that broken, and on the macOS 27.3 beta MPSGraph
/// then aborted the whole helper ("Could not create a lock for …", Sentry AUX-MAC-6).
///
/// So model loads run one at a time: one at a time within a helper, and then, holding one exclusive `flock` on
/// `.compile.lock`, one at a time across every account's helper, through the load and a first prediction (on 27.2.1 the
/// cache is written during the load, but the first prediction on the GPU still does its own work). A helper that is
/// ending first waits for the load it is in. While it holds the lock the helper's pid is in the file: that is how the
/// host knows a stopping helper is mid-load and gives it time to finish (`AuxAccountMemoryHelper.mm`, `LoadingModel`).
///
/// While a load of this helper waits, for its turn here or for another helper's load, `onWaiting` hears it, so the
/// client doesn't count that wait against the requests that may load a model. The wait is bounded (`lockWait`): the kernel drops a `flock` when its holder ends, so only a
/// live holder can keep it, and that one's own client and host stop it.
final class ModelCache {
    static let shared = ModelCache(directory: FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("aux-memory", isDirectory: true))
    static let lockName = ".compile.lock"
    static let bundleCacheName = "com.apple.e5rt.e5bundlecache"

    /// `kern.osversion`, the name Core ML gives its per-build cache folder.
    static let osBuild: String = {
        var size = 0
        guard sysctlbyname("kern.osversion", nil, &size, nil, 0) == 0, size > 1 else { return "unknown" }
        var bytes = [CChar](repeating: 0, count: size)
        guard sysctlbyname("kern.osversion", &bytes, &size, nil, 0) == 0 else { return "unknown" }
        return String(cString: bytes)
    }()

    let directory: URL
    let osBuild: String
    /// The longest a load waits for another helper's; the client's ceiling on each request allows for it.
    let lockWait: TimeInterval
    /// Told whether any of this helper's loads is waiting, for its turn here or for another helper's load, each time that
    /// changes.
    var onWaiting: ((Bool) -> Void)?
    /// One load at a time in this helper, before the `flock`: so a wait on the `flock` is always for another helper.
    private let turn = NSLock()
    private let state = NSCondition()
    private var loading = 0, waiting = 0
    private var ending = false, swept = false

    init(directory: URL, osBuild: String = ModelCache.osBuild, lockWait: TimeInterval = 300) {
        self.directory = directory
        self.osBuild = osBuild
        self.lockWait = lockWait
    }

    /// Loads a model and runs `warmUp` on it, holding the lock.
    func load<T>(_ url: URL, units: MLComputeUnits, warmUp: (MLModel) throws -> T) throws -> T {
        try exclusive { try warmUp(try Self.model(url, units)) }
    }

    /// Loads a model on `units` (default `.all`) under the accelerator's record (`Accelerator`), falling back to the CPU:
    /// the value, and whether it is the accelerated one.
    func loadAccelerated<T>(_ url: URL, accelerator: Accelerator, units: MLComputeUnits = .all, warmUp: (MLModel) throws -> T) throws -> (value: T, accelerated: Bool) {
        try accelerated(accelerator, { try warmUp(try Self.model(url, units)) }, else: { try warmUp(try Self.model(url, .cpuOnly)) })
    }

    private static func model(_ url: URL, _ units: MLComputeUnits) throws -> MLModel {
        let configuration = MLModelConfiguration()
        configuration.computeUnits = units
        return try MLModel(contentsOf: url, configuration: configuration)
    }

    /// `attempt` (the accelerated load) under the record, holding the lock: `pending` before it, `ready` after. If it
    /// throws, the record goes back as it was and `fallback` (the same load on the CPU) runs: if that loads, the
    /// accelerator is what failed and the record says `unavailable`; if not, the model itself is at fault, which is no
    /// verdict on the accelerator, and the error is thrown. A record left `pending` means the helper ended inside
    /// `attempt`, which only an abort does: an ending helper waits for the load it is in.
    func accelerated<T>(_ accelerator: Accelerator, _ attempt: () throws -> T, else fallback: () throws -> T) throws -> (value: T, accelerated: Bool) {
        try exclusive {
            let before = accelerator.saved()
            try accelerator.record(.pending)
            do {
                let value = try attempt()
                try accelerator.record(.ready)
                return (value, true)
            } catch {
                try accelerator.restore(before)
                let value = try fallback()
                log("Rebuild accelerator unavailable on \(accelerator.osBuild); using CPU: \(error)")
                try accelerator.record(.unavailable)
                return (value, false)
            }
        }
    }

    /// Runs `body` holding the compile lock, unless the helper has begun to end.
    func exclusive<T>(_ body: () throws -> T) throws -> T {
        if !turn.try() {
            changeWaiting(1)
            turn.lock()
            changeWaiting(-1)
        }
        defer { turn.unlock() }
        if mkdir(directory.path, 0o700) != 0 && errno != EEXIST { throw HelperError("Memory model cache is unavailable: \(OSError.current())") }
        let fd = open(directory.appendingPathComponent(Self.lockName).path, O_RDWR | O_CREAT | O_CLOEXEC | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { throw HelperError("Memory model cache lock is unavailable: \(OSError.current())") }
        defer { close(fd) }
        try lock(fd)
        state.lock()
        guard !ending else {
            state.unlock()
            throw HelperError("The memory helper is ending")
        }
        loading += 1
        state.unlock()
        let pid = Array("\(getpid())\n".utf8)
        _ = ftruncate(fd, 0)
        _ = pwrite(fd, pid, pid.count, 0)
        defer {
            _ = ftruncate(fd, 0)
            state.lock()
            loading -= 1
            state.broadcast()
            state.unlock()
        }
        let result = try body()
        if !swept { swept = removeOtherBuilds() }
        return result
    }

    /// Takes the `flock`, which only another helper can be holding, waiting at most `lockWait`.
    private func lock(_ fd: Int32) throws {
        if flock(fd, LOCK_EX | LOCK_NB) == 0 { return }
        guard errno == EWOULDBLOCK || errno == EINTR else { throw HelperError("Memory model cache lock is unavailable: \(OSError.current())") }
        changeWaiting(1)
        defer { changeWaiting(-1) }
        let deadline = Date(timeIntervalSinceNow: lockWait)
        while flock(fd, LOCK_EX | LOCK_NB) != 0 {
            guard errno == EWOULDBLOCK || errno == EINTR else { throw HelperError("Memory model cache lock is unavailable: \(OSError.current())") }
            guard Date() < deadline else { throw HelperError("Another memory helper's model load held the model cache past \(Int(lockWait)) s") }
            usleep(20_000)
        }
    }

    /// Announces only the changes between "some load waits" and "none does".
    private func changeWaiting(_ delta: Int) {
        state.lock()
        let before = waiting > 0
        waiting += delta
        if (waiting > 0) != before { onWaiting?(waiting > 0) }
        state.unlock()
    }

    /// No load starts after this; it returns once the one in progress, if any, has finished.
    func end() {
        state.lock()
        ending = true
        while loading > 0 { state.wait() }
        state.unlock()
    }

    /// Removes what Core ML compiled on other OS builds: it never reads them again. Run under the lock after a load, and
    /// only once that load's folder, named for this build, is there; says whether it was.
    private func removeOtherBuilds() -> Bool {
        let bundles = directory.appendingPathComponent(Self.bundleCacheName)
        guard let names = try? FileManager.default.contentsOfDirectory(atPath: bundles.path), names.contains(osBuild) else { return false }
        for name in names where name != osBuild && !name.hasPrefix(".") {
            do { try FileManager.default.removeItem(at: bundles.appendingPathComponent(name)) } catch {
                log("Could not remove an old compiled model cache \(name): \(error.localizedDescription)")
            }
        }
        return true
    }
}

/// Whether this OS build runs the 512-token graph on all compute units (the bulk build's accelerator):
/// `.local-memory/accelerator.json` in the account's memory folder, `{"accelerator", "attempts"?, "model", "osBuild",
/// "version"}`. Every accelerated load goes through `ModelCache.accelerated`, the probe's and each bulk build's: `pending`
/// before (with the count of attempts in a row that never finished), `ready` after, `unavailable` when the same model
/// loads on the CPU but not on all compute units. A record left `pending` means the helper ended inside the load: an
/// abort, or a SIGKILL after a stop (a first compile cut off by a quit). Once is no verdict, and the build reads
/// `unknown` to be tried again; twice in a row reads `unavailable`. A load that never started (the helper ending, the
/// lock failing) or a model that doesn't load at all leaves the record as it was. A record from another OS build, model or `version` counts for
/// nothing, so the next bulk build probes again. `version` is raised by hand whenever Aux changes how the accelerated
/// graph is loaded.
struct Accelerator {
    /// Raised whenever Aux changes how the accelerated graph is loaded, so the change is probed again.
    static let version = 2

    enum State: String { case ready, unavailable, unknown }

    let file: URL
    let osBuild: String
    let model: String

    init(directory: URL, model: String, osBuild: String = ModelCache.osBuild) {
        file = directory.appendingPathComponent(".local-memory").appendingPathComponent("accelerator.json")
        self.osBuild = osBuild
        self.model = model
    }

    enum Record: String { case ready, unavailable, pending }

    /// Leftover `pending` attempts that make a verdict of `unavailable`.
    static let unfinishedAttempts = 2

    /// The record for this build, model and version, with its count of unfinished attempts when it is `pending`.
    private var current: (record: Record, attempts: Int)? {
        guard let data = FileManager.default.contents(atPath: file.path), let record = try? JSON.parse(Array(data)),
              record["osBuild"]?.string == osBuild, record["model"]?.string == model, record["version"]?.int == Self.version,
              let raw = record["accelerator"]?.string, let found = Record(rawValue: raw)
        else { return nil }
        return (found, record["attempts"]?.int ?? 1)
    }

    var state: State {
        switch current {
        case (.ready, _)?: return .ready
        case (.unavailable, _)?: return .unavailable
        case (.pending, let attempts)? where attempts >= Self.unfinishedAttempts: return .unavailable
        default: return .unknown
        }
    }

    /// The record's bytes, to put back with `restore`.
    func saved() -> Data? { FileManager.default.contents(atPath: file.path) }

    func restore(_ saved: Data?) throws {
        if let saved { try saved.write(to: file, options: .atomic) } else if unlink(file.path) != 0 && errno != ENOENT { throw OSError.current() }
    }

    /// Itself once proven: what a bulk build loads its accelerated graph under.
    var ifReady: Accelerator? { state == .ready ? self : nil }

    /// Writes `state`; `pending` counts one more attempt after any left unfinished before it.
    func record(_ state: Record) throws {
        let folder = file.deletingLastPathComponent()
        if mkdir(folder.path, 0o777) != 0 && errno != EEXIST { throw OSError.current() }
        var fields: [(String, JSON)] = [("accelerator", .string(state.rawValue))]
        if state == .pending {
            let before = current
            fields.append(("attempts", .int(before?.record == .pending ? before!.attempts + 1 : 1)))
        }
        fields += [("model", .string(model)), ("osBuild", .string(osBuild)), ("version", .int(Self.version))]
        try Data((JSON.object(fields).serialized + "\n").utf8).write(to: file, options: .atomic)
    }

    /// The probe (`accelerator` with `probe: true`), run in a helper of its own: unless this build is known, `load`
    /// loads the 512-token graph under the record. A probe that couldn't load leaves the build unknown, and says why.
    func probe(_ load: () throws -> Void) throws -> State {
        guard state == .unknown else { return state }
        try load()
        return state
    }
}
