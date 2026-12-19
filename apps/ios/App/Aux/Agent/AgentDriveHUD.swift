import AuxCore
import SwiftUI

/// Takes the place of the address bar while the agent works in a tab: what it's doing now,
/// a stop button, and the moments it needs you (an OK for a final step, a sign-in, a choice).
/// When it's done, the result stays until you dismiss it.
struct AgentDriveHUD: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette

    var body: some View {
        let agent = model.agent
        VStack(spacing: 10) {
            if let approval = agent.pendingApproval {
                ApprovalPrompt(approval: approval)
                    .motionTransition(.move(edge: .bottom).combined(with: .opacity).combined(with: .scale(scale: 0.96, anchor: .bottom)))
            } else if let question = agent.pendingQuestion {
                QuestionPrompt(question: question)
                    .motionTransition(.move(edge: .bottom).combined(with: .opacity).combined(with: .scale(scale: 0.96, anchor: .bottom)))
            }
            status
        }
        .animation(Motion.bouncy, value: agent.pendingApproval?.id)
        .animation(Motion.bouncy, value: agent.pendingQuestion?.id)
    }

    private var status: some View {
        let agent = model.agent
        let last = agent.messages.last(where: { $0.role == .assistant })
        let failed = last?.error != nil
        let waiting = agent.pendingApproval != nil || agent.pendingQuestion != nil
        return HStack(spacing: 12) {
            AgentOrb(look: model.agentIdentity.look, size: 30, isWorking: agent.isRunning)
            VStack(alignment: .leading, spacing: 1) {
                Text(waiting ? "Needs you" : agent.isRunning ? "Aux is working" : failed ? "Couldn't finish" : "Done")
                    .font(AuxFont.meta)
                    .foregroundStyle(waiting ? RemoteTone.attention(palette.isDark) : failed ? Brand.warningText(isDark: palette.isDark) : palette.inkSecondary)
                Text(detail(last))
                    .font(AuxFont.row)
                    .foregroundStyle(palette.ink)
                    .lineLimit(2)
                    .contentTransition(.opacity)
                    .animation(.easeOut(duration: 0.2), value: detail(last))
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            Button {
                if agent.isRunning {
                    Haptics.close()
                    agent.cancel()
                } else {
                    Haptics.tap()
                    agent.dismissDrive()
                }
            } label: {
                Image(systemName: agent.isRunning ? "stop.fill" : "xmark")
                    .font(.system(size: agent.isRunning ? 13 : 12, weight: .bold))
                    .foregroundStyle(agent.isRunning ? (palette.isDark ? Brand.night : Brand.paper) : palette.ink)
                    .frame(width: 36, height: 36)
                    .background(agent.isRunning ? palette.ink : palette.ink.opacity(0.1), in: .circle)
                    .contentTransition(.symbolEffect(.replace))
            }
            .buttonStyle(.pressable)
            .accessibilityLabel(agent.isRunning ? "Stop" : "Dismiss")
        }
        .padding(.leading, 12)
        .padding(.trailing, 10)
        .padding(.vertical, 10)
        .frame(minHeight: 60)
        .contentShape(.rect)
        .readableGlass(palette, interactive: true, in: .rect(cornerRadius: 30, style: .continuous))
        .onTapGesture {
            Haptics.tap()
            model.showChat(chatID: model.agent.chatID, prompt: nil)
        }
        .accessibilityElement(children: .contain)
        .accessibilityHint("Opens the chat")
    }

    private func detail(_ message: DisplayMessage?) -> String {
        let agent = model.agent
        if agent.isRunning { return agent.activity.isEmpty ? "Getting started" : agent.activity }
        if let error = message?.error { return error }
        return Self.preview(message?.text ?? "")
    }

    /// The answer's opening as plain text: no Markdown marks or citation numbers.
    static func preview(_ markdown: String) -> String {
        var text = markdown
            .replacing(/\[(\d{1,2})\](?!\()/, with: "")
            .replacing(/\[([^\]]+)\]\([^)]*\)/) { String($0.output.1) }
            .replacingOccurrences(of: "**", with: "")
            .replacingOccurrences(of: "`", with: "")
        text = text.split(separator: "\n").map { $0.trimmingCharacters(in: CharacterSet(charactersIn: "#-*> ").union(.whitespaces)) }.filter { !$0.isEmpty }.joined(separator: " ")
        return text.isEmpty ? "Tap to see the chat" : text
    }
}

