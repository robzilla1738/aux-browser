import Foundation

/// The model bundle, the shared query embedder and the open memory accounts.
final class Memory {
    static let coreMLModelId = "bekko-a8m@c721113d59a1d91b447450324f51c4b3332c924a:aux-coreml-f32-512:v1"
    private static let previousModelId = "bekko-a8m@c721113d59a1d91b447450324f51c4b3332c924a:row-i8-coreml-f32-512:v2"
    static let maxAccounts = 8

    let modelDirectory: URL
    let modelId: String
    let cache: ModelCache
    var indexDirectoryName: String { modelId == Self.coreMLModelId ? "memory-aux-v1" : Storage.indexName }
    private let fingerprint: [String: [Int]]
    private let lock = NSCondition()
    private var shared: Embedder?
    private var router: IntentRouter?
    private var accounts: [String: Account] = [:]
    private final class PendingLoad {
        var closed = false
        var result: Result<Account, Error>?
    }
    private var loading: [String: PendingLoad] = [:]

    init(modelDirectory: URL, cache: ModelCache = .shared) throws {
        self.modelDirectory = modelDirectory
        self.cache = cache
        let descriptor = modelDirectory.appendingPathComponent("model.json")
        guard let data = FileManager.default.contents(atPath: descriptor.path) else {
            var info = stat()
            let error = stat(descriptor.path, &info) == 0 ? OSError(code: EACCES) : OSError.current()
            throw HelperError("Cannot read local memory model \(descriptor.path): \(error)")
        }
        guard let manifest = try? JSON.parse(Array(data)), manifest["formatVersion"]?.int == 1, let id = manifest["id"]?.string,
              case .object(let files)? = manifest["files"]
        else { throw HelperError("Unsupported local model bundle") }
        guard [Self.coreMLModelId, Self.previousModelId].contains(id) else { throw HelperError("Unsupported local model bundle") }
        modelId = id
        var fingerprint: [String: [Int]] = [:]
        for (path, entry) in files {
            let url = modelDirectory.appendingPathComponent(path)
            var info = stat()
            guard stat(url.path, &info) == 0, entry["bytes"]?.int == Int(info.st_size) else {
                throw HelperError("Invalid local model file size: \(path)")
            }
            fingerprint[path] = [Int(info.st_dev), Int(info.st_ino), Int(info.st_size), Int(info.st_mtimespec.tv_sec), Int(info.st_mtimespec.tv_nsec)]
        }
        self.fingerprint = fingerprint
    }

    private func checkUnchanged() throws {
        for (path, expected) in fingerprint {
            var info = stat()
            let now = stat(modelDirectory.appendingPathComponent(path).path, &info) == 0
                ? [Int(info.st_dev), Int(info.st_ino), Int(info.st_size), Int(info.st_mtimespec.tv_sec), Int(info.st_mtimespec.tv_nsec)] : []
            if now != expected { throw HelperError("Model bundle changed while the process was running") }
        }
    }

    /// A fresh embedder; a bulk build gets an accelerated one, under its account's record, and the shared one stays as it is.
    func makeEmbedder(accelerator: Accelerator? = nil) throws -> Embedder {
        try checkUnchanged()
        return try Embedder(directory: modelDirectory, accelerator: accelerator, cache: cache)
    }

    /// The accelerator record of the memory folder `directory`, for this model on this OS build.
    func accelerator(of directory: URL) -> Accelerator { Accelerator(directory: directory, model: modelId, osBuild: cache.osBuild) }

    /// The shared query embedder, loaded on first use.
    func embedder() throws -> Embedder { try shared(\.shared, \.embedderLoad) { try makeEmbedder() } }

