import SwiftUI

enum ReplyDocumentKind {
    case html, markdown

    init?(filename: String) {
        switch (filename as NSString).pathExtension.lowercased() {
        case "html", "htm": self = .html
        case "md", "markdown": self = .markdown
        default: return nil
        }
    }
}

struct ReplyDocumentPreview: View {
    let kind: ReplyDocumentKind
    let source: String

    var body: some View {
        switch kind {
        case .markdown:
            ScrollView {
                MarkdownText(text: source)
                    .padding()
            }
        case .html:
            IsolatedDocument(html: source)
                .id(source)
        }
    }
}

struct ReplyVisualCard: View {
    static let previewHeight: CGFloat = 320
    static let toolbarHeight: CGFloat = 44

    let source: String
    @Environment(\.palette) private var palette
    @State private var showsSource = false
    @State private var expanded = false

    var body: some View {
        VStack(spacing: 0) {
            controls
            if !expanded {
                content.frame(height: Self.previewHeight)
            } else {
                Color.clear.frame(height: Self.previewHeight)
            }
        }
        .background(palette.ink.opacity(0.04))
        .clipShape(.rect(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).stroke(palette.hairline, lineWidth: 0.5))
        .sheet(isPresented: $expanded) {
            VStack(spacing: 0) {
                controls
                content
            }
            .padding(.top)
            .presentationDragIndicator(.visible)
            .usesFullWidth()
        }
    }

    private var controls: some View {
        HStack(spacing: 4) {
            Picker("Visual", selection: $showsSource) {
                Text("Preview").tag(false)
                Text("Source").tag(true)
            }
            .pickerStyle(.segmented)
            .frame(maxWidth: 230)
            Spacer(minLength: 0)
            CopyCodeButton(code: source)
            Button {
                expanded.toggle()
            } label: {
                Image(systemName: expanded ? "xmark" : "arrow.up.left.and.arrow.down.right")
                    .frame(width: 44, height: 44)
                    .contentShape(.rect)
            }
            .foregroundStyle(palette.inkSecondary)
            .accessibilityLabel(expanded ? "Close visual" : "Expand visual")
        }
        .frame(minHeight: Self.toolbarHeight)
        .padding(.leading, 10)
        .padding(.trailing, 4)
    }

    @ViewBuilder private var content: some View {
        if showsSource {
            ScrollView([.horizontal, .vertical]) {
                Text(verbatim: source)
                    .font(AuxFont.code)
                    .textSelection(.enabled)
                    .padding()
            }
        } else {
            IsolatedDocument(html: VisualDocument.render(source))
                .id(source)
        }
    }
}

/// Use the existing opaque, ephemeral frame with no network origins and no tool dispatch.
private struct IsolatedDocument: View {
    let html: String
    @Environment(\.palette) private var palette
    @State private var failed = false

    var body: some View {
        if failed {
            ContentUnavailableView("Preview unavailable", systemImage: "doc",
                                   description: Text("Switch to Source to read the document."))
        } else {
            McpAppWebView(html: html, isDark: palette.isDark, receive: { _, _ in }, fail: { failed = true })
        }
    }
}

/// Enhance the same readable lists as the Mac. A malformed or missing series stays plain HTML.
enum VisualDocument {
    static func render(_ source: String) -> String {
        styles + source + trend
    }

    private static let styles = """
    <style>
    :root { color-scheme:light dark; --foreground:CanvasText; --background:Canvas;
      --surface-primary:Canvas; --muted-foreground:color-mix(in srgb,CanvasText 70%,Canvas);
      --border:color-mix(in srgb,CanvasText 14%,Canvas); --accent:AccentColor; }
    body { margin:0; font:-apple-system-body; color:CanvasText; background:Canvas; }
    img,svg,canvas { max-width:100%; }
    .aux-card { padding:16px; font-variant-numeric:tabular-nums; overflow-wrap:anywhere; }
    .aux-card h2 { font:-apple-system-headline; margin:0; }
    .aux-card table { display:block; max-width:100%; overflow-x:auto; border-collapse:collapse; }
    .aux-card th,.aux-card td { padding:10px 12px; min-width:5em; text-align:start; vertical-align:top; border-bottom:1px solid var(--border); }
    .aux-card th { font:-apple-system-footnote; font-weight:600; color:var(--muted-foreground); }
    .aux-card .aux-value { font:-apple-system-title1; font-weight:600; margin:8px 0 2px; }
    .aux-card summary,.aux-card small { font:-apple-system-footnote; color:var(--muted-foreground); }
    .aux-card summary { padding-block:12px; }
    .aux-card ol { list-style:none; margin:0; padding:0; }
    .aux-card li { display:grid; grid-template-columns:minmax(0,1fr) auto; gap:2px 12px; padding:8px 0; }
    .aux-card li + li { border-top:1px solid var(--border); }
    .aux-card li small { grid-column:1/-1; }
    .aux-card li data,.aux-card li b { text-align:end; font-weight:600; }
    .aux-plot { width:100%; height:110px; display:block; margin-block:12px; color:AccentColor; }
    .aux-slider { width:100%; min-height:44px; margin:0; }
    </style>
    """

    private static let trend = """
    <script>
    for (const list of document.querySelectorAll('.aux-card details > ol.aux-trend')) {
      const points = Array.from(list.children, row => {
        const data = row.querySelector('data');
        const label = row.querySelector('time')?.textContent.trim();
        const value = data?.textContent.trim();
        const number = data?.value.trim() ? Number(data.value) : NaN;
        return {label, value, number};
      });
      if (points.length < 2 || points.some(p => !p.label || !p.value || !Number.isFinite(p.number))) continue;
      const low = points.reduce((a,p) => Math.min(a,p.number),Infinity);
      const span = points.reduce((a,p) => Math.max(a,p.number),-Infinity)-low;
      if (!Number.isFinite(span)) continue;
      const last = points.length-1;
      const x = i => 300*i/last;
      const y = p => span ? 100-96*(p.number-low)/span : 52;
      const svg = document.createElementNS('http://www.w3.org/2000/svg','svg');
      svg.setAttribute('class','aux-plot');
      svg.setAttribute('viewBox','-3 0 306 104');
      svg.setAttribute('preserveAspectRatio','none');
      svg.setAttribute('aria-hidden','true');
      const line = document.createElementNS(svg.namespaceURI,'polyline');
      line.setAttribute('points',points.map((p,i) => x(i)+','+y(p)).join(' '));
      line.setAttribute('stroke','currentColor');
      line.setAttribute('stroke-width','2');
      line.setAttribute('fill','none');
      const dot = document.createElementNS(svg.namespaceURI,'circle');
      dot.setAttribute('r','3');
      dot.setAttribute('fill','currentColor');
      svg.append(line,dot);
      const value = document.createElement('output');
      const range = document.createElement('input');
      range.className = 'aux-slider';
      range.type = 'range';
      range.min = '0';
      range.max = String(last);
      range.value = String(last);
      range.setAttribute('aria-label',list.parentElement.querySelector('summary')?.textContent || 'Series');
      function inspect() {
        const i = range.valueAsNumber, p = points[i];
        dot.setAttribute('cx',String(x(i)));
        dot.setAttribute('cy',String(y(p)));
        value.textContent = p.label+' · '+p.value;
        range.setAttribute('aria-valuetext',value.textContent);
      }
      range.addEventListener('input',inspect);
      inspect();
      list.parentElement.before(svg,value,range);
    }
    </script>
    """
}
