# Notifications

TaskNotes delivers reminders only for mdbase hosted collections. Connected
reminders are stored as grant-scoped one-shot timers at the hosted provider and
delivered through standards-based Web Push or Connect-managed FCM. Local
Markdown and live connector collections retain portable reminder data but do
not schedule notifications.

TaskNotes does not subscribe to general collection-change notifications.
Connected timers continue running when the app and device are offline. The
installation keeps only its push registration and opt-in state; it does not
keep an OS schedule or reminder-ID registry for the connected collection. Task
and reminder IDs, descriptions, paths, and record content remain at the
collection authority. Pushes use fixed manifest text and act only as a wake-up
hint.

Connected delivery is available in the native Android and iOS apps and in
browsers that support standards-based Web Push. On iPhone and iPad, Web Push is
available only after TaskNotes has been added to the Home Screen. TaskNotes asks
for system permission only after the user selects **Turn on reminders**. A
received reminder refreshes current authorized state; it never embeds task
content in the notification.

The public application manifest subscribes only to the canonical Runtime 0.2
event contract `mdbase.runtime.timer.fired@1.0.0`. Its event data is validated
with JSON Schema before notification policy is evaluated; contract
compatibility does not grant notification access.

The PWA uses `MdbaseConnection.registerNotifications()` with the Connect VAPID
key and a module service worker. The worker validates the content-free mdbase
payload, shows the manifest-declared presentation, refreshes an open client,
and focuses or opens TaskNotes when the notification is selected. Browser push
does not use the TaskNotes Firebase project.

Android uses Capacitor's official `@capacitor/push-notifications` plugin, the
same native FCM path exercised by Pickle. iOS uses
`@capacitor-firebase/messaging` because Connect requires an FCM token and the
official Capacitor iOS plugin returns an APNs token. Keep those platform
adapters behind the shared notification manager.

The settings screen starts in an explicit **Checking** state. Permission checks
have a ten-second deadline; a failed or stalled check shows **Setup needs
attention** with **Retry notification check**, rather than remaining on Checking.
Settings rechecks after authorization changes and when the app returns to the
foreground, without requesting permission. An unsupported or insecure browser
reports **Not available in this browser**, never as an initial placeholder.

Native availability is determined from the packaged Capacitor plugin, not by a
runtime application-discovery request. The native plugin and the managed-FCM
manifest declaration are generated from the same Firebase build configuration.
Connect validates the declaration again when the device token is registered.
This keeps the permission control responsive and makes registration failures
visible to the user. The lazy iOS loader resolves the Firebase module namespace,
not its Capacitor plugin proxy: promises assimilate the proxy's synthetic `then`
method instead of returning it.

Reminder delivery status is shared across the app by one provider in the app
shell, which also listens for wake-ups. Wherever reminders would silently fail
on this device, TaskNotes says so:

- The reminder editor names the problem (reminders off, approval needed,
  notifications blocked in system settings, unsupported
  device, or a failed check) with the fix next to it where there is one.
- A dismissible notice appears when open tasks have upcoming reminders and
  reminders are off, need approval, or are blocked on this device. Dismissal is
  remembered per problem on this device; turning reminders off in Settings
  counts as dismissing the "off" notice.
- With reminders on, Settings → Reminders offers **Send test reminder**. It
  re-registers this installation's channel and schedules one timer in the
  separate `delivery-test` namespace (so the task reminder reconcile never
  cancels it) about ten seconds out, with the task reminder criterion. TaskNotes
  reports whether the wake-up reached the app, or what to check if it did not.

Android does not display a push notification that arrives while the app is in
the foreground (`presentationOptions` applies to iOS only). On Android,
TaskNotes shows such a reminder as an in-app notice naming the due task, or
the number of due tasks, with a way to open it. Browsers and iOS show the
system notification as usual.

If an existing connection predates the notification criteria, TaskNotes shows
**Approval required** after the first enable attempt. Select **Review
notification access**, approve the updated application manifest in mdbase, and
then turn reminders on. Manifest updates never silently broaden an existing
collection grant.

## Firebase project setup

Use one Firebase project per environment.

1. Create a Firebase project and note its project ID.
2. Add an Android app with package name `dev.tasknotes.app`. Download
   `google-services.json` to `android/app/google-services.json`.
3. Add an iOS app with bundle ID `dev.tasknotes.app`. Download
   `GoogleService-Info.plist` to `ios/App/App/GoogleService-Info.plist`. The App
   target's conditional copy phase packages it when present, while keeping
   unconfigured local builds valid.
4. In Apple Developer, enable Push Notifications for the application
   identifier. Create an APNs authentication key and upload it directly to
   Firebase under Project settings → Cloud Messaging. Do not give the APNs key
   to mdbase Connect.
5. Set `TASKNOTES_FIREBASE_PROJECT_ID` whenever running `pnpm cap:sync`,
   building the native app, or building its public manifest. TaskNotes includes
   the native Firebase plugin only when this value and that platform's
   downloaded Firebase file are both present, so an unconfigured build remains
   safe to launch.

For GitHub Actions, set:

- repository variable `TASKNOTES_FIREBASE_PROJECT_ID`;
- repository secret `GOOGLE_SERVICES_JSON_BASE64`, containing the base64
  encoding of `google-services.json`.

The two downloaded Firebase files are intentionally ignored by Git. Local and
CI builds remain valid without them, but the manifest omits managed native
delivery and the settings screen reports that Firebase setup is required.

## Regression coverage

Unit tests cover browser/native distinction, Web Push registration and opt-out,
missing native configuration, permission flow, and permission-check timeout and
retry. The iOS regression tests use the real Capacitor plugin proxy across lazy
loading, permission checks, explicit opt-in, token registration, and listener
cleanup; only the native bridge and Connect service boundary are simulated.
The Android smoke test must cross the official plugin boundary, obtain a real
FCM token, send a content-free signal through FCM HTTP v1, and observe it in
the foreground. `TASKNOTES_ANDROID_SKIP_FCM_DELIVERY=1` may be used to
continue diagnosing unrelated smoke steps during a confirmed FCM outage, but
that run does not count as a push-delivery pass.

Run the gate against exactly one connected Android device or emulator after a
Firebase-configured test build:

```sh
TASKNOTES_FIREBASE_PROJECT_ID=tasknotes-462906 \
  VITE_TASKNOTES_ANDROID_NOTIFICATION_TEST=1 pnpm cap:sync
(cd android && ./gradlew test lint assembleDebug)
pnpm test:android-smoke
```

The caller must have `adb`, `gcloud`, and permission to send Cloud Messaging
messages to the TaskNotes Firebase project. The build-only smoke entry is
removed from ordinary production bundles.

## Allow Connect to send

Connect sends through the FCM HTTP v1 API. Grant the Connect sender service
account only `cloudmessaging.messages.create` on the TaskNotes Firebase
project. A custom IAM role with that single permission is preferred over a
broad Firebase administrator role.

This grant lets Connect send notification text to TaskNotes installations; it
does not grant record access or expose the APNs key. It is nevertheless a
trusted-sender relationship. Revoke it if TaskNotes moves to its own
notification backend. Applications serving unrelated third-party developers
should normally use Connect's signed-webhook mode and keep Firebase/Apple
credentials in their own infrastructure.
