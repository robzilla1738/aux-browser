import AuxCore
import AuxRemote
import SwiftUI

/// Who talks to whom: each member a node, the coordinator in the middle, and a line for each pair that mention each
/// other, thicker the more they do. Tap a member to see their posts in the feed.
struct SwarmGraphView: View {
    var swarmID: String
    var show: (SwarmRichText.Target) -> Void

    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var selected: String?

    private var store: SwarmStore { model.swarm }
    private var detail: SwarmDetail? { store.details[swarmID] }

    var body: some View {
        let edges = store.edges(swarmID)
        let nodes = graphNodes(edges: edges)
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                if detail == nil {
                    LoadingSkeleton(.rows, count: 5)
                        .padding(.top, 8)
                } else if nodes.count < 2 {
                    empty
                } else {
                    canvas(nodes: nodes, edges: edges)
                        .frame(height: typeSize.isAccessibilitySize ? 300 : 380)
                        .workspaceCard(cornerRadius: 24)
                    if let selected {
                        selection(selected, edges: edges)
                            .motionTransition(.move(edge: .bottom).combined(with: .opacity))
                    }
                    if !edges.isEmpty {
                        SectionLabel(text: "Who mentions whom")
                            .padding(.top, 4)
                        edgeList(edges)
                    }
                }
            }
            .frame(maxWidth: Layout.panel, alignment: .leading)
            .padding(.horizontal, 20)
            .padding(.top, 4)
            .padding(.bottom, 28)
            .frame(maxWidth: .infinity)
            .animation(Motion.snappy, value: selected)
        }
    }

    // MARK: Nodes

    struct Node: Identifiable, Hashable {
        var name: String
        var role: SwarmMember.Role?
        var state: SwarmMember.State?
        var weight: Int
        var id: String { name }
    }

    private func graphNodes(edges: [SwarmEdge]) -> [Node] {
        var nodes: [Node] = []
        var weights: [String: Int] = [:]
        for edge in edges {
            weights[edge.from.lowercased(), default: 0] += edge.count
            weights[edge.to.lowercased(), default: 0] += edge.count
        }
        for member in detail?.members ?? [] where member.isLive || weights[member.name.lowercased()] != nil {
            nodes.append(Node(name: member.name, role: member.role, state: member.state, weight: weights[member.name.lowercased()] ?? 0))
        }
        if let you = weights["you"] {
            nodes.append(Node(name: "you", role: nil, state: nil, weight: you))
        }
        return nodes
    }

    /// The coordinator in the middle, everyone else on an ellipse around it, you at the bottom.
    private func positions(_ nodes: [Node], in size: CGSize) -> [String: CGPoint] {
        let center = CGPoint(x: size.width / 2, y: size.height / 2)
        var points: [String: CGPoint] = [:]
        let hub = nodes.first { $0.role == .coordinator }
        if let hub { points[hub.name] = center }
        let ring = nodes.filter { $0.name != hub?.name && $0.name != "you" }
            .sorted { ($0.role == .worker ? 0 : 1, $0.name) < ($1.role == .worker ? 0 : 1, $1.name) }
        let hasYou = nodes.contains { $0.name == "you" }
        let rx = size.width / 2 - 48, ry = size.height / 2 - 40
        if hasYou { points["you"] = CGPoint(x: center.x, y: center.y + ry) }
        // Leave the bottom of the ellipse for you.
        let slots = ring.count + (hasYou ? 1 : 0)
        for (index, node) in ring.enumerated() {
            let step = Double(index + (hasYou ? 1 : 0)) + (hasYou ? 0 : 0.5)
            let angle = .pi / 2 + step / Double(max(1, slots)) * 2 * .pi
            points[node.name] = CGPoint(x: center.x + CGFloat(cos(angle)) * rx, y: center.y + CGFloat(sin(angle)) * ry)
        }
        return points
    }

    private func radius(_ node: Node, max top: Int) -> CGFloat {
        let base: CGFloat = node.role == .coordinator ? 24 : 18
        guard top > 0 else { return base }
        return base + CGFloat(node.weight) / CGFloat(top) * 8
    }

    // MARK: Canvas

    private func canvas(nodes: [Node], edges: [SwarmEdge]) -> some View {
        GeometryReader { geometry in
            let size = geometry.size
            let points = positions(nodes, in: size)
            let top = nodes.map(\.weight).max() ?? 0
            let heaviest = edges.map(\.count).max() ?? 1
            TimelineView(.animation(minimumInterval: 1 / 30, paused: reduceMotion)) { context in
                let phase = reduceMotion ? 0 : CGFloat(context.date.timeIntervalSinceReferenceDate * 14)
                Canvas { canvas, _ in
                    for edge in edges {
                        guard let from = point(edge.from, in: points), let to = point(edge.to, in: points) else { continue }
                        drawEdge(edge, from: from, to: to, heaviest: heaviest, phase: phase, into: &canvas)
                    }
                    for node in nodes {
                        guard let at = points[node.name] else { continue }
                        drawNode(node, at: at, radius: radius(node, max: top), into: &canvas)
                    }
                }
            }
            .contentShape(.rect)
            .onTapGesture { location in
                let hit = nodes.min { distance(points[$0.name], location) < distance(points[$1.name], location) }
                guard let hit, distance(points[hit.name], location) < radius(hit, max: top) + 22 else {
                    selected = nil
                    return
                }
                Haptics.tick()
                selected = selected == hit.name ? nil : hit.name
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilitySummary(nodes: nodes, edges: edges))
        .accessibilityHint("The list below names each pair.")
    }

    private func point(_ name: String, in points: [String: CGPoint]) -> CGPoint? {
        points[name] ?? points.first { $0.key.lowercased() == name.lowercased() }?.value
    }

    private func distance(_ point: CGPoint?, _ location: CGPoint) -> CGFloat {
        guard let point else { return .infinity }
        return hypot(point.x - location.x, point.y - location.y)
    }

    private func involves(_ edge: SwarmEdge, _ name: String?) -> Bool {
        guard let name else { return true }
        return edge.from.lowercased() == name.lowercased() || edge.to.lowercased() == name.lowercased()
    }

    private func drawEdge(_ edge: SwarmEdge, from: CGPoint, to: CGPoint, heaviest: Int, phase: CGFloat, into canvas: inout GraphicsContext) {
        let lit = involves(edge, selected)
        let weight = CGFloat(edge.count) / CGFloat(max(1, heaviest))
        let width = 1 + weight * 4
        // Bend each line a little so a pair's two directions don't sit on top of each other.
        let mid = CGPoint(x: (from.x + to.x) / 2, y: (from.y + to.y) / 2)
        let dx = to.x - from.x, dy = to.y - from.y
        let length = max(1, hypot(dx, dy))
        let bend: CGFloat = 18
        let control = CGPoint(x: mid.x - dy / length * bend, y: mid.y + dx / length * bend)
        var path = Path()
        path.move(to: from)
        path.addQuadCurve(to: to, control: control)
        let color = SwarmTint.fill(for: edge.from).opacity(lit ? 0.35 + 0.45 * Double(weight) : 0.08)
        canvas.stroke(path, with: .color(color), style: StrokeStyle(lineWidth: width, lineCap: .round))
        if lit, !reduceMotion {
            canvas.stroke(path, with: .color(SwarmTint.fill(for: edge.from).opacity(0.9)),
                          style: StrokeStyle(lineWidth: max(1.5, width * 0.6), lineCap: .round, dash: [2, 14], dashPhase: -phase))
        }
        // An arrowhead short of the target's circle.
        let t: CGFloat = 0.78
        let tip = CGPoint(x: (1 - t) * (1 - t) * from.x + 2 * (1 - t) * t * control.x + t * t * to.x,
                          y: (1 - t) * (1 - t) * from.y + 2 * (1 - t) * t * control.y + t * t * to.y)
        let tangent = CGPoint(x: 2 * (1 - t) * (control.x - from.x) + 2 * t * (to.x - control.x),
                              y: 2 * (1 - t) * (control.y - from.y) + 2 * t * (to.y - control.y))
        let angle = atan2(tangent.y, tangent.x)
        let size: CGFloat = 5 + width
        var head = Path()
        head.move(to: tip)
        head.addLine(to: CGPoint(x: tip.x - cos(angle - 0.45) * size, y: tip.y - sin(angle - 0.45) * size))
        head.addLine(to: CGPoint(x: tip.x - cos(angle + 0.45) * size, y: tip.y - sin(angle + 0.45) * size))
        head.closeSubpath()
        canvas.fill(head, with: .color(color))
    }

    private func drawNode(_ node: Node, at center: CGPoint, radius r: CGFloat, into canvas: inout GraphicsContext) {
        let dimmed = selected != nil && selected?.lowercased() != node.name.lowercased()
        var context = canvas
        context.opacity = dimmed ? 0.45 : 1
        let rect = CGRect(x: center.x - r, y: center.y - r, width: r * 2, height: r * 2)
        let fill = node.name == "you" ? palette.ink.opacity(0.75) : SwarmTint.fill(for: node.name)
        if selected?.lowercased() == node.name.lowercased() {
            context.fill(Path(ellipseIn: rect.insetBy(dx: -7, dy: -7)), with: .color(fill.opacity(0.2)))
        }
        context.fill(Path(ellipseIn: rect), with: .color(fill))
        if let state = node.state {
            context.stroke(Path(ellipseIn: rect.insetBy(dx: -3, dy: -3)), with: .color(SwarmTone.state(state, palette)), lineWidth: 2)
        }
        let rgb = node.name == "you" ? palette.base : SwarmTint.rgb(for: node.name)
        let glyph = rgb.contrastingGlyph
        // The same mark as the member's avatar everywhere else.
        let mark = SwarmAvatar.symbol(for: node.name, role: node.role).map { Text(Image(systemName: $0)) }
            ?? Text(SwarmAvatar.monogram(for: node.name))
        context.draw(mark
            .font(.system(size: max(11, r * 0.62), weight: .semibold))
            .foregroundStyle(node.name == "you" ? palette.background : Color(glyph)), at: center)
        // The name sits on a small plate of the card's color so an edge passing under it never cuts through the letters.
        let name = context.resolve(Text(node.name).font(AuxFont.label).foregroundStyle(palette.inkSecondary))
        let size = name.measure(in: CGSize(width: 160, height: 40))
        let labelCenter = CGPoint(x: center.x, y: center.y + r + 12)
        let plate = CGRect(x: labelCenter.x - size.width / 2 - 5, y: labelCenter.y - size.height / 2 - 1.5,
                           width: size.width + 10, height: size.height + 3)
        let platePath = Path(roundedRect: plate, cornerRadius: plate.height / 2)
        context.fill(platePath, with: .color(palette.background))
        context.fill(platePath, with: .color(palette.workspaceCardFill))
        context.draw(name, at: labelCenter)
    }

    private func accessibilitySummary(nodes: [Node], edges: [SwarmEdge]) -> String {
        let busiest = edges.first.map { "Most mentions: \($0.from) to \($0.to), \($0.count) times." } ?? "No mentions yet."
        return "Mention graph of \(nodes.count) members. \(busiest)"
    }

    // MARK: Below the graph

    private func selection(_ name: String, edges: [SwarmEdge]) -> some View {
        let out = edges.filter { $0.from.lowercased() == name.lowercased() }.reduce(0) { $0 + $1.count }
        let inbound = edges.filter { $0.to.lowercased() == name.lowercased() }.reduce(0) { $0 + $1.count }
        let member = detail?.member(name)
        return HStack(spacing: 12) {
            SwarmAvatar(name: name, role: member?.role, state: member?.state, size: 36)
            VStack(alignment: .leading, spacing: 2) {
                Text(name)
                    .font(AuxFont.headline)
                    .foregroundStyle(SwarmTint.text(for: name, on: palette))
                Text("Mentions others \(out)× · mentioned \(inbound)×")
                    .font(AuxFont.meta)
                    .monospacedDigit()
                    .foregroundStyle(palette.inkSecondary)
            }
            Spacer(minLength: 0)
            Button {
                show(.member(name))
            } label: {
                Text("Show Posts")
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.isDark ? Brand.night : Brand.paper)
                    .padding(.horizontal, 14)
                    .frame(minHeight: 36)
                    .background(palette.ink, in: .capsule)
            }
            .buttonStyle(.pressable)
        }
        .padding(14)
        .workspaceCard(cornerRadius: 20)
    }

    private func edgeList(_ edges: [SwarmEdge]) -> some View {
        let shown = edges.filter { involves($0, selected) }
        let heaviest = edges.map(\.count).max() ?? 1
        return VStack(spacing: 0) {
            ForEach(Array(shown.prefix(24).enumerated()), id: \.offset) { index, edge in
                if index > 0 { Divider().overlay(palette.hairline).padding(.leading, 16) }
                Button {
                    show(.member(edge.from))
                } label: {
                    HStack(spacing: 8) {
                        SwarmAvatar(name: edge.from, size: 22)
                        Text(edge.from)
                            .font(AuxFont.row)
                            .foregroundStyle(SwarmTint.text(for: edge.from, on: palette))
                            .lineLimit(1)
                        Image(systemName: "arrow.right")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(palette.inkTertiary)
                        Text(edge.to)
                            .font(AuxFont.row)
                            .foregroundStyle(SwarmTint.text(for: edge.to, on: palette))
                            .lineLimit(1)
                        Spacer(minLength: 8)
                        Capsule()
                            .fill(SwarmTint.fill(for: edge.from).opacity(0.5))
                            .frame(width: 8 + 48 * CGFloat(edge.count) / CGFloat(max(1, heaviest)), height: 6)
                        Text("\(edge.count)")
                            .font(AuxFont.meta)
                            .monospacedDigit()
                            .foregroundStyle(palette.inkSecondary)
                            .frame(minWidth: 22, alignment: .trailing)
                    }
                    .padding(.horizontal, 16)
                    .frame(minHeight: 44)
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("\(edge.from) mentions \(edge.to), \(edge.count) \(edge.count == 1 ? "time" : "times")")
                .accessibilityHint("Shows \(edge.from)’s posts")
            }
        }
        .workspaceCard(cornerRadius: 20)
    }

    private var empty: some View {
        VStack(spacing: 10) {
            Image(systemName: "point.3.connected.trianglepath.dotted")
                .font(.system(size: 28, weight: .light))
                .foregroundStyle(palette.inkTertiary)
            Text("No one to connect yet")
                .font(AuxFont.headline)
                .foregroundStyle(palette.ink)
            Text("Once the coordinator adds workers and they @mention each other, the graph shows who talks to whom.")
                .font(AuxFont.callout)
                .foregroundStyle(palette.inkSecondary)
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 48)
    }
}