    /// The shared launcher intent router, loaded on first use. Uses the Neural Engine only when the
    /// accelerator probe has proven this OS build can load Core ML off the CPU.
    func intentRouter(directory: String? = nil) throws -> IntentRouter {
        try shared(\.router, \.routerLoad) {
            try checkUnchanged()
            let ready: Accelerator?
            if let directory, directory.hasPrefix("/"), let real = realpath(directory, nil) {
                let url = URL(fileURLWithPath: String(cString: real), isDirectory: true)
                free(real)
                ready = accelerator(of: url).ifReady
            } else {
                lock.lock()
                let openDirectories = accounts.values.map(\.directory)
                lock.unlock()
                ready = openDirectories.lazy.compactMap { self.accelerator(of: $0).ifReady }.first
            }
            return try IntentRouter(directory: modelDirectory, accelerator: ready, cache: cache)
        }
    }

    /// A load of a shared model in progress, for the callers that wait on it.
    private final class SharedLoad<T> {
        var result: Result<T, Error>?
    }
    private var embedderLoad: SharedLoad<Embedder>?
    private var routerLoad: SharedLoad<IntentRouter>?

    /// The shared model at `value`, loaded once by `make` outside `lock` (a load can wait minutes for the compile lock,
    /// and `status` must never wait for one); other callers wait for that load instead of starting their own.
    private func shared<T>(_ value: ReferenceWritableKeyPath<Memory, T?>, _ load: ReferenceWritableKeyPath<Memory, SharedLoad<T>?>,
                           _ make: () throws -> T) throws -> T {
        lock.lock()
        if let ready = self[keyPath: value] {
            lock.unlock()
            return ready
        }
        if let running = self[keyPath: load] {
            while running.result == nil { lock.wait() }
            lock.unlock()
            return try running.result!.get()
        }
        let mine = SharedLoad<T>()
        self[keyPath: load] = mine
        lock.unlock()
        let outcome = Result { try make() }
        lock.lock()
        mine.result = outcome
        // A close of every account while it loaded drops it: the next use loads afresh.
        if self[keyPath: load] === mine {
            self[keyPath: load] = nil
            if case .success(let loaded) = outcome { self[keyPath: value] = loaded }
        }
        lock.broadcast()
        lock.unlock()
        return try outcome.get()
    }

    /// Whether a bulk build in `path` may use the accelerator on this OS build. With `probe`, in a helper started for
    /// it alone, an unknown build is found out: the native host runs every helper under one profile, so a Core ML abort
    /// here ends only the probe, never the helper doing the build.
    func accelerator(_ path: String, probe: Bool) throws -> JSON {
        guard path.hasPrefix("/") else { throw HelperError("Memory directory must be absolute") }
        guard let real = realpath(path, nil) else { throw OSError.current() }
        let record = accelerator(of: URL(fileURLWithPath: String(cString: real), isDirectory: true))
        free(real)
        let state = probe ? try record.probe { try makeEmbedder(accelerator: record).probeAccelerated() } : record.state
        return .object([("accelerator", .string(state.rawValue))])
    }

    var modelLoaded: Bool { lock.lock(); defer { lock.unlock() }; return shared != nil }

    func account(_ path: String) throws -> Account {
        guard path.hasPrefix("/") else { throw HelperError("Memory directory must be absolute") }
        guard let real = realpath(path, nil) else { throw OSError.current() }
        let canonical = String(cString: real)
        free(real)
        lock.lock()
        while true {
            if let account = accounts[canonical] {
                lock.unlock()
                return account
            }
            if let pending = loading[canonical] {
                // Single-flight: wait for the in-progress cold open instead of racing flock(LOCK_EX | LOCK_NB).
                while pending.result == nil { lock.wait() }
                let outcome = pending.result!
                if pending.closed {
                    // The directory was closed while that load was in flight; re-evaluate from scratch.
                    continue
                }
                lock.unlock()
                return try outcome.get()
            }
            guard accounts.count + loading.count < Self.maxAccounts else {
                lock.unlock()
                throw HelperError("Too many active memory accounts")
            }
            let pending = PendingLoad()
            loading[canonical] = pending
            lock.unlock()

            let outcome: Result<Account, Error>
            do {
                outcome = .success(try Account(directory: URL(fileURLWithPath: canonical, isDirectory: true), memory: self))
            } catch {
                outcome = .failure(error)
            }

            lock.lock()
            let wasClosed = pending.closed
            pending.result = outcome
            loading.removeValue(forKey: canonical)
            switch outcome {
            case .success(let loaded):
                if wasClosed {
                    lock.broadcast()
                    lock.unlock()
                    loaded.close()
                    throw HelperError("Memory directory was closed while opening")
                }
                accounts[canonical] = loaded
                lock.broadcast()
                lock.unlock()
                return loaded
            case .failure(let error):
                lock.broadcast()
                lock.unlock()
                throw error
            }
        }
    }

