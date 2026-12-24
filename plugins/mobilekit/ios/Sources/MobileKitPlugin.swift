import AVFoundation
import StoreKit
import SwiftRs
import Tauri
import UIKit
import WebKit

class RecStartArgs: Decodable {
  let dir: String
  let id: String
  let name: String
  let startedAt: Int64
  let quality: String?
  let skipSilence: Bool?
  let silenceLevel: Int?
}

class LabelArgs: Decodable {
  let index: Int
  let label: String
}

class TrimArgs: Decodable {
  let src: String
  let dest: String
  let startMs: Int64
  let endMs: Int64
}

struct PermissionState: Encodable {
  let microphone: String
  let notifications: String
}

struct TrimResult: Encodable {
  let durationMs: Int64
}

class BannerArgs: Decodable {
  let adUnitId: String
  let background: String?
}

class BarsArgs: Decodable {
  let dark: Bool
}

class AwakeArgs: Decodable {
  let on: Bool
}

class ShareArgs: Decodable {
  let paths: [String]
  let uris: [String]?
  let mime: String?
  let title: String?
}

struct DeviceInfo: Encodable {
  let sdk: Int
  let model: String
}

struct Layout: Encodable {
  let top: Double
  let bottom: Double
  let banner: Double
}

/// Native helpers for the app's web screens: AdMob bottom banner, safe-area layout,
/// keep-awake, the rating prompt and the share sheet.
///
/// Google's ads SDK ships as a binary xcframework, which only the app target can
/// link, so the banner itself lives in the app (`src-tauri/ios-native`, class
/// `AppBannerProvider`) and this plugin calls it through the Objective-C runtime.
class MobileKitPlugin: Plugin {
  weak var webView: WKWebView?
  var bannerHeight: Double = 0
  var bannerShown = false

  @objc public override func load(webview: WKWebView) {
    self.webView = webview
    Recorder.shared.onLevel = { [weak self] ev in try? self?.trigger("rec", data: ev) }
    Recorder.shared.onState = { [weak self] st in try? self?.trigger("recstate", data: st) }
  }

  // ---- Recording ----

  private func micState() -> String {
    switch AVAudioSession.sharedInstance().recordPermission {
    case .granted: return "granted"
    case .denied: return "denied"
    default: return "prompt"
    }
  }

  @objc public override func checkPermissions(_ invoke: Invoke) {
    invoke.resolve(PermissionState(microphone: micState(), notifications: "granted"))
  }

  @objc public override func requestPermissions(_ invoke: Invoke) {
    if micState() == "prompt" {
      AVAudioSession.sharedInstance().requestRecordPermission { _ in
        invoke.resolve(PermissionState(microphone: self.micState(), notifications: "granted"))
      }
    } else {
      invoke.resolve(PermissionState(microphone: micState(), notifications: "granted"))
    }
  }

  @objc public func recStart(_ invoke: Invoke) throws {
    let a = try invoke.parseArgs(RecStartArgs.self)
    if micState() != "granted" {
      invoke.reject("permission")
      return
    }
    let cfg = RecConfig(
      dir: a.dir, id: a.id, name: a.name, startedAt: a.startedAt, quality: a.quality ?? "high",
      skipSilence: a.skipSilence ?? false, silenceLevel: a.silenceLevel ?? 12)
    DispatchQueue.main.async {
      if let err = Recorder.shared.start(cfg) {
        invoke.reject(err)
      } else {
        var s = Recorder.shared.status()
        s.background = true
        invoke.resolve(s)
      }
    }
  }

  @objc public func recPause(_ invoke: Invoke) {
    DispatchQueue.main.async {
      Recorder.shared.pause()
      invoke.resolve(Recorder.shared.status())
    }
  }

  @objc public func recResume(_ invoke: Invoke) {
    DispatchQueue.main.async {
      Recorder.shared.resume()
      invoke.resolve(Recorder.shared.status())
    }
  }

  @objc public func recBookmark(_ invoke: Invoke) {
    DispatchQueue.main.async {
      if Recorder.shared.bookmark() { invoke.resolve(Recorder.shared.status()) } else { invoke.reject("Not recording") }
    }
  }

  @objc public func recLabel(_ invoke: Invoke) throws {
    let a = try invoke.parseArgs(LabelArgs.self)
    DispatchQueue.main.async {
      Recorder.shared.label(a.index, a.label)
      invoke.resolve(Recorder.shared.status())
    }
  }

  @objc public func recStop(_ invoke: Invoke) {
    DispatchQueue.main.async {
      Recorder.shared.stop { result in invoke.resolve(result) }
    }
  }

  @objc public func recStatus(_ invoke: Invoke) {
    DispatchQueue.main.async { invoke.resolve(Recorder.shared.status()) }
  }

