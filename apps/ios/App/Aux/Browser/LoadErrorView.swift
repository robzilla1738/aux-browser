import AuxCore
import SwiftUI

/// Why a page didn't load, in words a person can act on.
struct PageLoadError: Equatable {
    var url: URL?
    var symbol: String
    var title: String
    var message: String
    /// Whether trying again soon could work: a dropped connection or a slow server, not a bad address or certificate.
    var isTransient = false

    init(_ error: Error, url: URL?) {
        let nsError = error as NSError
        self.url = (nsError.userInfo[NSURLErrorFailingURLErrorKey] as? URL) ?? url
        switch (nsError.domain, nsError.code) {
        case (NSURLErrorDomain, NSURLErrorNotConnectedToInternet), (NSURLErrorDomain, NSURLErrorNetworkConnectionLost),
             (NSURLErrorDomain, NSURLErrorDataNotAllowed), (NSURLErrorDomain, NSURLErrorInternationalRoamingOff):
            symbol = "wifi.slash"
            title = "You’re Offline"
            message = "Check your connection, then try again."
            isTransient = true
        case (NSURLErrorDomain, NSURLErrorCannotFindHost), (NSURLErrorDomain, NSURLErrorDNSLookupFailed):
            symbol = "questionmark.circle"
            title = "Can’t Find This Site"
            message = "Check the address for typos. The site may also be down."
        case (NSURLErrorDomain, NSURLErrorTimedOut):
            symbol = "hourglass"
            title = "The Site Didn’t Respond"
            message = "It took too long to answer. Try again in a moment."
            isTransient = true
        case (NSURLErrorDomain, NSURLErrorCannotConnectToHost):
            symbol = "bolt.horizontal.circle"
            title = "Can’t Connect"
            message = "The server isn’t accepting connections right now."
            isTransient = true
        case (NSURLErrorDomain, NSURLErrorSecureConnectionFailed),
             (NSURLErrorDomain, NSURLErrorServerCertificateHasBadDate),
             (NSURLErrorDomain, NSURLErrorServerCertificateUntrusted),
             (NSURLErrorDomain, NSURLErrorServerCertificateHasUnknownRoot),
             (NSURLErrorDomain, NSURLErrorServerCertificateNotYetValid),
             (NSURLErrorDomain, NSURLErrorClientCertificateRejected),
             (NSURLErrorDomain, NSURLErrorAppTransportSecurityRequiresSecureConnection):
            symbol = "lock.trianglebadge.exclamationmark"
            title = "Not a Secure Connection"
            message = "Aux couldn’t verify this site’s identity, so it didn’t open the page."
        default:
            symbol = "exclamationmark.triangle"
            title = "Page Didn’t Load"
            message = nsError.localizedDescription
        }
    }

    /// A page that closed again right after Aux brought it back: reloading it once more would only loop.
    static func stopped(_ url: URL?) -> PageLoadError {
        PageLoadError(url: url, symbol: "exclamationmark.triangle", title: "This Page Keeps Closing",
                      message: "It closed again after Aux reloaded it. It may need more memory than is free right now.")
    }

    private init(url: URL?, symbol: String, title: String, message: String) {
        self.url = url
        self.symbol = symbol
        self.title = title
        self.message = message
    }

    /// Cancelled loads and ones handed to a download aren't failures worth a page.
    static func shouldShow(_ error: Error) -> Bool {
        let nsError = error as NSError
        if nsError.domain == NSURLErrorDomain, nsError.code == NSURLErrorCancelled { return false }
        // WebKitErrorFrameLoadInterruptedByPolicyChange, and a plug-in taking over the load.
        if nsError.domain == "WebKitErrorDomain", [102, 204].contains(nsError.code) { return false }
        return true
    }
}

struct LoadErrorView: View {
    let error: PageLoadError
    let session: TabSession
    @Environment(\.palette) private var palette

    var body: some View {
        VStack(spacing: 14) {
            Image(systemName: error.symbol)
                .font(.system(size: 40, weight: .light))
                .foregroundStyle(palette.inkSecondary)
                .padding(.bottom, 4)
            Text(error.title)
                .font(AuxFont.title)
                .foregroundStyle(palette.ink)
                .multilineTextAlignment(.center)
            Text(error.message)
                .font(AuxFont.callout)
                .foregroundStyle(palette.inkSecondary)
                .multilineTextAlignment(.center)
            if let host = error.url.map({ OmniboxInput.displayHost($0) }), !host.isEmpty {
                Text(host)
                    .font(AuxFont.code)
                    .foregroundStyle(palette.inkTertiary)
                    .lineLimit(1)
            }
            HStack(spacing: 10) {
                if session.canGoBackFromLoadError {
                    Button("Go Back") {
                        Haptics.tap()
                        session.goBack()
                    }
                    .buttonStyle(ErrorActionStyle(prominent: false))
                }
                Button("Try Again") {
                    Haptics.tap()
                    session.retry()
                }
                .buttonStyle(ErrorActionStyle(prominent: true))
            }
            .padding(.top, 10)
        }
        .padding(32)
        .frame(maxWidth: 440)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background { SpaceBackdrop(palette: palette).ignoresSafeArea() }
    }
}

private struct ErrorActionStyle: ButtonStyle {
    var prominent: Bool
    @Environment(\.palette) private var palette

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(AuxFont.row)
            .foregroundStyle(prominent ? palette.background : palette.ink)
            .padding(.horizontal, 22)
            .frame(height: 46)
            .background(prominent ? AnyShapeStyle(palette.ink) : AnyShapeStyle(.clear), in: .capsule)
            .glassEffect(prominent ? .identity : .regular.interactive(), in: .capsule)
            .scaleEffect(configuration.isPressed ? 0.96 : 1)
            .animation(Motion.snappy, value: configuration.isPressed)
    }
}
