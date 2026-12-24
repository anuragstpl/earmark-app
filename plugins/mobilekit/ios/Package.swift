// swift-tools-version:5.9

import PackageDescription

let package = Package(
    name: "tauri-plugin-mobilekit",
    platforms: [
        .macOS(.v10_13),
        .iOS(.v15),
    ],
    products: [
        .library(
            name: "tauri-plugin-mobilekit",
            type: .static,
            targets: ["tauri-plugin-mobilekit"])
    ],
    dependencies: [
        .package(name: "Tauri", path: "../.tauri/tauri-api")
    ],
    targets: [
        .target(
            name: "tauri-plugin-mobilekit",
            dependencies: [
                .byName(name: "Tauri")
            ],
            path: "Sources")
    ]
)