  @objc public func trim(_ invoke: Invoke) throws {
    let a = try invoke.parseArgs(TrimArgs.self)
    Recorder.shared.trim(src: a.src, dest: a.dest, startMs: a.startMs, endMs: a.endMs) { ms, err in
      if let ms = ms { invoke.resolve(TrimResult(durationMs: ms)) } else { invoke.reject(err ?? "Couldn't trim that recording") }
    }
  }

  func layout() -> Layout {
    let insets = webView?.window?.safeAreaInsets ?? .zero
    return Layout(
      top: Double(insets.top),
      bottom: Double(insets.bottom),
      banner: bannerShown ? bannerHeight : 0)
  }

  func sendLayout() {
    try? trigger("layout", data: layout())
  }

  private func bannerProvider() -> AnyObject? {
    return NSClassFromString("AppBannerProvider")
  }

  @objc public func getLayout(_ invoke: Invoke) {
    DispatchQueue.main.async { invoke.resolve(self.layout()) }
  }

  @objc public func showBanner(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(BannerArgs.self)
    DispatchQueue.main.async {
      guard let webView = self.webView, let host = webView.superview else {
        invoke.reject("The app view is not ready yet")
        return
      }
      guard let provider = self.bannerProvider() else {
        invoke.reject("Ads are not set up in this build (run scripts/ios-add-admob.rb)")
        return
      }
      let options = NSMutableDictionary()
      options["adUnitId"] = args.adUnitId
      options["host"] = host
      if let vc = self.manager.viewController { options["root"] = vc }
      if let hex = args.background, let color = UIColor(hex: hex) { options["background"] = color }
      let result = provider.perform(NSSelectorFromString("show:"), with: options)
      let height = (result?.takeUnretainedValue() as? NSNumber)?.doubleValue ?? 0
      self.bannerHeight = height
      self.bannerShown = height > 0
      self.sendLayout()
      invoke.resolve(self.layout())
    }
  }

  @objc public func hideBanner(_ invoke: Invoke) {
    DispatchQueue.main.async {
      _ = self.bannerProvider()?.perform(NSSelectorFromString("hide"))
      self.bannerShown = false
      self.sendLayout()
      invoke.resolve(self.layout())
    }
  }

  /// Status bar text colour follows the view controller; dark screens want light text.
  @objc public func setSystemBars(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(BarsArgs.self)
    DispatchQueue.main.async {
      self.manager.viewController?.overrideUserInterfaceStyle = args.dark ? .dark : .light
      self.manager.viewController?.setNeedsStatusBarAppearanceUpdate()
      invoke.resolve()
    }
  }

  /// The App Store's rating prompt. Apple decides whether it appears (at most three
  /// times a year per person), so this always resolves, shown or not.
  @objc public func requestReview(_ invoke: Invoke) throws {
    DispatchQueue.main.async {
      if let scene = UIApplication.shared.connectedScenes
        .first(where: { $0.activationState == .foregroundActive }) as? UIWindowScene
      {
        if #available(iOS 16.0, *) {
          AppStore.requestReview(in: scene)
        } else {
          SKStoreReviewController.requestReview(in: scene)
        }
      }
      invoke.resolve()
    }
  }

  @objc public func keepAwake(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(AwakeArgs.self)
    DispatchQueue.main.async {
      UIApplication.shared.isIdleTimerDisabled = args.on
      invoke.resolve()
    }
  }

  @objc public func deviceInfo(_ invoke: Invoke) {
    invoke.resolve(DeviceInfo(sdk: 0, model: UIDevice.current.model))
  }

  @objc public func shareFiles(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(ShareArgs.self)
    DispatchQueue.main.async {
      let items: [Any] = args.paths.map { URL(fileURLWithPath: $0) }
      guard !items.isEmpty, let vc = self.manager.viewController else {
        invoke.reject("Nothing to share")
        return
      }
      let sheet = UIActivityViewController(activityItems: items, applicationActivities: nil)
      sheet.popoverPresentationController?.sourceView = vc.view
      sheet.popoverPresentationController?.sourceRect = CGRect(x: vc.view.bounds.midX, y: vc.view.bounds.maxY - 80, width: 1, height: 1)
      vc.present(sheet, animated: true)
      invoke.resolve()
    }
  }

  @objc public func openSettings(_ invoke: Invoke) {
    DispatchQueue.main.async {
      if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
      invoke.resolve()
    }
  }
}

extension UIColor {
  convenience init?(hex: String) {
    var s = hex.trimmingCharacters(in: .whitespaces)
    if s.hasPrefix("#") { s.removeFirst() }
    guard s.count == 6, let v = UInt32(s, radix: 16) else { return nil }
    self.init(
      red: CGFloat((v >> 16) & 0xFF) / 255,
      green: CGFloat((v >> 8) & 0xFF) / 255,
      blue: CGFloat(v & 0xFF) / 255,
      alpha: 1)
  }
}

@_cdecl("init_plugin_mobilekit")
func initPlugin() -> Plugin {
  return MobileKitPlugin()
}