private struct ApprovalPrompt: View {
    let approval: LinkApproval
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Label {
                Text("Needs you").foregroundStyle(palette.inkSecondary)
            } icon: {
                Image(systemName: "hand.raised.fill").foregroundStyle(RemoteTone.attention(palette.isDark))
            }
            .font(AuxFont.meta)
            Text(approval.title)
                .font(AuxFont.title)
                .foregroundStyle(palette.ink)
            if !approval.detail.isEmpty {
                Text(approval.detail)
                    .font(AuxFont.callout)
                    .foregroundStyle(palette.inkSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            HStack(spacing: 10) {
                Button("Deny") { model.agent.respond(to: approval, allow: false) }
                    .buttonStyle(SecondaryButtonStyle())
                Button("Allow") { model.agent.respond(to: approval, allow: true) }
                    .buttonStyle(PrimaryButtonStyle())
            }
            .padding(.top, 2)
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .readableGlass(palette, in: .rect(cornerRadius: 28, style: .continuous))
    }
}

/// A question from the agent, with whatever answers make sense right here: Continue after
/// signing in, the offered choices, or a jump to the chat to type a reply.
struct QuestionPrompt: View {
    let question: AgentQuestion
    var compact = false
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Label {
                Text(heading).foregroundStyle(palette.inkSecondary)
            } icon: {
                Image(systemName: symbol).foregroundStyle(palette.accentColor)
            }
            .font(AuxFont.meta)
            Text(question.text)
                .font(AuxFont.headline)
                .foregroundStyle(palette.ink)
                .fixedSize(horizontal: false, vertical: true)
            if question.kind == .signIn {
                Text("Tap the sign-in field and choose your password manager, like 1Password, above the keyboard. Aux never sees your password.")
                    .font(AuxFont.callout)
                    .foregroundStyle(palette.inkSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if !question.options.isEmpty {
                FlowRow(spacing: 8) {
                    ForEach(question.options, id: \.self) { option in
                        Button {
                            model.agent.answer(option)
                        } label: {
                            Text(option)
                                .font(AuxFont.row)
                                .foregroundStyle(palette.ink)
                                .multilineTextAlignment(.leading)
                                .fixedSize(horizontal: false, vertical: true)
                                .padding(.horizontal, 14)
                                .padding(.vertical, 9)
                                .frame(minHeight: 38)
                                .background(palette.ink.opacity(0.1), in: .rect(cornerRadius: 19, style: .continuous))
                        }
                        .buttonStyle(.pressable)
                    }
                }
            }
            HStack(spacing: 10) {
                if question.needsPage || question.options.isEmpty {
                    if compact {
                        if question.needsPage, let id = model.agent.drivingTabID {
                            Button("Show page") {
                                model.sheet = nil
                                model.show(id)
                            }
                            .buttonStyle(SecondaryButtonStyle())
                        }
                        Button(question.needsPage ? "I'm done" : "Continue") { model.agent.answer("") }
                            .buttonStyle(PrimaryButtonStyle())
                    } else {
                        Button("Reply") { model.showChat(chatID: model.agent.chatID, prompt: nil) }
                            .buttonStyle(SecondaryButtonStyle())
                        Button(question.needsPage ? "I'm done" : "Continue") { model.agent.answer("") }
                            .buttonStyle(PrimaryButtonStyle())
                    }
                } else if !compact {
                    Button("Something else…") { model.showChat(chatID: model.agent.chatID, prompt: nil) }
                        .font(AuxFont.row)
                        .foregroundStyle(palette.inkSecondary)
                }
            }
            .padding(.top, 2)
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .readableGlass(palette, in: .rect(cornerRadius: 28, style: .continuous))
    }

    private var heading: String {
        switch question.kind {
        case .signIn: "Sign in to continue"
        case .verify: "Quick check needed"
        case .choice: "Your call"
        case .info: "Aux has a question"
        }
    }

    private var symbol: String {
        switch question.kind {
        case .signIn: "key.fill"
        case .verify: "checkmark.shield.fill"
        case .choice: "arrow.triangle.branch"
        case .info: "questionmark.bubble.fill"
        }
    }
}

/// Lays children out left to right, wrapping onto new lines.
struct FlowRow: SwiftUI.Layout {
    var spacing: CGFloat = 8

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let maxWidth = proposal.width ?? .infinity
        let rows = arrange(width: maxWidth, subviews: subviews)
        let height = rows.reduce(0) { $0 + $1.height } + spacing * CGFloat(max(rows.count - 1, 0))
        let width = rows.map(\.width).max() ?? 0
        return CGSize(width: proposal.width ?? width, height: height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var y = bounds.minY
        for row in arrange(width: bounds.width, subviews: subviews) {
            var x = bounds.minX
            for item in row.items {
                subviews[item.index].place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(item.size))
                x += item.size.width + spacing
            }
            y += row.height + spacing
        }
    }

