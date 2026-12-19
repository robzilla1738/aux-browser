// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "AuxKit",
    platforms: [.iOS(.v26), .macOS(.v26)],
    products: [
        .library(name: "AuxCore", targets: ["AuxCore"]),
        .library(name: "AuxLink", targets: ["AuxLink"]),
        .library(name: "AuxAI", targets: ["AuxAI"]),
        .library(name: "AuxRemote", targets: ["AuxRemote"]),
    ],
    targets: [
        .target(name: "AuxCore"),
        .target(name: "AuxLink", dependencies: ["AuxCore"]),
        .target(name: "AuxAI", dependencies: ["AuxCore"]),
        .target(name: "AuxRemote"),
        .testTarget(name: "AuxCoreTests", dependencies: ["AuxCore"]),
        .testTarget(name: "AuxLinkTests", dependencies: ["AuxLink"], resources: [.copy("Fixtures")]),
        .testTarget(name: "AuxAITests", dependencies: ["AuxAI"], resources: [.copy("Fixtures")]),
        .testTarget(name: "AuxRemoteTests", dependencies: ["AuxRemote"], resources: [.copy("Fixtures")]),
    ]
)
