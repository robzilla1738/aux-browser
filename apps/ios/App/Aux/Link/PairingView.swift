@preconcurrency import AVFoundation
import AuxCore
import AuxLink
import SwiftUI

/// Scan the code Aux shows on the Mac (or paste its link), then watch them link up.
struct PairingView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss

    enum Phase: Equatable {
        case scanning
        case connecting(String)
        case paired(String)
        case failed(String)
    }

    @State private var phase: Phase = .scanning
    @State private var manualLink = ""
    @State private var showManual = false
    @State private var canPaste = false
    @State private var pairingTask: Task<Void, Never>?
    /// A large capsule button's height, which Paste is drawn to match.
    @ScaledMetric(relativeTo: .body) private var buttonHeight: CGFloat = 50

    var body: some View {
        NavigationStack {
            ZStack {
                SpaceBackdrop(palette: palette)
                switch phase {
                case .scanning:
                    scanning
                        .transition(.opacity)
                case .connecting(let name):
                    connecting(name)
                        .motionTransition(.opacity.combined(with: .scale(scale: 0.96)))
                case .paired(let name):
                    paired(name)
                        .motionTransition(.opacity.combined(with: .scale(scale: 1.04)))
                case .failed(let message):
                    failed(message)
                        .transition(.opacity)
                }
            }
            .animation(Motion.glide, value: phase)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Close", systemImage: "xmark") { dismiss() }
                }
            }
        }
        .presentationCornerRadius(34)
        .task {
            if let pending = PairingInbox.pending {
                PairingInbox.pending = nil
                startPairing { await pair(with: pending) }
            }
        }
        .onDisappear {
            pairingTask?.cancel()
            pairingTask = nil
        }
    }

    private var scanning: some View {
        FitOrScroll {
            VStack(spacing: 24) {
                VStack(spacing: 8) {
                    Text("Pair with Aux Link")
                        .font(AuxFont.display)
                        .displayTracking()
                        .foregroundStyle(palette.ink)
                        .multilineTextAlignment(.center)
                        .fixedSize(horizontal: false, vertical: true)
                    Text("For the developer server in tools/aux-link-dev-server. Scan the code it prints, or paste its auxlink:// link.")
                        .font(AuxFont.callout)
                        .foregroundStyle(palette.inkSecondary)
                        .multilineTextAlignment(.center)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(.horizontal, 28)
                .padding(.top, 8)

                ScannerFrame { code in
                    startPairing { await pair(with: code) }
                }

                VStack(spacing: 10) {
                    if showManual {
                        HStack {
                            TextField("auxlink://pair?…", text: $manualLink, prompt: palette.prompt("auxlink://pair?…"))
                                .font(AuxFont.code)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                                .foregroundStyle(palette.ink)
                                .submitLabel(.go)
                                .onSubmit { startPairing { await pairManual() } }
                            if !manualLink.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                                Button("Pair") { startPairing { await pairManual() } }
                                    .font(AuxFont.row)
                                    .foregroundStyle(palette.accentColor)
                                    .motionTransition(.opacity)
                            }
                        }
                        .padding(.horizontal, 18)
                        .frame(minHeight: 50)
                        .glassEffect(.regular, in: .capsule)
                        .motionTransition(.move(edge: .bottom).combined(with: .opacity))
                    }
                    // Side by side while both labels fit on one line, else stacked full width.
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 12) { linkActions(fill: false) }
                        VStack(spacing: 10) { linkActions(fill: true) }
                    }
                }
                .padding(.horizontal, 24)

                Spacer(minLength: 12)

                Label("End-to-end encrypted. Works on your Wi-Fi or over Tailscale. No account.", systemImage: "lock.shield")
                    .font(AuxFont.meta)
                    .foregroundStyle(palette.inkTertiary)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 32)
                    .padding(.bottom, 12)
            }
        }
        .onAppear { canPaste = UIPasteboard.general.hasStrings }
        .onReceive(NotificationCenter.default.publisher(for: UIPasteboard.changedNotification)) { _ in
            canPaste = UIPasteboard.general.hasStrings
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in
            canPaste = UIPasteboard.general.hasStrings
        }
    }

    /// Paste and Enter Link, one height and one font, so the pair reads as a set.
    @ViewBuilder
    private func linkActions(fill: Bool) -> some View {
        // Paste shows only with something to paste: the system dims an empty one to a ghost.
        if canPaste {
            // The system control has no size of its own, so a hidden copy of its label sets one.
            Label("Paste", systemImage: "doc.on.doc")
                .font(.body)
                .lineLimit(1)
                .hidden()
                .padding(.horizontal, 20)
                .frame(maxWidth: fill ? .infinity : nil)
                .frame(height: buttonHeight)
                .overlay {
                    PasteControl(palette: palette) { text in
                        startPairing { await pair(text: text) }
                    }
                    .id(palette.isDark)
                }
        }
        Button {
            Haptics.tap()
            withAnimation(Motion.snappy) { showManual.toggle() }
        } label: {
            Text(showManual ? "Hide" : "Enter Link")
                .font(.body)
                .lineLimit(1)
                .foregroundStyle(palette.ink)
                .padding(.horizontal, 20)
                .frame(maxWidth: fill ? .infinity : nil, minHeight: buttonHeight)
                .background(palette.ink.opacity(palette.isDark ? 0.16 : 0.1), in: .capsule)
                .contentShape(.capsule)
        }
        .buttonStyle(.pressable)
    }

    private func connecting(_ name: String) -> some View {
        VStack(spacing: 28) {
            Spacer()
            LinkingGraphic(isLinked: false)
            VStack(spacing: 8) {
                Text("Connecting to \(name)")
                    .font(AuxFont.title)
                    .foregroundStyle(palette.ink)
                    .multilineTextAlignment(.center)
                Text("Confirm on your Mac if Aux asks.")
                    .font(AuxFont.callout)
                    .foregroundStyle(palette.inkSecondary)
                    .multilineTextAlignment(.center)
            }
            .padding(.horizontal, 28)
            Spacer()
            Spacer()
        }
    }

    private func paired(_ name: String) -> some View {
        FitOrScroll {
            VStack(spacing: 28) {
                Spacer(minLength: 24)
                LinkingGraphic(isLinked: true)
                VStack(spacing: 8) {
                    Text("Paired with \(name)")
                        .font(AuxFont.display)
                        .displayTracking()
                        .foregroundStyle(palette.ink)
                        .multilineTextAlignment(.center)
                        .fixedSize(horizontal: false, vertical: true)
                    Text("Your Spaces, pins, tabs and agent are here now.")
                        .font(AuxFont.callout)
                        .foregroundStyle(palette.inkSecondary)
                        .multilineTextAlignment(.center)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(.horizontal, 28)
                Spacer(minLength: 24)
                Button("Done") { dismiss() }
                    .buttonStyle(PrimaryButtonStyle())
                    .padding(.horizontal, 24)
                    .padding(.bottom, 12)
            }
        }
    }

    private func failed(_ message: String) -> some View {
        FitOrScroll {
            VStack(spacing: 20) {
                Spacer(minLength: 24)
                Image(systemName: "bolt.horizontal.circle")
                    .font(.system(size: 54, weight: .light))
                    .foregroundStyle(Brand.amber)
                Text("Couldn't pair")
                    .font(AuxFont.title)
                    .foregroundStyle(palette.ink)
                Text(message)
                    .font(AuxFont.callout)
                    .foregroundStyle(palette.inkSecondary)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 32)
                Spacer(minLength: 24)
                Button("Try Again") {
                    Haptics.tap()
                    phase = .scanning
                }
                .buttonStyle(PrimaryButtonStyle())
                .padding(.horizontal, 24)
                .padding(.bottom, 12)
            }
        }
    }
    private func startPairing(_ work: @escaping @MainActor () async -> Void) {
        pairingTask?.cancel()
        pairingTask = Task { await work() }
    }

    private func pairManual() async {
        await pair(text: manualLink)
    }

    private func pair(text: String) async {
        guard let url = Self.parseManualURL(text) else {
            Haptics.error()
            phase = .failed("That doesn’t look like a valid Aux Link pairing URL.")
            return
        }
        await pair(with: url)
    }

    static func parseManualURL(_ text: String) -> URL? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let url = URL(string: trimmed), url.scheme?.isEmpty == false else { return nil }
        return url
    }

    private func pair(with url: URL) async {
        let invitation: PairingInvitation
        do {
            invitation = try PairingInvitation(url: url)
        } catch {
            Haptics.error()
            phase = .failed(error.localizedDescription)
            return
        }
        Haptics.open()
        phase = .connecting(invitation.macName)
        do {
            try await model.link.pair(with: invitation)
            try Task.checkCancellation()
            Haptics.linked()
            phase = .paired(invitation.macName)
            model.syncFromLink()
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled else { return }
            Haptics.error()
            phase = .failed(error.localizedDescription)
        }
    }
}