    func close(_ path: String) throws {
        guard path.hasPrefix("/") else { throw HelperError("Memory directory must be absolute") }
        guard let real = realpath(path, nil) else { throw OSError.current() }
        let canonical = String(cString: real)
        free(real)
        lock.lock()
        if let pending = loading[canonical] {
            pending.closed = true
            while pending.result == nil { lock.wait() }
        }
        let account = accounts.removeValue(forKey: canonical)
        if accounts.isEmpty {
            shared = nil
            router = nil
            embedderLoad = nil
            routerLoad = nil
        }
        lock.unlock()
        account?.close()
    }
}

/// One memory directory: its writer lock, committed snapshot, in-memory sparse index and sync.
final class Account {
    let directory: URL
    let index: URL
    unowned let memory: Memory
    private var lockDescriptor: Int32
    private let state = NSLock()
    private var snapshot: Snapshot?
    private var sparse: (generation: Int, count: Int, index: SparseIndex)?
    private var syncing = false
    private var everSynced = false           // a sync has started in this process
    private var waiters: [(Result<JSON, Error>) -> Void] = []
    private var lastError: String?
    private var progress: (processed: Int, total: Int)?
    private var closed = false
    private let syncQueue = DispatchQueue(label: "aux.memory.sync")

    static let maxWaiters = 64
    static let maxSourceBytes = 16 << 20

    init(directory: URL, memory: Memory) throws {
        self.directory = directory
        self.memory = memory
        let local = directory.appendingPathComponent(".local-memory")
        index = local.appendingPathComponent(memory.indexDirectoryName)
        if mkdir(local.path, 0o777) != 0 && errno != EEXIST { throw OSError.current() }
        let fd = open(local.appendingPathComponent("writer.lock").path, O_RDWR | O_CREAT | O_CLOEXEC, 0o644)
        guard fd >= 0 else { throw OSError.current() }
        guard flock(fd, LOCK_EX | LOCK_NB) == 0 else {
            let error = OSError.current()
            Foundation.close(fd)
            // Rust's File::try_lock describes contention this way.
            let reason = error.code == EWOULDBLOCK ? "lock acquisition failed because the operation would block" : "\(error)"
            throw HelperError("Memory index is already owned or cannot be locked: \(reason)")
        }
        lockDescriptor = fd
        do { snapshot = try Storage.load(index: index, modelId: memory.modelId) } catch {
            log("Preserving invalid memory snapshot: \(error)")
            let aside = local.appendingPathComponent("\(index.lastPathComponent).invalid-\(Int(Date().timeIntervalSince1970 * 1000))")
            _ = Foundation.rename(index.path, aside.path)
            snapshot = nil
        }
    }

    /// Stops a running sync at its next file, waits for it to leave, then gives up the writer lock:
    /// released any sooner, another process could take the directory while this one is mid-commit.
    func close() {
        state.lock()
        closed = true
        state.unlock()
        syncQueue.sync {}
        state.lock()
        let fd = lockDescriptor
        lockDescriptor = -1
        state.unlock()
        if fd >= 0 { Foundation.close(fd) }
    }

    private func checkOpen() throws {
        state.lock(); defer { state.unlock() }
        if closed { throw HelperError("Memory account closed") }
    }

    // MARK: Status

