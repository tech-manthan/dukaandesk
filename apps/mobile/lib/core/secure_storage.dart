import 'package:flutter_secure_storage/flutter_secure_storage.dart';

/// Keychain / Keystore settings shared by everything the app keeps in secure storage
/// (the session token and the database key).
///
/// * Android: flutter_secure_storage 11 keeps values AES-GCM encrypted under a key
///   wrapped by the Android Keystore (it replaced EncryptedSharedPreferences). The prefs
///   file is also excluded from backup and device-to-device transfer (res/xml).
/// * iOS: Keychain with `AfterFirstUnlockThisDeviceOnly` and no iCloud sync, so the
///   values are never restored onto another device from a backup.
const FlutterSecureStorage appSecureStorage = FlutterSecureStorage(
  aOptions: AndroidOptions(),
  iOptions: IOSOptions(accessibility: KeychainAccessibility.first_unlock_this_device, synchronizable: false),
);
