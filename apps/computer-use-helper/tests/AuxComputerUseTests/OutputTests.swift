import Foundation
import Testing
@testable import AuxComputerUse

@Test func interruptedAndPartialWritesKeepTheWholeLineInOrder() {
    let line = Data("one 🟠 line\n".utf8)
    var calls = 0, received = Data()
    let sent = Output.writeAll(line, to: STDOUT_FILENO) { _, bytes, count in
        calls += 1
        if calls == 2 { errno = EINTR; return -1 }
        let n = min(3, count)
        received.append(Data(bytes: bytes, count: n))
        return n
    }
    #expect(sent)
    #expect(received == line)
}

@Test func closedOutputDoesNotAbortOrRetryForever() {
    for fd in [STDOUT_FILENO, STDERR_FILENO] {
        var calls = 0
        let sent = Output.writeAll(Data([1]), to: fd) { _, _, _ in
            calls += 1
            errno = EPIPE
            return -1
        }
        #expect(!sent)
        #expect(calls == 1)
    }
    #expect(!Output.writeAll(Data([1]), to: -1))
}