    func status() -> JSON {
        state.lock(); defer { state.unlock() }
        let count = snapshot?.docs.count ?? 0
        var fields: [String: JSON] = [
            "count": .int(count), "error": lastError.map(JSON.string) ?? .null, "indexing": .bool(syncing),
            "modelId": .string(memory.modelId), "modelLoaded": .bool(memory.modelLoaded),
            "processedFiles": progress.map { .int($0.processed) } ?? .null,
            "totalFiles": progress.map { .int($0.total) } ?? .null,
        ]
        if memory.modelId == Memory.coreMLModelId {
            let current = index.appendingPathComponent("CURRENT")
            let updated = try? current.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate
            fields["indexUpdatedAt"] = updated.map { .string(Storage.timestamp($0)) } ?? .null
        }
        return .object(fields)
    }

    // MARK: Sync

    /// Runs a sync, or joins the one already running. A rebuild cannot join.
    func sync(rebuild: Bool, completion: @escaping (Result<JSON, Error>) -> Void) {
        state.lock()
        if syncing {
            defer { state.unlock() }
            if rebuild { return completion(.failure(HelperError("A memory sync is already running"))) }
            guard waiters.count < Self.maxWaiters else { return completion(.failure(HelperError("Too many waiting sync requests"))) }
            waiters.append(completion)
            return
        }
        syncing = true
        everSynced = true
        waiters = [completion]
        state.unlock()
        syncQueue.async { [self] in
            let result: Result<JSON, Error>
            do { result = .success(try runSync(rebuild: rebuild)) } catch { result = .failure(error) }
            state.lock()
            syncing = false
            progress = nil
            if case .failure(let error) = result {
                lastError = "\(error)"
                log("Memory sync failed: \(error)")
            } else {
                lastError = nil
            }
            let done = waiters
            waiters = []
            state.unlock()
            done.forEach { $0(result) }
        }
    }

    /// Files go in byte order of their paths. A file whose bytes the committed generation already indexed is
    /// skipped; otherwise each chunk is inserted (new id, embedded now and appended) or its record
    /// updated in place (same id, different record), then the file's ids that no longer appear are
    /// removed. Ids of deleted files go last. Each of those, plus a rebuild's reset, is a change; a
    /// checkpoint generation is committed every max(256, size at the last commit / 4) changes, and
    /// the rest at the end. `changed` in the reply counts them all.
    private func runSync(rebuild: Bool) throws -> JSON {
        let files = try sources()
        state.lock()
        let previous = snapshot
        var stamps = rebuild ? [:] : previous?.sources ?? [:]
        if closed { state.unlock(); throw HelperError("Memory account closed") }
        progress = (0, files.count)
        state.unlock()

        let bulk = rebuild || previous == nil
        var embedder: Embedder?
        var work = Working(bulk ? .empty : previous!)
        var generation = previous?.generation ?? 0
        var base = previous?.docs.count ?? 0
        var pending = 0, added = 0, changed = 0
        func change() throws {
            pending += 1
            changed += 1
            guard pending >= max(256, base / 4) else { return }
            generation += 1
            let checkpoint = work.snapshot(generation: generation, sources: stamps)
            try Storage.commit(checkpoint, directory: directory, index: index, modelId: memory.modelId)
            state.lock(); snapshot = checkpoint; state.unlock()
            base = checkpoint.docs.count
            pending = 0
        }

        var present = Set(files.map(\.path))
        stamps = stamps.filter { present.contains($0.key) }
        let idsByPath = work.idsByPath()
        if rebuild { try change() }
        for (index, file) in files.enumerated() {
            defer { state.lock(); progress = (index + 1, files.count); state.unlock() }
            try checkOpen()
            if stamps[file.path]?.file == file.stamp { continue }
            let absolute = directory.appendingPathComponent(file.path)
            guard let (data, fileStamp) = try Self.readSource(at: absolute.path) else {
                log("Skipping unreadable or oversized memory source \(file.path)")
                present.remove(file.path)
                stamps.removeValue(forKey: file.path)
                continue
            }
            let hash = sha256Hex(data), stamp = SourceStamp(file: fileStamp, hash: hash)
            if stamps[file.path]?.hash == hash { stamps[file.path] = stamp; continue }
            stamps.removeValue(forKey: file.path)
            var seen = Set<String>()
            for chunk in Chunker.chunk(path: file.path, text: String(decoding: data, as: UTF8.self)) {
                seen.insert(chunk.id)
                let doc = Doc(id: chunk.id, text: chunk.text, source: chunk.source())
                if let slot = work.slot(chunk.id) {
                    if work.docs[slot].source != doc.source { work.docs[slot] = doc; try change() }
                } else {
                    let model = try embedder ?? (bulk ? memory.makeEmbedder(accelerator: memory.accelerator(of: directory).ifReady) : memory.embedder())
                    embedder = model
                    work.append(doc, try model.embed(doc.text))
                    added += 1
                    try change()
                }
            }
            for id in idsByPath[file.path] ?? [] where !seen.contains(id) && work.remove(id) { try change() }
            stamps[file.path] = stamp
        }
        for path in idsByPath.keys.sorted(by: { Array($0.utf8).lexicographicallyPrecedes(Array($1.utf8)) }) where !present.contains(path) {
            for id in idsByPath[path]! where work.remove(id) { try change() }
        }
        if pending > 0 || previous == nil || stamps != previous?.sources {
            generation += 1
            let final = work.snapshot(generation: generation, sources: stamps)
            try Storage.commit(final, directory: directory, index: index, modelId: memory.modelId)
            state.lock(); snapshot = final; state.unlock()
        }
        state.lock()
        let count = snapshot?.docs.count ?? 0
        state.unlock()
        return syncReply(added: added, changed: changed, count: count, files: present.count)
    }

