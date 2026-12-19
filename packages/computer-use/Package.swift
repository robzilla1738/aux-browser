// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "AuxComputerUseKit",
    platforms: [.macOS(.v15)],
    products: [
        .library(name: "AuxComputerUseKit", type: .static, targets: ["AuxComputerUseKit"]),
    ],
    targets: [
        .target(name: "AuxComputerUseKit"),
        // Import the published header in tests so the C ABI is exercised at the call site.
        .systemLibrary(name: "AuxComputerUseC", path: "include"),
        .testTarget(name: "AuxComputerUseKitTests", dependencies: ["AuxComputerUseKit", "AuxComputerUseC"]),
    ],
    swiftLanguageModes: [.v5]
)