/// Phone and Mac with a dotted line between them that becomes solid once they link.
private struct LinkingGraphic: View {
    var isLinked: Bool
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var dash: CGFloat = 0

    var body: some View {
        HStack(spacing: 0) {
            Image(systemName: "iphone")
                .font(.system(size: 44, weight: .light))
            ZStack {
                Capsule()
                    .stroke(style: StrokeStyle(lineWidth: 2, lineCap: .round, dash: isLinked ? [] : [2, 7], dashPhase: dash))
                    .frame(width: 110, height: 0.1)
                AgentOrb(look: .ocean, size: 34, isWorking: !isLinked)
                    .scaleEffect(isLinked ? 1.15 : 1)
            }
            .frame(width: 130)
            Image(systemName: "macbook")
                .font(.system(size: 50, weight: .light))
        }
        .foregroundStyle(palette.ink)
        .animation(Motion.bouncy, value: isLinked)
        .onAppear {
            guard !reduceMotion else { return }
            withAnimation(.linear(duration: 0.8).repeatForever(autoreverses: false)) { dash = -18 }
        }
    }
}

/// A camera viewfinder with soft animated corners that reads Aux pairing codes.
struct ScannerFrame: View {
    var size: CGFloat = 280
    var schemes: Set<String> = ["auxlink"]
    var paused = false
    var resetToken = 0
    var onCode: (URL) -> Void
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var scenePhase
    @State private var breathe = false
    @State private var authorized = AVCaptureDevice.authorizationStatus(for: .video)

