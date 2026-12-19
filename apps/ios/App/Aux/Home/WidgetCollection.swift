import AuxRemote
import SwiftUI

/// Render structured widgets natively so table columns, email snippets, progress
/// and links remain accessible at the phone's text size.
struct WidgetCollection: View {
    let widget: MacWidget
    let compact: Bool
    let accent: Color
    let valueFont: Font
    @Environment(AppModel.self) private var model

    var body: some View {
        if widget.kind == "list" {
            items(widget.data["items"] ?? widget.data)
        } else {
            let blocks = widget.blocks
            ForEach(blocks.indices, id: \.self) { index in
                let block = blocks[index]
                let value = widget.field(at: block["path"]?.string ?? "") ?? .null
                if let label = block["label"]?.text {
                    Text(label).font(AuxFont.meta).foregroundStyle(accent)
                }
                content(block, value: value)
            }
        }
        if let summary = widget.summary {
            Text(summary).font(AuxFont.callout).lineLimit(compact ? 2 : nil)
        }
    }

    @ViewBuilder private func content(_ block: JSONValue, value: JSONValue) -> some View {
        switch block["kind"]?.text {
        case "list":
            items(value)
        case "trend":
            let points = (value.array ?? []).compactMap { $0["value"]?.double ?? $0.double }
            if points.count > 1 {
                WidgetChart(points: points, bars: widget.appearance["chart"]?.text == "bars", tint: accent)
                    .frame(height: compact ? 38 : 88)
            } else {
                Text(points.first?.formatted() ?? "—")
            }
        case "value":
            Text((MacWidget.display(value) ?? "—") + (block["unit"]?.string ?? ""))
                .font(valueFont).displayTracking()
                .lineLimit(compact ? 2 : nil).minimumScaleFactor(0.7)
        case "progress":
            let amount = value.double ?? value.text.flatMap(Double.init) ?? 0
            ProgressView(value: min(100, max(0, amount)), total: 100)
                .tint(accent)
                .accessibilityLabel(block["label"]?.text ?? "Progress")
        case "table":
            table(value.array ?? [])
        case "image":
            picture(value, label: block["label"]?.text ?? "Widget image")
        default:
            Text((MacWidget.display(value) ?? "—") + (block["unit"]?.string ?? ""))
                .lineLimit(compact ? 3 : nil)
        }
    }

    @ViewBuilder private func picture(_ value: JSONValue, label: String) -> some View {
        if let url = MacWidget.link(value) {
            AsyncImage(url: url) { phase in
                switch phase {
                case .success(let image): image.resizable().scaledToFit().accessibilityLabel(label)
                case .failure: Label("Image unavailable", systemImage: "photo")
                default: LoadingSkeleton(.preview).accessibilityLabel("Loading image")
                }
            }
            .frame(maxWidth: .infinity)
            .frame(height: compact ? 156 : 420)
        } else if let url = value.string, url.hasPrefix("data:image/"), let comma = url.firstIndex(of: ","),
                  url[..<comma].hasSuffix(";base64"),
                  let bytes = Data(base64Encoded: String(url[url.index(after: comma)...])), let image = UIImage(data: bytes) {
            Image(uiImage: image).resizable().scaledToFit().frame(maxHeight: compact ? 156 : 420)
                .accessibilityLabel(label)
        }
    }

    @ViewBuilder private func items(_ value: JSONValue) -> some View {
        if let entries = value.array, !entries.isEmpty {
            let shown = compact ? min(entries.count, 3) : entries.count
            ForEach(0..<shown, id: \.self) { index in
                let entry = entries[index]
                if !compact, let link = MacWidget.link(entry["url"]) {
                    Button {
                        model.sheet = nil
                        model.open(link)
                    } label: {
                        HStack {
                            row(entry)
                            Image(systemName: "arrow.up.right").font(AuxFont.meta)
                        }
                    }
                    .buttonStyle(.plain)
                } else { row(entry) }
            }
            if shown < entries.count { Text("+\(entries.count - shown) more").font(AuxFont.meta) }
        } else if let text = MacWidget.display(value) {
            Text(text).lineLimit(compact ? 2 : nil)
        } else if widget.summary == nil {
            Text("Nothing to show yet").font(AuxFont.callout)
        }
    }

    private func row(_ entry: JSONValue) -> some View {
        let sender = entry["sender"]?.text ?? entry["from"]?.text
        let heading = sender ?? entry["label"]?.text ?? entry["title"]?.text ?? entry["name"]?.text ?? entry["subject"]?.text
        let detail = (entry["value"] ?? entry["time"]).flatMap(MacWidget.display)
        return VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline) {
                if entry["unread"]?.bool == true {
                    Circle().fill(accent).frame(width: 7, height: 7).accessibilityLabel("Unread")
                }
                Text(heading ?? MacWidget.display(entry) ?? "—").lineLimit(compact ? 1 : nil)
                Spacer(minLength: 6)
                if heading != nil, let detail {
                    Text(detail).font(AuxFont.meta).monospacedDigit().foregroundStyle(accent)
                }
            }
            if sender != nil, let subject = entry["subject"]?.text {
                Text(subject).font(AuxFont.callout).lineLimit(compact ? 1 : nil)
                if !compact, let snippet = entry["snippet"]?.text {
                    Text(snippet).font(AuxFont.meta).opacity(0.85)
                }
            }
        }
        .padding(.leading, sender == nil ? 12 : 0)
        .overlay(alignment: .leading) {
            if sender == nil { Capsule().fill(accent).frame(width: 3) }
        }
    }

    @ViewBuilder private func table(_ rows: [JSONValue]) -> some View {
        let columns = Set(rows.flatMap { ($0.object ?? [:]).keys }).sorted()
        if columns.isEmpty {
            Text("No rows").font(AuxFont.meta)
        } else {
            let shown = compact ? min(rows.count, 3) : rows.count
            ScrollView(.horizontal) {
                Grid(alignment: .leading, horizontalSpacing: 18, verticalSpacing: 10) {
                    GridRow {
                        ForEach(columns, id: \.self) { field in Text(field).foregroundStyle(accent).font(AuxFont.meta) }
                    }
                    ForEach(0..<shown, id: \.self) { index in
                        GridRow {
                            ForEach(columns, id: \.self) { field in
                                Text(rows[index][field].flatMap(MacWidget.display) ?? "—").font(AuxFont.callout)
                            }
                        }
                    }
                }
            }
            .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
            if shown < rows.count { Text("+\(rows.count - shown) more").font(AuxFont.meta) }
        }
    }
}
