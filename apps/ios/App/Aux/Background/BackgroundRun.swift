import AuxCore
import BackgroundTasks
import UIKit

/// Keeps work the user started, like the agent driving a tab, going after they lock the phone or
/// switch apps. iOS shows its progress on the Lock Screen and can stop it when it needs to.
@MainActor
final class BackgroundRun {
    static let prefix = "\(AuxIdentity.namespace).ios.task"

    private static var live: [String: BackgroundRun] = [:]

    let identifier: String
    private var title: String
    private var subtitle: String
    private var total: Int64
    private var completed: Int64 = 0
    private var task: BGContinuedProcessingTask?
    private var fallback: UIBackgroundTaskIdentifier = .invalid
    private var finished = false
    /// Called when iOS stops the run before it's done.
    var onExpire: (() -> Void)?

    private init(title: String, subtitle: String, total: Int64) {
        identifier = "\(Self.prefix).\(UUID().uuidString.prefix(8))"
        self.title = title
        self.subtitle = subtitle
        self.total = total
    }

    /// Starts a run while Aux is on screen. `total` is how many steps the work might take.
    static func begin(title: String, subtitle: String, total: Int64 = 20) -> BackgroundRun {
        let run = BackgroundRun(title: title, subtitle: subtitle, total: total)
        live[run.identifier] = run
        // Each run registers its own identifier right before submitting. A single wildcard handler
        // isn't matched on device, and submitting an identifier with no handler aborts the app
        // instead of throwing.
        let registered = BGTaskScheduler.shared.register(forTaskWithIdentifier: run.identifier, using: .main) { task in
            MainActor.assumeIsolated {
                guard let task = task as? BGContinuedProcessingTask, let run = live[task.identifier] else {
                    task.setTaskCompleted(success: false)
                    return
                }
                run.attach(task)
            }
        }
        if registered {
            let request = BGContinuedProcessingTaskRequest(identifier: run.identifier, title: title, subtitle: subtitle)
            request.strategy = .fail
            do {
                try BGTaskScheduler.shared.submit(request)
            } catch {
                #if DEBUG
                print("[background] continued processing unavailable: \(error)")
                #endif
            }
        }
        // A short grace period too, for when continued processing isn't available.
        run.fallback = UIApplication.shared.beginBackgroundTask(withName: title) { [weak run] in
            MainActor.assumeIsolated {
                guard let run else { return }
                if run.task == nil {
                    run.onExpire?()
                    run.finish(success: false)
                } else {
                    run.endFallback()
                }
            }
        }
        return run
    }

    private func attach(_ task: BGContinuedProcessingTask) {
        self.task = task
        task.progress.totalUnitCount = total
        task.progress.completedUnitCount = completed
        task.updateTitle(title, subtitle: subtitle)
        task.expirationHandler = { [weak self] in
            // BGTask.expirationHandler executes on an arbitrary queue even when registered on .main.
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.onExpire?()
                self.finish(success: false)
            }
        }
        if finished { task.setTaskCompleted(success: true) }
    }

    /// One more step done, with what's happening now.
    func step(_ subtitle: String) {
        guard !finished else { return }
        self.subtitle = subtitle
        completed = min(completed + 1, total - 1)
        task?.progress.completedUnitCount = completed
        task?.updateTitle(title, subtitle: subtitle)
    }

    func waiting(_ subtitle: String) {
        guard !finished else { return }
        self.subtitle = subtitle
        task?.updateTitle(title, subtitle: subtitle)
    }

    func finish(success: Bool) {
        guard !finished else { return }
        finished = true
        if let task {
            task.progress.completedUnitCount = total
            task.setTaskCompleted(success: success)
        }
        BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: identifier)
        Self.live[identifier] = nil
        endFallback()
    }

    private func endFallback() {
        guard fallback != .invalid else { return }
        UIApplication.shared.endBackgroundTask(fallback)
        fallback = .invalid
    }
}
