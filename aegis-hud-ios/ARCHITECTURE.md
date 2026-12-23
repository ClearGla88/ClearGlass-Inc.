# Architecture / data flow
MVP (implemented source, unverified build):
- Camera permission -> ARKit session -> ARFaceAnchor/ARPlaneAnchor -> Metal-backed SceneKit -> display.
- UIDevice / ProcessInfo / CADisplayLink / NWPathMonitor -> main-actor Telemetry -> bounded histories -> SwiftUI.
- SwiftUI mode + scene lifecycle -> session start/pause; serious thermal lowers target FPS; critical removes camera view.
- No persistence, network transport or backend. Local face frames never enter telemetry.

Target state (not implemented):
- Sensor actor -> AsyncStream typed aggregate samples -> explicit opt-in -> bounded encrypted offline queue -> TLS endpoint with mTLS and OIDC/App Attest -> authenticated ingest -> OpenTelemetry Collector -> NATS JetStream -> ClickHouse -> Grafana / alerting / APNs.
- Face/gaze/camera and precise location excluded from protobuf contract. Consent withdrawal deletes local pending samples and stops collection. No endpoint until owner approves infrastructure and privacy policy.
- Self-hostable design; no selected cloud vendor. Terraform deferred until target infrastructure and deployment boundaries are specified. Do not run a production unauthenticated collector.
- Secure Enclave P-256 signing (platform-supported), server validates attestation and rotates/revokes certs. Do not claim FIPS validation from algorithm selection. PQ migration requires supported protocols and independent interoperability evidence.

## STRIDE / control mapping (design alignment, not compliance)
| Threat | MVP mitigation | Target / reference |
|---|---|---|
| Spoofed device | No remote identity or ingest | App Attest, mTLS, OIDC / NIST 800-207 |
| Tampered telemetry | No external data source | signed enrollment, server validation, replay window / MASVS-NETWORK |
| Repudiation | No remote actions | hash-chained server audit with anchored checkpoints / NIST 800-53 AU |
| Disclosure | No persistence or upload, permission gate | minimization, consent, encryption / MASVS-PRIVACY, STORAGE |
| Resource exhaustion | bounded arrays, reduced FPS, critical camera stop | performance soak, backpressure / MASVS-CODE |
| Elevation | no privileged service, minimal camera permission | authorization and least privilege / NIST 800-53 AC |
Supply chain: SBOM, full-SHA CI pins, signed release, independent review, SLSA targets. No certification claimed. Jailbreak/debugger heuristics deferred; not a trust boundary.

## Acceptance / roadmap
MVP: clean Swift 6 build, unit tests, iPhone front/rear camera transitions, denied permission, background camera indicator off, real battery and thermal readings, no outbound app connections in packet capture. Verify gaze and pose stability and accessibility. Targets: p95 display interval <= 20 ms in nominal 60 Hz mode, no camera session on critical thermal, no crash in 30-minute soak. Record device/OS and actual measurements.
Beta: Vision detection, custom Metal rendering, sensor fusion, encrypted queue, synthetic backend staging, opt-in and deletion. Targets: p95 ingest latency < 500 ms on Wi-Fi, <= 0.1% accepted sample loss in controlled reconnection tests, measure battery percentage points/hour against baseline.
Hardening: signed builds, dependency inventory, threat model review, penetration tests, certificate rotation, replay rejection, offline queue tamper tests, APNs alert policy, crash-free target >= 99.5% over a defined test population. All KPIs are targets, no measured results.
Rollback: close draft PR / delete feature branch only after review; no main branch or production config touched.
