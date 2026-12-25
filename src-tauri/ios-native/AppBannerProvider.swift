import AppTrackingTransparency
import GoogleMobileAds
import UIKit

/// The AdMob banner, compiled into the iOS app target (Google's SDK is a binary
/// xcframework that can only be linked there). The mobilekit plugin finds this
/// class by name and calls `show:` / `hide`.
@objc(AppBannerProvider)
public class AppBannerProvider: NSObject {
  private static var banner: BannerView?
  private static var started = false

  /// options: adUnitId (String), host (UIView), root (UIViewController), background (UIColor)
  /// Returns the banner height in points, or 0 if it could not be shown.
  @objc(show:)
  public static func show(_ options: NSDictionary) -> NSNumber {
    guard let host = options["host"] as? UIView,
      let unitId = options["adUnitId"] as? String
    else { return 0 }
    if !started {
      started = true
      // Apple's tracking prompt comes first, then the ads SDK starts. Ads work either way;
      // without permission they are simply not personalised.
      var ask = true
      #if DEBUG
      // test runs on the simulator pass SKIP_ATT=1 so the prompt doesn't cover the screens
      if ProcessInfo.processInfo.environment["SKIP_ATT"] == "1" { ask = false }
      #endif
      if ask, #available(iOS 14, *), ATTrackingManager.trackingAuthorizationStatus == .notDetermined {
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) {
          ATTrackingManager.requestTrackingAuthorization { _ in
            DispatchQueue.main.async { MobileAds.shared.start(completionHandler: nil) }
          }
        }
      } else {
        MobileAds.shared.start(completionHandler: nil)
      }
    }
    if banner == nil {
      let width = host.frame.inset(by: host.safeAreaInsets).width
      let view = BannerView(adSize: currentOrientationAnchoredAdaptiveBanner(width: width))
      view.adUnitID = unitId
      view.rootViewController = options["root"] as? UIViewController
      view.translatesAutoresizingMaskIntoConstraints = false
      host.addSubview(view)
      NSLayoutConstraint.activate([
        view.bottomAnchor.constraint(equalTo: host.safeAreaLayoutGuide.bottomAnchor),
        view.centerXAnchor.constraint(equalTo: host.centerXAnchor),
      ])
      view.load(Request())
      banner = view
    }
    if let color = options["background"] as? UIColor {
      banner?.backgroundColor = color
    }
    banner?.isHidden = false
    host.layoutIfNeeded()
    return NSNumber(value: Double(banner?.adSize.size.height ?? 0))
  }

  @objc(hide)
  public static func hide() {
    banner?.isHidden = true
  }
}
