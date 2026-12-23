# AEGIS HUD — native iOS MVP
Status: source implementation, not compiled, signed, deployed or device-validated. Independent of the AEGIS legal product and AEGIS Glass web platform. No external service or paid dependency is provisioned.

## Run on your iPhone
Requires a Mac with Xcode supporting your installed iOS version, XcodeGen (free), and an Apple account. iOS 18 minimum. On the Mac:
1. Install Xcode and XcodeGen (brew install xcodegen if Homebrew is available).
2. Check out this branch and enter aegis-hud-ios.
3. Run xcodegen generate.
4. Open AEGISHUD.xcodeproj, select AEGISHUD target > Signing & Capabilities > your Personal Team or existing team. Set a unique bundle ID if needed (also adjust the test target).
5. Connect/unlock iPhone, trust the Mac, select it in Xcode, enable Developer Mode if prompted, and Run. Approve camera permission only if desired. Personal Team signing may require periodic reprovisioning.
6. Test front-camera mesh, rear tracking, diagnostics, lock/background and thermal behavior on the device. Simulator is insufficient for AR.

Unsigned compile gate (not executed here): xcodebuild -project AEGISHUD.xcodeproj -scheme AEGISHUD -destination 'generic/platform=iOS' CODE_SIGNING_ALLOWED=NO build
Run XCTest using a supported iOS simulator destination; verify actual AR separately. Do not merge as production until tests pass.

## Implemented in source
SwiftUI cyan HUD, animated decorative rings/globe/scanline, real ARKit face mesh and local gaze marker, world plane wireframes with capability-gated scene reconstruction configuration, three modes, explicit camera toggle, camera off on inactive/background or critical thermal, local battery/charging/low-power/thermal state, display-link interval history, network path status, installed RAM capacity. SceneKit uses Metal-backed ARSCNView; this is not a custom Metal pipeline. The decorative HUD is screen-centered, not pose anchored. The globe is decorative, not GPS. A display-link interval is not GPU render time. Thermal is ordinal, no fabricated degrees C. Network reachability is not an internet RTT measurement. Camera unsupported/denied state is explicit; no Vision fallback yet.

## Privacy
No image, face geometry, gaze, location, audio or telemetry leaves the app. No recordings or biometric storage. Network path monitoring uses OS interface state only and does not send packets. No analytics SDK, credentials or backend endpoints. UI privacy disclosure is included; distribution privacy policy and privacy manifest applicability need review before release.

## Remaining
Vision/Core ML object detection and fallback, custom Metal postprocessing and 3D orbital anchors, compass/attitude/location, actual CPU/GPU and memory footprint metrics, consented backend upload and all remote alerting, Secure Enclave enrollment, mTLS/pinning/OIDC/App Attest, offline encrypted queue, audit and compliance evidence, signing and physical-device acceptance. See ARCHITECTURE.md. No claim of compliance, classified tooling, or production readiness.