    private func arrange(width: CGFloat, subviews: Subviews) -> [(items: [(index: Int, size: CGSize)], width: CGFloat, height: CGFloat)] {
        let itemProposal = ProposedViewSize(width: width.isFinite ? width : nil, height: nil)
        var rows: [(items: [(index: Int, size: CGSize)], width: CGFloat, height: CGFloat)] = []
        var current: (items: [(index: Int, size: CGSize)], width: CGFloat, height: CGFloat) = ([], 0, 0)
        for index in subviews.indices {
            let measured = subviews[index].sizeThatFits(itemProposal)
            let clampedWidth = width.isFinite ? min(measured.width, width) : measured.width
            let size = CGSize(width: clampedWidth, height: measured.height)
            let needed = current.items.isEmpty ? size.width : current.width + spacing + size.width
            if needed > width, !current.items.isEmpty {
                rows.append(current)
                current = ([(index, size)], size.width, size.height)
            } else {
                current = (current.items + [(index, size)], needed, max(current.height, size.height))
            }
        }
        if !current.items.isEmpty { rows.append(current) }
        return rows
    }
}

/// A thin, slow edge of light around the screen while the agent has the wheel. It dims and
/// holds still while the agent waits for you.
struct AgentGlow: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        let colors = AgentOrb.colors(for: model.agentIdentity.look, palette: palette).map { Color($0) } + [palette.accentColor]
        let waiting = model.agent.pendingApproval != nil || model.agent.pendingQuestion != nil
        // Close to the screen's own corners: about 56pt on current iPhones, 18pt on iPad.
        let edge = RoundedRectangle(cornerRadius: UIDevice.current.userInterfaceIdiom == .pad ? 18 : 56, style: .continuous)
        TurningGradient(colors: colors + [colors[0]], turning: !reduceMotion && !waiting && scenePhase == .active)
        .mask {
            ZStack {
                edge.strokeBorder(lineWidth: 6)
                    .blur(radius: 6)
                    .opacity(0.35)
                edge.strokeBorder(lineWidth: 2)
            }
        }
        .opacity(waiting ? 0.2 : 1)
        .animation(.easeInOut(duration: 0.45), value: waiting)
        .ignoresSafeArea()
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

/// A conic gradient, drawn once, that Core Animation turns every 12 seconds. The render server
/// does the spinning, so the app does no work per frame; stopping holds the angle it reached.
private struct TurningGradient: UIViewRepresentable {
    var colors: [Color]
    var turning: Bool

    func makeUIView(context: Context) -> GradientView { GradientView() }

    func updateUIView(_ view: GradientView, context: Context) {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        view.gradient.colors = colors.map { UIColor($0).cgColor }
        CATransaction.commit()
        view.setTurning(turning)
    }

    final class GradientView: UIView {
        let gradient = CAGradientLayer()
        private static let spin = "spin"

        override init(frame: CGRect) {
            super.init(frame: frame)
            isUserInteractionEnabled = false
            gradient.type = .conic
            gradient.startPoint = CGPoint(x: 0.5, y: 0.5)
            gradient.endPoint = CGPoint(x: 1, y: 0.5)
            layer.addSublayer(gradient)
        }

        required init?(coder: NSCoder) { nil }

        override func layoutSubviews() {
            super.layoutSubviews()
            // Wide enough to cover the corners at every angle.
            let side = hypot(bounds.width, bounds.height)
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            gradient.bounds = CGRect(x: 0, y: 0, width: side, height: side)
            gradient.position = CGPoint(x: bounds.midX, y: bounds.midY)
            CATransaction.commit()
        }

        func setTurning(_ turning: Bool) {
            let running = gradient.animation(forKey: Self.spin) != nil
            if turning, !running {
                let angle = gradient.value(forKeyPath: "transform.rotation.z") as? Double ?? 0
                let spin = CABasicAnimation(keyPath: "transform.rotation.z")
                spin.fromValue = angle
                spin.toValue = angle + 2 * .pi
                spin.duration = 12
                spin.repeatCount = .infinity
                spin.isRemovedOnCompletion = false
                gradient.add(spin, forKey: Self.spin)
            } else if !turning, running {
                let angle = gradient.presentation()?.value(forKeyPath: "transform.rotation.z") as? Double ?? 0
                CATransaction.begin()
                CATransaction.setDisableActions(true)
                gradient.setValue(angle, forKeyPath: "transform.rotation.z")
                gradient.removeAnimation(forKey: Self.spin)
                CATransaction.commit()
            }
        }
    }
}
