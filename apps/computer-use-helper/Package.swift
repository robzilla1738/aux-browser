// swift-tools-version:6.0
// Aux Computer Use helper. Build the app bundle with build.sh; `swift build` alone makes only the executable.
import PackageDescription

let package = Package(
    name: "AuxComputerUse",
    platforms: [.macOS(.v15)],
    products: [.executable(name: "aux-computer-use", targets: ["AuxComputerUse"])],
    dependencies: [.package(path: "../../packages/computer-use")],
    targets: [
        .target(name: "AuxOwnerStart", path: "Sources/AuxOwnerStart"),
        .executableTarget(
            name: "AuxComputerUse",
            dependencies: [
                "AuxOwnerStart",
                .product(name: "AuxComputerUseKit", package: "computer-use"),
            ],
            path: "Sources/AuxComputerUse",
            swiftSettings: [.swiftLanguageMode(.v5)],
            linkerSettings: [
                .linkedFramework("AppKit"), .linkedFramework("ApplicationServices"), .linkedFramework("Carbon"),
                .linkedFramework("Contacts"), .linkedFramework("IOKit"), .linkedFramework("ScreenCaptureKit"),
                .linkedFramework("Vision"), .linkedFramework("QuartzCore"),
            ]),
        .testTarget(name: "AuxComputerUseTests", dependencies: ["AuxComputerUse"], path: "tests/AuxComputerUseTests",
                    swiftSettings: [.swiftLanguageMode(.v5)]),
    ])
