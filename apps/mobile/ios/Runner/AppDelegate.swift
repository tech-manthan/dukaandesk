import Flutter
import UIKit

@main
@objc class AppDelegate: FlutterAppDelegate, FlutterImplicitEngineDelegate {
  override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> Bool {
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }

  func didInitializeImplicitFlutterEngine(_ engineBridge: FlutterImplicitEngineBridge) {
    GeneratedPluginRegistrant.register(with: engineBridge.pluginRegistry)
    if let registrar = engineBridge.pluginRegistry.registrar(forPlugin: "DDFileProtection") {
      DDFileProtection.register(messenger: registrar.messenger())
    }
  }
}

/// `dukaandesk/file_protection` channel: `protect(path)` puts the database file (and its
/// journal/WAL files) under NSFileProtectionCompleteUntilFirstUserAuthentication and keeps
/// its folder out of iCloud / computer backups. See lib/data/secure_db.dart.
enum DDFileProtection {
  static func register(messenger: FlutterBinaryMessenger) {
    let channel = FlutterMethodChannel(name: "dukaandesk/file_protection", binaryMessenger: messenger)
    channel.setMethodCallHandler { call, result in
      guard call.method == "protect",
            let args = call.arguments as? [String: Any],
            let path = args["path"] as? String,
            path.hasPrefix(NSHomeDirectory()) else {
        result(FlutterMethodNotImplemented)
        return
      }
      do {
        try protect(path: path)
        result(true)
      } catch {
        result(FlutterError(code: "protect_failed", message: error.localizedDescription, details: nil))
      }
    }
  }

  static func protect(path: String) throws {
    let fm = FileManager.default
    let attrs: [FileAttributeKey: Any] = [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication]
    var dir = URL(fileURLWithPath: path).deletingLastPathComponent()
    try fm.createDirectory(at: dir, withIntermediateDirectories: true, attributes: attrs)
    try fm.setAttributes(attrs, ofItemAtPath: dir.path)
    for suffix in ["", "-journal", "-wal", "-shm"] {
      let p = path + suffix
      if fm.fileExists(atPath: p) {
        try fm.setAttributes(attrs, ofItemAtPath: p)
      }
    }
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try dir.setResourceValues(values)
  }
}
