fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        for src in [
            "src/native_common.h",
            "src/overview_atlas.h",
            "src/overview_atlas.m",
            "src/canvas_metal.h",
            "src/canvas_metal.m",
            "src/perf_probe.m",
            "src/macos_dialogs.m",
            "src/webview_snapshot.m",
            "src/vector_stage.m",
        ] {
            println!("cargo:rerun-if-changed={src}");
        }
        cc::Build::new()
            .file("src/overview_atlas.m")
            .file("src/canvas_metal.m")
            .file("src/perf_probe.m")
            .file("src/macos_dialogs.m")
            .file("src/webview_snapshot.m")
            .file("src/vector_stage.m")
            .flag("-fobjc-arc")
            .compile("webview_snapshot");
        println!("cargo:rustc-link-lib=compression");
        for fw in [
            "WebKit",
            "AppKit",
            "QuartzCore",
            "AVFoundation",
            "CoreMedia",
            "Metal",
            "CoreGraphics",
            "CoreText",
            "IOSurface",
            "ImageIO",
            "CoreVideo",
        ] {
            println!("cargo:rustc-link-lib=framework={fw}");
        }
    }
}