    private func syncReply(added: Int, changed: Int, count: Int, files: Int) -> JSON {
        .object(["added": .int(added), "changed": .int(changed), "count": .int(count), "files": .int(files)] as [String: JSON])
    }

    /// Every `*.md` regular file under the directory, skipping dot names and symbolic links, in
    /// byte order of their relative paths.
    private static func stamp(_ info: stat) -> String {
        "\(info.st_dev):\(info.st_ino):\(info.st_size):\(info.st_mtimespec.tv_sec):\(info.st_mtimespec.tv_nsec):\(info.st_ctimespec.tv_sec):\(info.st_ctimespec.tv_nsec)"
    }

    private static func stamp(of path: String) -> String? {
        var info = stat()
        guard lstat(path, &info) == 0, info.st_mode & S_IFMT == S_IFREG else { return nil }
        return stamp(info)
    }

    private static func readSource(at path: String) throws -> (Data, String)? {
        for _ in 0..<2 {
            let fd = open(path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK)
            if fd < 0 {
                let error = OSError.current()
                switch error.code {
                case ENOENT, ENOTDIR, EACCES, EPERM, ELOOP: return nil
                case EINTR: continue
                default: throw error
                }
            }
            let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
            defer { try? handle.close() }
            var before = stat(), after = stat()
            guard fstat(fd, &before) == 0 else { throw OSError.current() }
            guard before.st_mode & S_IFMT == S_IFREG, before.st_size <= maxSourceBytes else { return nil }
            let data = try handle.read(upToCount: maxSourceBytes + 1) ?? Data()
            guard fstat(fd, &after) == 0 else { throw OSError.current() }
            let observed = stamp(after)
            if observed == stamp(before), observed == stamp(of: path), data.count == after.st_size {
                return (data, observed)
            }
        }
        throw HelperError("Memory source changed while it was being read. Retry the sync.")
    }