    private var hasCamera: Bool { authorized == .authorized && AVCaptureDevice.default(for: .video) != nil }

    var body: some View {
        Group {
            if hasCamera || authorized == .notDetermined {
                viewfinder
            } else {
                recovery
            }
        }
        .task {
            guard authorized == .notDetermined else { return }
            let granted = await AVCaptureDevice.requestAccess(for: .video)
            authorized = granted ? .authorized : .denied
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { authorized = AVCaptureDevice.authorizationStatus(for: .video) }
        }
    }

    private var viewfinder: some View {
        ZStack {
            RoundedRectangle(cornerRadius: 36, style: .continuous)
                .fill(.black.opacity(0.75))
            if hasCamera {
                QRScanner(schemes: schemes, paused: paused, resetToken: resetToken, onCode: onCode)
                    .clipShape(.rect(cornerRadius: 36, style: .continuous))
            } else {
                ProgressView().tint(.white)
            }
            Corners()
                .stroke(.white, style: StrokeStyle(lineWidth: 4, lineCap: .round))
                .padding(breathe ? 14 : 20)
                .shadow(color: palette.accentColor.opacity(0.6), radius: 10)
        }
        .frame(width: size, height: size)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(hasCamera ? "Scan the pairing code" : "Opening the camera")
        .onAppear {
            if !reduceMotion {
                withAnimation(.easeInOut(duration: 1.4).repeatForever()) { breathe = true }
            }
        }
        .onDisappear { breathe = false }
    }

