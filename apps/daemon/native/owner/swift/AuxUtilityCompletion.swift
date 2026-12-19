import Foundation

/// Each asynchronous request owns its job through the callback, even when its caller has left.
final class AuxUtilityCompletion<Value>: @unchecked Sendable {
    private let signal = DispatchSemaphore(value: 0)
    private let lock = NSLock()
    private let job: AuxOSJobToken
    private var answer: Value?

    private init(job: AuxOSJobToken) {
        self.job = job
    }

    func finish(_ value: Value) {
        lock.withLock {
            guard answer == nil else { return }
            answer = value
            job.complete()
            signal.signal()
        }
    }

    func write(_ effect: () -> Bool) -> Bool {
        job.withWrite(effect) ?? false
    }

    /// A denied start has no callback. Once started, only the callback proves completion.
    static func request(
        in custody: AuxOSJobCustody,
        kind: AuxOSJobKind,
        timeout: TimeInterval,
        cancel: (() -> Void)? = nil,
        start: (AuxUtilityCompletion) -> Void
    ) -> Value? {
        guard let job = custody.begin(kind) else { return nil }
        let completion = AuxUtilityCompletion(job: job)
        guard job.performIfAdmitted({ start(completion) }) != nil else {
            job.complete()
            return nil
        }
        if completion.signal.wait(timeout: .now() + timeout) == .success {
            return completion.lock.withLock { completion.answer }
        }
        if let cancel {
            job.requestCancellation()
            job.performCancellation(cancel)
        } else {
            job.markTimedOut()
        }
        return nil
    }
}
