import AuxCore
import SwiftUI

struct BrowseProgress: View {
    let run: BrowseRun
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var title: String {
        switch run.phase {
        case .searching: "Searching the web"
        case .reading: "Reading the best sources"
        case .writing: "Putting it together"
        case .done: "Research complete"
        case .paused: "Research paused"
        case .failed: "Couldn't finish research"
        }
    }

    var body: some View {
        VStack(spacing: 16) {
            if run.isWorking {
                orbit
                    .frame(height: 204)
                    .accessibilityHidden(true)
                    .motionTransition(.scale(scale: 0.85).combined(with: .opacity))
            }
            HStack(spacing: 10) {
                if !run.isWorking {
                    Image(systemName: run.phase == .done ? "checkmark.circle.fill" : "exclamationmark.circle")
                        .foregroundStyle(run.phase == .done ? palette.accentColor : palette.inkSecondary)
                }
                VStack(alignment: run.isWorking ? .center : .leading, spacing: 5) {
                    Text(title)
                        .font(AuxFont.headline)
                        .foregroundStyle(palette.ink)
                    Text(detail)
                        .font(AuxFont.meta)
                        .foregroundStyle(palette.inkSecondary)
                        .multilineTextAlignment(run.isWorking ? .center : .leading)
                        .contentTransition(.numericText())
                }
                if !run.isWorking { Spacer(minLength: 0) }
            }
            if run.isWorking {
                stages
                if !run.sources.isEmpty {
                    sourceList
                        .motionTransition(.opacity.combined(with: .move(edge: .top)))
                }
                Text("You can leave Aux while it works. You'll get a notification when it's ready.")
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.inkTertiary)
                    .multilineTextAlignment(.center)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(20)
        .background(palette.card, in: .rect(cornerRadius: 24))
        .overlay(RoundedRectangle(cornerRadius: 24).strokeBorder(palette.hairline))
        .animation(Motion.glide, value: run.isWorking)
    }

    private var detail: String {
        switch run.phase {
        case .searching: "Finding useful pages, not just snippets"
        case .reading: "\(run.readCount) of \(run.sources.count) sources read"
        case .writing: "An answer grounded in \(run.readCount) sources"
        case .done: "\(run.readCount) sources read · Links below"
        case .paused: "Your progress is saved on this device"
        case .failed: "Try again, or open the search results"
        }
    }

    private var stage: Int {
        switch run.phase {
        case .searching: 0
        case .reading: 1
        case .writing: 2
        default: 3
        }
    }

    /// Search, read, write: where the run is.
    private var stages: some View {
        HStack(spacing: 8) {
            ForEach(Array(["Search", "Read", "Write"].enumerated()), id: \.offset) { index, label in
                VStack(spacing: 6) {
                    Capsule()
                        .fill(index < stage ? palette.accentColor : palette.hairline)
                        .overlay(alignment: .leading) {
                            if index == stage {
                                Capsule()
                                    .fill(palette.accentColor)
                                    .phaseAnimator(reduceMotion ? [0.7] : [0.35, 1]) { view, opacity in view.opacity(opacity) } animation: { _ in .easeInOut(duration: 0.9) }
                            }
                        }
                        .frame(height: 4)
                    Text(label)
                        .font(AuxFont.label)
                        .foregroundStyle(index <= stage ? palette.ink : palette.inkTertiary)
                }
            }
        }
        .padding(.horizontal, 6)
        .animation(Motion.snappy, value: stage)
    }

    private var sourceList: some View {
        VStack(spacing: 0) {
            ForEach(run.sources) { source in
                HStack(spacing: 10) {
                    FaviconView(url: source.url, size: 18, cornerRadius: 5)
                    VStack(alignment: .leading, spacing: 0) {
                        Text(source.title)
                            .font(AuxFont.meta)
                            .foregroundStyle(source.state == .skipped ? palette.inkTertiary : palette.ink)
                            .lineLimit(1)
                        Text(OmniboxInput.displayHost(source.url))
                            .font(AuxFont.label)
                            .foregroundStyle(palette.inkTertiary)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 8)
                    stateMark(source.state)
                        .frame(width: 18, height: 18)
                }
                .padding(.vertical, 8)
                if source.id != run.sources.last?.id {
                    Divider().overlay(palette.hairline)
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 2)
        .background(palette.background.opacity(0.6), in: .rect(cornerRadius: 16, style: .continuous))
        .animation(Motion.snappy, value: run.sources)
    }

    @ViewBuilder
    private func stateMark(_ state: BrowseRun.Source.State) -> some View {
        switch state {
        case .waiting:
            Circle().strokeBorder(palette.hairline, lineWidth: 1.5)
        case .reading:
            ProgressView().controlSize(.small).tint(palette.accentColor)
        case .read:
            Image(systemName: "checkmark.circle.fill")
                .font(.system(size: 16))
                .foregroundStyle(palette.accentColor)
                .motionTransition(.scale.combined(with: .opacity))
        case .skipped:
            Image(systemName: "minus.circle")
                .font(.system(size: 15))
                .foregroundStyle(palette.inkTertiary)
        }
    }

    private var orbit: some View {
        let turning = !reduceMotion && run.phase != .writing
        return ZStack {
            // A fresh ring when it stops, since a running repeat can't be paused in place.
            OrbitRing(turning: turning) { sourceCircle(at: $0) }
                .id(turning)
            AgentOrb(look: model.agentIdentity.look, size: 58, isWorking: true)
        }
        .overlay(alignment: .bottomTrailing) {
            if run.sources.count > 6 {
                Text("\(run.sources.count) sources")
                    .font(AuxFont.label.weight(.medium))
                    .monospacedDigit()
                    .foregroundStyle(palette.inkSecondary)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 4)
                    .background(palette.background.opacity(0.9), in: .capsule)
                    .overlay(Capsule().strokeBorder(palette.hairline))
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    @ViewBuilder
    private func sourceCircle(at index: Int) -> some View {
        if index < run.sources.count {
            let source = run.sources[index]
            FaviconView(url: source.url, size: 30, cornerRadius: 15)
                .padding(9)
                .background(palette.background, in: .circle)
                .overlay(Circle().strokeBorder(source.state == .reading ? palette.accentColor : palette.hairline, lineWidth: source.state == .reading ? 2 : 1))
                .overlay(alignment: .bottomTrailing) {
                    if source.state == .read {
                        Image(systemName: "checkmark.circle.fill")
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(palette.accentColor)
                            .background(palette.background, in: .circle)
                    }
                }
                .opacity(source.state == .skipped ? 0.3 : 1)
                .scaleEffect(source.state == .reading ? 1.08 : 1)
                .animation(Motion.bouncy, value: source.state)
        } else {
            Image(systemName: "globe")
                .font(.system(size: 21, weight: .light))
                .foregroundStyle(palette.inkTertiary)
                .frame(width: 46, height: 46)
                .background(palette.background, in: .circle)
                .overlay(Circle().strokeBorder(palette.hairline))
        }
    }
}

/// Six places on a dashed ring that turns once every two and a half minutes. The ring turns as
/// one animation and each place turns back, so nothing redraws per frame and icons stay upright.
private struct OrbitRing<Place: View>: View {
    var turning: Bool
    @ViewBuilder var place: (Int) -> Place
    @Environment(\.palette) private var palette
    @State private var turn: Double = 0

    var body: some View {
        ZStack {
            Circle()
                .stroke(palette.hairline, style: StrokeStyle(lineWidth: 1, dash: [3, 6]))
                .frame(width: 160, height: 160)
            ForEach(0..<6, id: \.self) { index in
                let angle = Double(index) * .pi / 3
                place(index)
                    .rotationEffect(.radians(-turn))
                    .offset(x: cos(angle) * 80, y: sin(angle) * 80)
            }
        }
        .rotationEffect(.radians(turn))
        .onAppear {
            guard turning else { return }
            withAnimation(.linear(duration: 48 * .pi).repeatForever(autoreverses: false)) { turn = 2 * .pi }
        }
    }
}