    private func sources() throws -> [(path: String, stamp: String)] {
        var found: [(path: String, stamp: String)] = []
        func walk(_ relative: String) throws {
            let absolute = relative.isEmpty ? directory.path : directory.path + "/" + relative
            guard let dir = opendir(absolute) else {
                if relative.isEmpty { throw OSError.current() }
                return
            }
            defer { closedir(dir) }
            while let entry = readdir(dir) {
                let name = withUnsafeBytes(of: entry.pointee.d_name) { raw in
                    String(decoding: raw.prefix(Int(entry.pointee.d_namlen)), as: UTF8.self)
                }
                if name.hasPrefix(".") { continue }
                let path = relative.isEmpty ? name : relative + "/" + name
                var info = stat()
                guard lstat(directory.path + "/" + path, &info) == 0 else { continue }
                switch info.st_mode & S_IFMT {
                case S_IFDIR: try walk(path)
                case S_IFREG where name.hasSuffix(".md"):
                    if info.st_size <= Self.maxSourceBytes { found.append((path, Self.stamp(info))) }
                    else { log("Skipping oversized memory source \(path)") }
                default: break
                }
            }
        }
        try walk("")
        found.sort { Array($0.path.utf8).lexicographicallyPrecedes(Array($1.path.utf8)) }
        return found
    }

    // MARK: Search

    /// The first search in a process also starts a catch-up sync in the background; with no
    /// snapshot yet it can only report that the index is being built.
    func search(query: String, topK: Int, alpha: Double?) throws -> JSON {
        let started = DispatchTime.now()
        state.lock()
        let catchUp = !everSynced
        state.unlock()
        if catchUp { sync(rebuild: false) { _ in } }
        state.lock()
        let current = snapshot
        let indexing = syncing
        state.unlock()
        guard let current else { throw HelperError("Memory index is being initialized; retry shortly") }
        let docs = try Search.run(snapshot: current, query: query, topK: topK, alpha: alpha, embedder: memory.embedder(),
                                  sparse: sparseIndex(for: current))
        let elapsed = Double(DispatchTime.now().uptimeNanoseconds - started.uptimeNanoseconds) / 1_000_000
        return .object([
            "docs": .array(docs), "indexName": .string(Storage.indexName), "indexing": .bool(indexing),
            "query": .string(query), "timeTakenInMs": .double(elapsed),
        ] as [String: JSON])
    }

    private func sparseIndex(for snapshot: Snapshot) -> SparseIndex {
        state.lock(); defer { state.unlock() }
        if let sparse, sparse.generation == snapshot.generation, sparse.count == snapshot.docs.count { return sparse.index }
        let built = SparseIndex(texts: snapshot.docs.map(\.text))
        sparse = (snapshot.generation, snapshot.docs.count, built)
        return built
    }
}

/// The index while a sync edits it: slots in document order, removed ones left as holes.
private struct Working {
    var docs: [Doc] = []
    private var vectors: [Float] = []
    private var alive: [Bool] = []
    private var slots: [String: Int] = [:]

    init(_ snapshot: Snapshot) {
        docs = snapshot.docs
        vectors = snapshot.vectors
        alive = Array(repeating: true, count: docs.count)
        for (i, doc) in docs.enumerated() { slots[doc.id] = i }
    }

    func slot(_ id: String) -> Int? { slots[id] }

    mutating func append(_ doc: Doc, _ vector: [Float]) {
        slots[doc.id] = docs.count
        docs.append(doc)
        vectors += vector
        alive.append(true)
    }

    /// False when the id isn't indexed (already removed).
    mutating func remove(_ id: String) -> Bool {
        guard let i = slots.removeValue(forKey: id) else { return false }
        alive[i] = false
        return true
    }

    /// Ids per source path, in document order.
    func idsByPath() -> [String: [String]] {
        var out: [String: [String]] = [:]
        for (i, doc) in docs.enumerated() where alive[i] { out[doc.source["path"]?.string ?? "", default: []].append(doc.id) }
        return out
    }

    func snapshot(generation: Int, sources: [String: SourceStamp]) -> Snapshot {
        var s = Snapshot(generation: generation, docs: [], vectors: [], sources: sources)
        let d = Embedder.dimensions
        for i in docs.indices where alive[i] {
            s.docs.append(docs[i])
            s.vectors += vectors[(i * d)..<((i + 1) * d)]
        }
        return s
    }
}
