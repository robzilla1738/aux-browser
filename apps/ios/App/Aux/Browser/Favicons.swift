import AuxCore
import SwiftUI

/// Favicons straight from each site (touch icon first), cached in bounded memory and disk caches.
actor FaviconLoader {
    static let shared = FaviconLoader()

    private final class TintBox: NSObject {
        let color: RGBColor?
        init(_ color: RGBColor?) { self.color = color }
    }

    private let memory: NSCache<NSString, UIImage> = {
        let cache = NSCache<NSString, UIImage>()
        cache.countLimit = 256
        cache.totalCostLimit = 16 * 1024 * 1024
        return cache
    }()

    private let tints: NSCache<NSString, TintBox> = {
        let cache = NSCache<NSString, TintBox>()
        cache.countLimit = 256
        return cache
    }()

    private var inFlight: [String: Task<UIImage?, Never>] = [:]
    private let directory: URL
    private let maxDiskEntries: Int

    init(
        directory: URL = URL.cachesDirectory.appending(path: "favicons"),
        maxDiskEntries: Int = 500
    ) {
        self.directory = directory
        self.maxDiskEntries = maxDiskEntries
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    static func cacheKey(for url: URL?) -> String? {
        guard let url,
              let scheme = url.scheme?.lowercased(), ["http", "https"].contains(scheme),
              let host = url.host()?.lowercased(), !host.isEmpty else { return nil }
        let safeHost = host.map { ($0.isASCII && ($0.isLetter || $0.isNumber || $0 == "." || $0 == "-")) ? $0 : "_" }
        let port = url.port.map { "_\($0)" } ?? ""
        return "\(scheme)_\(String(safeHost))\(port)"
    }

    static func candidateURLs(for url: URL) -> [URL] {
        guard let scheme = url.scheme?.lowercased(), ["http", "https"].contains(scheme),
              let host = url.host()?.lowercased(), !host.isEmpty else { return [] }
        let paths = ["/apple-touch-icon.png", "/apple-touch-icon-precomposed.png", "/favicon.ico"]
        return paths.compactMap { path in
            var components = URLComponents()
            components.scheme = scheme
            components.host = host
            components.port = url.port
            components.path = path
            return components.url
        }
    }

    func icon(for url: URL) async -> UIImage? {
        guard let key = Self.cacheKey(for: url) else { return nil }
        let nsKey = key as NSString
        if let cached = memory.object(forKey: nsKey) { return cached }
        if let task = inFlight[key] { return await task.value }
        let file = directory.appending(path: "\(key).png")
        if let data = try? Data(contentsOf: file), let image = UIImage(data: data) {
            try? FileManager.default.setAttributes([.modificationDate: Date.now], ofItemAtPath: file.path(percentEncoded: false))
            storeInMemory(image, forKey: nsKey)
            return image
        }
        let candidates = Self.candidateURLs(for: url)
        let task = Task<UIImage?, Never> {
            for candidate in candidates {
                var request = URLRequest(url: candidate, timeoutInterval: 6)
                request.setValue("image/*", forHTTPHeaderField: "Accept")
                guard let (data, response) = try? await URLSession.shared.data(for: request),
                      (response as? HTTPURLResponse)?.statusCode == 200,
                      let image = UIImage(data: data), image.size.width >= 16
                else { continue }
                try? image.pngData()?.write(to: file, options: .atomic)
                return image
            }
            return nil
        }
        inFlight[key] = task
        let image = await task.value
        inFlight[key] = nil
        if let image {
            storeInMemory(image, forKey: nsKey)
            pruneDiskCacheIfNeeded()
        }
        return image
    }

    /// The icon's brand color, or nil for a gray or black-and-white icon.
    func tint(for url: URL) async -> RGBColor? {
        guard let key = Self.cacheKey(for: url) else { return nil }
        let nsKey = key as NSString
        if let known = tints.object(forKey: nsKey) { return known.color }
        guard let image = await icon(for: url) else { return nil }
        let tint = Self.dominantColor(of: image)
        tints.setObject(TintBox(tint), forKey: nsKey)
        return tint
    }

    private func storeInMemory(_ image: UIImage, forKey key: NSString) {
        let pixels = Int(image.size.width * image.scale * image.size.height * image.scale)
        memory.setObject(image, forKey: key, cost: max(1, pixels * 4))
    }

    func pruneDiskCacheIfNeeded() {
        let fm = FileManager.default
        guard let files = try? fm.contentsOfDirectory(
            at: directory,
            includingPropertiesForKeys: [.contentModificationDateKey],
            options: [.skipsHiddenFiles]
        ), files.count > maxDiskEntries else { return }
        let sorted = files.sorted { lhs, rhs in
            let leftDate = (try? lhs.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
            let rightDate = (try? rhs.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
            return leftDate < rightDate
        }
        for stale in sorted.prefix(files.count - maxDiskEntries) {
            try? fm.removeItem(at: stale)
        }
    }

    /// Pixels weighted by how colorful they are, so a white or black backdrop doesn't win.
    static func dominantColor(of image: UIImage) -> RGBColor? {
        guard let cgImage = image.cgImage, let space = CGColorSpace(name: CGColorSpace.sRGB) else { return nil }
        let side = 12
        var pixels = [UInt8](repeating: 0, count: side * side * 4)
        let drawn = pixels.withUnsafeMutableBytes { buffer -> Bool in
            guard let context = CGContext(
                data: buffer.baseAddress, width: side, height: side, bitsPerComponent: 8, bytesPerRow: side * 4,
                space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
            ) else { return false }
            context.interpolationQuality = .medium
            context.draw(cgImage, in: CGRect(x: 0, y: 0, width: side, height: side))
            return true
        }
        guard drawn else { return nil }
        var red = 0.0, green = 0.0, blue = 0.0, weight = 0.0, chroma = 0.0, count = 0.0
        for i in stride(from: 0, to: pixels.count, by: 4) {
            let alpha = Double(pixels[i + 3]) / 255
            guard alpha > 0.5 else { continue }
            let r = Double(pixels[i]) / 255 / alpha, g = Double(pixels[i + 1]) / 255 / alpha, b = Double(pixels[i + 2]) / 255 / alpha
            let c = max(r, g, b) - min(r, g, b)
            let w = 0.02 + c * c
            red += r * w; green += g * w; blue += b * w; weight += w
            chroma += c; count += 1
        }
        guard count > 0, chroma / count > 0.08 else { return nil }
        return RGBColor(red: min(red / weight, 1), green: min(green / weight, 1), blue: min(blue / weight, 1))
    }
}

/// A site's icon in a soft rounded tile, with a monogram until (or unless) it loads.
struct FaviconView: View {
    var url: URL?
    var size: CGFloat = 28
    var cornerRadius: CGFloat?
    var loadsIcon = true

    @Environment(\.palette) private var palette
    @State private var image: UIImage?

    private var iconKey: String? { loadsIcon ? FaviconLoader.cacheKey(for: url) : nil }

    var body: some View {
        let radius = cornerRadius ?? size * 0.28
        ZStack {
            if loadsIcon, let image {
                Image(uiImage: image)
                    .resizable()
                    .interpolation(.high)
                    .scaledToFit()
                    .motionTransition(.opacity.combined(with: .scale(scale: 0.8)))
            } else {
                RoundedRectangle(cornerRadius: radius, style: .continuous)
                    .fill(palette.muted)
                Text(monogram)
                    .font(.custom("Geist-SemiBold", size: size * 0.46))
                    .foregroundStyle(palette.inkSecondary)
            }
        }
        .frame(width: size, height: size)
        .clipShape(RoundedRectangle(cornerRadius: radius, style: .continuous))
        .task(id: iconKey) {
            image = nil
            guard loadsIcon, let url else { return }
            let loaded = await FaviconLoader.shared.icon(for: url)
            guard !Task.isCancelled else { return }
            if let loaded {
                withAnimation(Motion.snappy) { image = loaded }
            }
        }
        .accessibilityHidden(true)
    }

    private var monogram: String {
        let host = url?.host()?.replacingOccurrences(of: "www.", with: "") ?? "?"
        return String(host.prefix(1)).uppercased()
    }
}
