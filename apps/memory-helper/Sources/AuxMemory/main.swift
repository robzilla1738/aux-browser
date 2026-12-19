import Foundation
import Synchronization

// aux-memory <modelDirectory> <onnxRuntimeLibrary|"">
//
// Newline-delimited JSON over stdio (docs/spec/memory-helper.md 1.5). A request the protocol
// can't parse is fatal (exit 1); stdin EOF ends the process at once. Every way out (those two,
// `shutdown`, SIGTERM) first lets a model load in progress finish (`ModelCache`). Besides replies,
// it writes `{"event":"compile-lock","waiting":true}` when its model load starts waiting for
// another helper's, and `false` when that wait ends.

setvbuf(stdout, nil, _IOFBF, 1 << 16)
signal(SIGPIPE, SIG_IGN)

let arguments = CommandLine.arguments
guard arguments.count >= 2 else {
    log("Expected model directory")
    exit(1)
}
guard SparseText.available else {
    log("Invalid local model tokenizer")
    exit(1)
}

let memory: Memory
do { memory = try Memory(modelDirectory: URL(fileURLWithPath: arguments[1], isDirectory: true)) } catch {
    log("\(error)")
    exit(1)
}

/// Ends the process once no model load is in progress, never in the middle of one.
func end(_ code: Int32) -> Never {
    memory.cache.end()
    exit(code)
}
signal(SIGTERM, SIG_IGN)
let terminate = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())
terminate.setEventHandler {
    memory.cache.end()
    signal(SIGTERM, SIG_DFL)
    raise(SIGTERM)
}
terminate.resume()

let output = NSLock()
func reply(_ id: UInt64, _ result: Result<JSON, Error>) {
    switch result {
    case .success(let value): send(.object([("id", .uint(id)), ("result", value)]))
    case .failure(let error): send(.object([("error", .string("\(error)")), ("id", .uint(id))]))
    }
}

func send(_ line: JSON) {
    var text = line.serialized
    text += "\n"
    output.lock()
    fputs(text, stdout)
    fflush(stdout)
    output.unlock()
}

// While a model load here waits for another helper's, the client doesn't count the wait against the requests it holds up.
memory.cache.onWaiting = { waiting in send(.object([("event", .string("compile-lock")), ("waiting", .bool(waiting))])) }

let work = DispatchQueue(label: "aux.memory.requests", attributes: .concurrent)
// Opening an account loads its whole snapshot, so a sync opens it here, off the thread that reads
// requests; one at a time, so syncs still start in the order they arrived.
let syncStarts = DispatchQueue(label: "aux.memory.sync-starts")

func handle(_ request: Request) {
    let id = request.id
    switch request.command {
    case .shutdown:
        reply(id, .success(.object([("shutdown", .bool(true))])))
        end(0)
    case .sync(let directory, let rebuild):
        syncStarts.async {
            do { try memory.account(directory).sync(rebuild: rebuild) { reply(id, $0) } } catch { reply(id, .failure(error)) }
        }
    default:
        work.async {
            reply(id, Result {
                switch request.command {
                case .status(let directory): return try memory.account(directory).status()
                case .close(let directory): try memory.close(directory); return .object([(String, JSON)]())
                case .search(let directory, let query, let topK, let alpha):
                    guard query.utf8.count <= 65_536, topK <= 100, alpha?.isFinite ?? true else {
                        throw HelperError("Invalid memory search bounds")
                    }
                    return try memory.account(directory).search(query: query, topK: topK, alpha: alpha)
                case .embed(let text): return .array(try memory.embedder().embed(text).map { .double(Double($0)) })
                case .querySignals(let text, let context, let directory):
                    guard text.utf8.count <= 2048, context.utf8.count <= 2048 else { throw HelperError("Invalid launcher signal bounds") }
                    // The router (CPU + Neural Engine once proven, else CPU) and the embedder (CPU) are independent
                    // models, each serialized by its own lock, so the two inferences run in parallel; the values are the
                    // same bit for bit as running one after the other, and the first failure is the same one
                    // the serial order would have thrown.
                    let classification = Mutex<Result<[Float], Error>?>(nil)
                    let pair = DispatchGroup()
                    DispatchQueue.global().async(group: pair) {
                        let result = Result { try memory.intentRouter(directory: directory).classify("\(context) \(text)") }
                        classification.withLock { $0 = result }
                    }
                    let embedding = Result { try memory.embedder().embed64(text) }
                    pair.wait()
                    let probs = try classification.withLock { try $0!.get() }
                    let sq8 = IntentRouter.quantizeSq8(try embedding.get())
                    return .object([
                        "intentProbs": .array(probs.map { .double(Double($0)) }),
                        "scale": .double(Double(sq8.scale)),
                        "vectorSq8": .string(sq8.base64),
                    ])
                case .embedBatch(let texts):
                    guard texts.count >= 1, texts.count <= 32, texts.allSatisfy({ $0.utf8.count <= 2048 }) else { throw HelperError("Invalid launcher embedding batch bounds") }
                    return .array(try texts.map { text in
                        let sq8 = IntentRouter.quantizeSq8(try memory.embedder().embed64(text))
                        return .object(["scale": .double(Double(sq8.scale)), "vectorSq8": .string(sq8.base64)])
                    })
                case .chunk(let path, let text): return .array(Chunker.chunk(path: path, text: text).map { $0.source(includingText: true) })
                case .accelerator(let directory, let probe): return try memory.accelerator(directory, probe: probe)
                case .sync, .shutdown: fatalError("handled above")
                }
            })
        }
    }
}

// Read lines from stdin; each must be a complete request of at most 1 MiB.
let limit = 1 << 20
var pending: [UInt8] = []
var buffer = [UInt8](repeating: 0, count: 1 << 16)
while true {
    let n = read(0, &buffer, buffer.count)
    if n < 0 { if errno == EINTR { continue }; end(1) }
    if n == 0 {
        if pending.isEmpty { end(0) }
        log("Truncated memory request")
        end(1)
    }
    pending += buffer[0..<n]
    while let newline = pending.firstIndex(of: 0x0A) {
        let line = Array(pending[..<newline])
        pending.removeSubrange(...newline)
        do { handle(try Request(line)) } catch {
            log("\(error)")
            end(1)
        }
    }
    if pending.count > limit {
        log("Memory request exceeds size limit")
        end(1)
    }
}