    private var recovery: some View {
        VStack(alignment: .leading, spacing: 12) {
            Label(authorized == .denied ? "Camera access is off" : "Camera unavailable", systemImage: "video.slash")
                .font(AuxFont.headline)
                .foregroundStyle(palette.ink)
                .accessibilityAddTraits(.isHeader)
            Text(authorized == .denied
                 ? "Allow camera access in Settings, or use the pairing link from your Mac."
                 : "Use the pairing link from your Mac.")
                .font(AuxFont.callout)
                .foregroundStyle(palette.inkSecondary)
            if authorized == .denied, let settings = URL(string: UIApplication.openSettingsURLString) {
                Button { openURL(settings) } label: {
                    Text("Open Settings")
                        .font(AuxFont.row)
                        .foregroundStyle(palette.accentColor)
                        .frame(minHeight: 44)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .padding(16)
        .frame(maxWidth: Layout.panel, alignment: .leading)
        .background(palette.ink.opacity(0.06), in: .rect(cornerRadius: 20))
    }
}

private struct Corners: Shape {
    func path(in rect: CGRect) -> Path {
        let length: CGFloat = 34
        let r: CGFloat = 22
        var path = Path()
        for (corner, dx, dy) in [(CGPoint(x: rect.minX, y: rect.minY), 1.0, 1.0), (CGPoint(x: rect.maxX, y: rect.minY), -1.0, 1.0),
                                 (CGPoint(x: rect.minX, y: rect.maxY), 1.0, -1.0), (CGPoint(x: rect.maxX, y: rect.maxY), -1.0, -1.0)] {
            path.move(to: CGPoint(x: corner.x, y: corner.y + dy * (r + length)))
            path.addLine(to: CGPoint(x: corner.x, y: corner.y + dy * r))
            path.addQuadCurve(to: CGPoint(x: corner.x + dx * r, y: corner.y), control: corner)
            path.addLine(to: CGPoint(x: corner.x + dx * (r + length), y: corner.y))
        }
        return path
    }
}

struct QRScanner: UIViewControllerRepresentable {
    var schemes: Set<String>
    var paused = false
    var resetToken = 0
    var onCode: (URL) -> Void

    func makeUIViewController(context: Context) -> ScannerController {
        let controller = ScannerController()
        controller.schemes = schemes
        controller.isPaused = paused
        controller.resetToken = resetToken
        controller.onCode = onCode
        return controller
    }

    func updateUIViewController(_ controller: ScannerController, context: Context) {
        controller.schemes = schemes
        controller.onCode = onCode
        controller.updateScanning(paused: paused, resetToken: resetToken)
    }

    final class ScannerController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
        var onCode: (URL) -> Void = { _ in }
        var schemes: Set<String> = ["auxlink"]
        var isPaused = false
        var resetToken = 0
        private let session = AVCaptureSession()
        private let sessionQueue = DispatchQueue(label: "aux.qr-scanner", qos: .userInitiated)
        private var isConfigured = false
        private var preview: AVCaptureVideoPreviewLayer?
        private(set) var delivered = false
        private var lastDelivered: (url: URL, at: ContinuousClock.Instant)?

        override func viewDidLoad() {
            super.viewDidLoad()
            guard let device = AVCaptureDevice.default(for: .video),
                  let input = try? AVCaptureDeviceInput(device: device),
                  session.canAddInput(input)
            else { return }
            session.addInput(input)
            let output = AVCaptureMetadataOutput()
            guard session.canAddOutput(output) else { return }
            session.addOutput(output)
            output.setMetadataObjectsDelegate(self, queue: .main)
            output.metadataObjectTypes = [.qr]
            let layer = AVCaptureVideoPreviewLayer(session: session)
            layer.videoGravity = .resizeAspectFill
            view.layer.addSublayer(layer)
            preview = layer
            isConfigured = true
        }

        override func viewWillAppear(_ animated: Bool) {
            super.viewWillAppear(animated)
            guard isConfigured else { return }
            let session = session
            sessionQueue.async {
                if !session.isRunning { session.startRunning() }
            }
        }

        override func viewDidLayoutSubviews() {
            super.viewDidLayoutSubviews()
            preview?.frame = view.bounds
        }

        override func viewWillDisappear(_ animated: Bool) {
            super.viewWillDisappear(animated)
            let session = session
            sessionQueue.async {
                if session.isRunning { session.stopRunning() }
            }
        }

        func updateScanning(paused: Bool, resetToken: Int) {
            let resumed = isPaused && !paused
            let reset = self.resetToken != resetToken
            isPaused = paused
            self.resetToken = resetToken
            if resumed || reset { delivered = false }
        }

        /// Returns the first URL among scanned QR payloads whose scheme is in `schemes`.
        static func matchingURL(in payloads: [String], schemes: Set<String>) -> URL? {
            for payload in payloads {
                guard let url = URL(string: payload), let scheme = url.scheme?.lowercased(), schemes.contains(scheme) else { continue }
                return url
            }
            return nil
        }

        /// Evaluates scanned QR payloads on the main actor; exposed for tests.
        func handleScannedPayloads(_ payloads: [String], now: ContinuousClock.Instant = .now) {
            guard !isPaused, !delivered else { return }
            guard let url = Self.matchingURL(in: payloads, schemes: schemes) else {
                lastDelivered = nil
                return
            }
            if let last = lastDelivered, last.url == url, last.at.duration(to: now) < .seconds(2) { return }
            delivered = true
            lastDelivered = (url, now)
            Haptics.threshold(0.8)
            onCode(url)
        }

        nonisolated func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput metadataObjects: [AVMetadataObject], from connection: AVCaptureConnection) {
            let payloads = metadataObjects.compactMap { ($0 as? AVMetadataMachineReadableCodeObject)?.stringValue }
            MainActor.assumeIsolated {
                handleScannedPayloads(payloads)
            }
        }
    }
}

/// The system Paste control in the Space's ink, filling the size it's given. SwiftUI's PasteButton
/// stays at the regular control size and picks its own label color. Pasting through it needs no
/// permission prompt.
private struct PasteControl: UIViewRepresentable {
    var palette: AuxPalette
    var onPaste: @MainActor (String) -> Void

