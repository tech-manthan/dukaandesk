# DukaanDesk mobile (Flutter)

The field app: Today, contacts, khata, visits, voice notes, card scanner. It works offline:
every change lands in a local SQLite database and an outbox first, and `SyncService` sends
the outbox to `POST /api/sync` and pulls `GET /api/sync/pull` when the phone is online.

```sh
flutter run --dart-define=API_URL=http://192.168.1.5:8080   # server address (also in Settings)
```

## Security

**Sign-in.** Bearer token only (no cookies), kept in the Keychain / Keystore through
`flutter_secure_storage` (`lib/core/secure_storage.dart`). When two-factor is on, the
password step answers `mfa_required` and the app asks for the 6-digit code or a recovery
code (`POST /api/auth/login/verify`); the 5-minute ticket stays in memory only. A
super-admin without two-factor is told to set it up in the web app. Settings shows
whether two-factor is on (`mfa_enabled` from `/api/me`); it is turned on and off in the
web app.

**Local database, encrypted at rest.** SQLCipher 4 through `sqflite_sqlcipher`
(`lib/data/secure_db.dart`, `lib/data/local_db.dart`):

- Key: 32 bytes from `Random.secure()`, as hex, in secure storage (Android Keystore-backed
  AES-GCM; iOS Keychain `AfterFirstUnlockThisDeviceOnly`, not synced to iCloud).
- First start after the upgrade: the old unencrypted `dukaandesk.db` is copied row by row
  into `dukaandesk-secure.db` and deleted (with its `-journal`/`-wal` files). Changes
  queued before the upgrade are stamped with the user who was signed in.
- Key lost (e.g. Keystore wiped): the unreadable file is moved to `*.unreadable`, the app
  starts empty and shows a banner that unsynced changes may be lost. The user signs in again.
- Sign-out (and signing in as a different user) deletes the database file and its key; a
  new key is made for the next account. Media waiting in the temp folder is deleted too.
- iOS: the database lives in `Application Support/db`, excluded from backups, with
  `NSFileProtectionCompleteUntilFirstUserAuthentication` (entitlement + `AppDelegate.swift`).
- Android release builds keep the SQLCipher classes from R8 (`android/app/proguard-rules.pro`).

**Platform settings.** Android: `allowBackup="false"`; `backup_rules.xml` (Android ≤ 11) and
`data_extraction_rules.xml` (12+, cloud backup *and* device-to-device transfer) exclude the
databases, shared prefs (secure storage) and files; the launcher activity is the only exported
component; cleartext HTTP only to the emulator host / localhost (debug builds: the LAN). The
Recents thumbnail is hidden on Android 13+ (`setRecentsScreenshotEnabled(false)`);
`FLAG_SECURE` is not used, because shop owners screenshot a khata or a due on purpose to
share it. Nothing sensitive goes to logs, `SharedPreferences` (only language and server
address) or the clipboard.

**Sync hardening** (`lib/sync/sync_service.dart`, `lib/data/server_rows.dart`):

- Each queued change records who made it; only that user's session sends it. Changes made
  by anyone else are dropped, never replayed, and nothing is sent while nobody is signed in.
- Answers over 24 MB are refused while streaming (`ApiClient.maxResponseBytes`).
- Pull reads only the synced entities; each row must be an object with string keys and an
  id like the server's (letters, digits, `_ . : -`, ≤ 64 chars), nested ≤ 8 levels, ≤ 256 KB;
  keys starting with `_` (the phone's own markers) are dropped; `server_time` must be a date.
- Push answers are matched to the op_ids sent; a create answered without a usable id stays
  as a failed change; an update answer for another record is ignored. Server ids are swapped
  into linked rows in decoded JSON, never by editing the JSON text.
- Each op goes out at most once per sync run (no tight resend loop on a bad answer), and
  any unexpected answer ends the run with an error instead of crashing the app.

## Tests

```sh
flutter analyze
flutter test                                   # unit + widget tests
flutter test --tags integration --run-skipped test/integration_sync_test.dart test/integration_mfa_test.dart
```

The unit and widget tests run on the host with **unencrypted** `sqflite_common_ffi`:
SQLCipher's native library can't load there. `test/fake_cipher.dart` stands in for it
through the `DbEngine` seam (it records the key each file was made with and refuses any
other key), so key creation, rotation on sign-out, migration and the lost-key path are
tested, but the cipher itself is only exercised on a device or emulator.

The integration tests need the local API on `http://localhost:8080` with the demo seed
(override with `--dart-define=IT_API_URL=...`). `integration_mfa_test.dart` turns two-factor
on for `sunil@gupta.demo` (TOTP computed in the test, RFC 6238), signs in with an app code
and a recovery code, and turns it off again.