    func makeUIView(context: Context) -> Host {
        let configuration = UIPasteControl.Configuration()
        configuration.displayMode = .iconAndLabel
        configuration.cornerStyle = .capsule
        configuration.baseBackgroundColor = UIColor(palette.ink)
        configuration.baseForegroundColor = UIColor(palette.isDark ? Brand.night : Brand.paper)
        let host = Host(control: UIPasteControl(configuration: configuration))
        host.onPaste = onPaste
        return host
    }

    func updateUIView(_ host: Host, context: Context) {
        host.onPaste = onPaste
    }

    final class Host: UIView {
        let control: UIPasteControl
        var onPaste: (@MainActor (String) -> Void)?

        init(control: UIPasteControl) {
            self.control = control
            super.init(frame: .zero)
            pasteConfiguration = UIPasteConfiguration(forAccepting: NSString.self)
            control.target = self
            control.translatesAutoresizingMaskIntoConstraints = false
            addSubview(control)
            NSLayoutConstraint.activate([
                control.leadingAnchor.constraint(equalTo: leadingAnchor),
                control.trailingAnchor.constraint(equalTo: trailingAnchor),
                control.topAnchor.constraint(equalTo: topAnchor),
                control.bottomAnchor.constraint(equalTo: bottomAnchor),
            ])
        }

        @available(*, unavailable)
        required init?(coder: NSCoder) { fatalError() }

        override func paste(itemProviders: [NSItemProvider]) {
            guard let provider = itemProviders.first(where: { $0.canLoadObject(ofClass: NSString.self) }) else { return }
            let deliver = onPaste
            _ = provider.loadObject(ofClass: String.self) { text, _ in
                guard let text else { return }
                Task { @MainActor in deliver?(text) }
            }
        }
    }
}
