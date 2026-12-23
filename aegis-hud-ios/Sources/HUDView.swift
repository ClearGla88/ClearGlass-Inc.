import SwiftUI
import AVFoundation

private let ice = Color(red: 0.45, green: 0.95, blue: 1)
private let amber = Color(red: 1, green: 0.68, blue: 0.22)

struct HUDView: View {
    @StateObject private var data = Telemetry()
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var mode: HUDMode = .selfie
    @State private var cameraRequested = false
    @State private var cameraAuthorized = false
    @State private var tracking = "CAMERA OFF"
    @State private var sessionID = UUID()
    @State private var showPrivacy = false

    var body: some View {
        GeometryReader { geo in
            ZStack {
                Color(red: 0.008, green: 0.035, blue: 0.052).ignoresSafeArea()
                if mode != .diagnostics && cameraRequested && cameraAuthorized && scenePhase == .active && data.thermal != .critical {
                    let token = sessionID
                    ARSurface(mode: mode, fps: data.fps) { message in
                        guard sessionID == token, cameraRequested, scenePhase == .active else { return }
                        tracking = message
                    }
                    .id(sessionID)
                    .ignoresSafeArea()
                }
                LinearGradient(colors: [.black.opacity(0.86), .clear, .clear, .black.opacity(0.9)],
                               startPoint: .top, endPoint: .bottom).ignoresSafeArea()
                    .allowsHitTesting(false)
                if mode != .diagnostics {
                    TimelineView(.animation(minimumInterval: 1.0 / Double(data.fps), paused: reduceMotion || scenePhase != .active)) { timeline in
                        OrbitOverlay(phase: reduceMotion ? 0 : timeline.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 24) / 24)
                    }.allowsHitTesting(false).accessibilityHidden(true)
                }
                VStack(spacing: 14) {
                    header
                    HStack(spacing: 12) {
                        MetricTile(title: "DISPLAY INTERVAL", value: data.frameMS.map { String(format: "%.1f ms", $0) } ?? "—", history: data.frameHistory)
                        MetricTile(title: "THERMAL STATE", value: data.thermalName, history: data.thermalHistory)
                    }
                    if mode == .diagnostics {
                        diagnostics
                    } else {
                        HStack {
                            Spacer()
                            GlobeWidget()
                            .frame(width: 74, height: 74)
                            .accessibilityHidden(true)
                        }
                        Spacer()
                        if !cameraRequested || !cameraAuthorized || data.thermal == .critical {
                            Text(data.thermal == .critical ? "THERMAL SAFETY PAUSE" : cameraRequested ? "CAMERA PERMISSION REQUIRED" : "ENABLE CAMERA TO BEGIN")
                                .font(.system(size: 12, weight: .semibold, design: .monospaced))
                                .padding(12).background(.black.opacity(0.8), in: RoundedRectangle(cornerRadius: 8))
                        }
                        Spacer()
                        HStack { batteryGauge; Spacer() }
                    }
                    Text(mode == .diagnostics ? "LOCAL DEVICE TELEMETRY" : tracking)
                        .font(.system(size: 10, weight: .medium, design: .monospaced))
                        .foregroundStyle(ice)
                        .accessibilityLabel("Tracking status: " + tracking)
                    Picker("Mode", selection: $mode) {
                        ForEach(HUDMode.allCases) { item in Text(item.rawValue).tag(item) }
                    }.pickerStyle(.segmented)
                    Text("AEGIS HUD  /  ON-DEVICE  /  NO UPLOAD")
                        .font(.system(size: 9, weight: .medium, design: .monospaced))
                        .foregroundStyle(.secondary)
                }
                .padding(.horizontal, 18)
                .padding(.vertical, 12)
            }
            .frame(width: geo.size.width, height: geo.size.height)
        }
        .foregroundStyle(ice)
        .onAppear { if scenePhase == .active { data.start() } }
        .onDisappear { data.stop(); cameraRequested = false; sessionID = UUID() }
        .onChange(of: mode) { _, _ in
            sessionID = UUID()
            if mode == .diagnostics { cameraRequested = false }
            tracking = mode == .diagnostics ? "CAMERA OFF" : cameraRequested ? "ACQUIRING TRACKING" : "CAMERA OFF"
        }
        .onChange(of: scenePhase) { _, state in
            if state == .active { data.start() }
            else {
                data.stop()
                sessionID = UUID()
                tracking = "CAMERA PAUSED"
                // Permission dialogs can temporarily make the app inactive.
                // Revoke the request only on actual backgrounding.
                if state == .background { cameraRequested = false; cameraAuthorized = false; tracking = "CAMERA OFF" }
            }
        }
        .onChange(of: data.thermal) { _, state in
            if state == .critical {
                cameraRequested = false; sessionID = UUID(); tracking = "THERMAL SAFETY PAUSE"
            }
        }
        .task(id: cameraRequested) {
            guard cameraRequested else { cameraAuthorized = false; return }
            let allowed: Bool
            switch AVCaptureDevice.authorizationStatus(for: .video) {
            case .authorized: allowed = true
            case .notDetermined: allowed = await AVCaptureDevice.requestAccess(for: .video)
            default: allowed = false
            }
            guard !Task.isCancelled, cameraRequested else { return }
            cameraAuthorized = allowed
            tracking = allowed ? "ACQUIRING TRACKING" : "PERMISSION DENIED — OPEN SETTINGS"
            if allowed { sessionID = UUID() }
        }
        .sheet(isPresented: $showPrivacy) {
            VStack(alignment: .leading, spacing: 18) {
                Text("Privacy").font(.title.bold())
                Text("Camera and face geometry are used only for live rendering. They are never recorded, stored or transmitted. Network status is read locally; no endpoint is contacted. Camera use stops when you leave the app.")
                Button("Close") { showPrivacy = false }.buttonStyle(.borderedProminent)
                Spacer()
            }.padding()
        }
    }
    private var header: some View {
        HStack {
            VStack(alignment: .leading, spacing: 4) {
                Text("A E G I S").font(.system(size: 28, weight: .light, design: .monospaced))
                Text(mode.rawValue + "  /  NATIVE HUD").font(.system(size: 10, design: .monospaced)).foregroundStyle(.secondary)
            }
            Spacer()
            Button { showPrivacy = true } label: { Image(systemName: "lock.shield").font(.title3) }
                .accessibilityLabel("Privacy")
            Toggle("Camera", isOn: $cameraRequested)
                .labelsHidden()
                .tint(ice)
                .disabled(mode == .diagnostics || data.thermal == .critical)
                .accessibilityLabel("Enable camera")
                .onChange(of: cameraRequested) { _, value in
                    if !value { sessionID = UUID(); tracking = "CAMERA OFF" }
                }
        }
    }
    private var batteryGauge: some View {
        let warning = ThermalPolicy.batteryWarning(data.battery)
        let color = warning ? amber : ice
        return ZStack {
            Circle().stroke(color.opacity(0.25), lineWidth: 1)
            Circle().trim(from: 0, to: CGFloat(max(0, min(1, data.battery))))
                .stroke(color, style: StrokeStyle(lineWidth: 5, lineCap: .round))
                .rotationEffect(.degrees(-90)).padding(9)
            Circle().stroke(color.opacity(0.35), style: StrokeStyle(lineWidth: 1, dash: [2, 4])).padding(17)
            VStack(spacing: 3) {
                Text("BAT").font(.system(size: 10, design: .monospaced))
                Text(data.battery >= 0 ? "\(Int((data.battery * 100).rounded()))%" : "—")
                    .font(.system(size: 24, weight: .semibold, design: .monospaced))
                if warning { Image(systemName: "exclamationmark.triangle").font(.caption) }
            }
        }.foregroundStyle(color)
            .frame(width: 108, height: 108)
            .background(.black.opacity(0.6), in: Circle())
            .accessibilityElement(children: .combine)
    }
    private var diagnostics: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                batteryGauge.frame(maxWidth: .infinity)
                diagnosticRow("Battery", data.batteryState)
                diagnosticRow("Low power mode", data.lowPower ? "ON" : "OFF")
                diagnosticRow("Thermal", data.thermalName)
                diagnosticRow("Temperature °C", "UNAVAILABLE")
                diagnosticRow("Target display rate", "\(data.fps) FPS")
                diagnosticRow("Network path", data.network)
                diagnosticRow("Installed RAM", String(format: "%.1f GiB", data.physicalMemoryGB))
                diagnosticRow("CPU / GPU time", "NOT IMPLEMENTED")
                diagnosticRow("Backend RTT", "NOT CONFIGURED")
                diagnosticRow("Telemetry upload", "DISABLED")
            }.padding(14).background(.black.opacity(0.75), in: RoundedRectangle(cornerRadius: 12))
        }
    }
    private func diagnosticRow(_ name: String, _ value: String) -> some View {
        HStack {
            Text(name).foregroundStyle(.secondary)
            Spacer()
            Text(value).multilineTextAlignment(.trailing)
        }.font(.system(size: 12, design: .monospaced))
    }
}

private struct MetricTile: View {
    let title: String
    let value: String
    let history: [Double]
    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(title).font(.system(size: 9, design: .monospaced)).foregroundStyle(.secondary)
            Text(value).font(.system(size: 16, weight: .medium, design: .monospaced))
                .lineLimit(1).minimumScaleFactor(0.7)
            Canvas { context, size in
                guard history.count > 1, let lo = history.min(), let hi = history.max() else { return }
                let range = max(hi - lo, 0.01)
                var path = Path()
                for (i, value) in history.enumerated() {
                    let p = CGPoint(x: size.width * CGFloat(i) / CGFloat(history.count - 1),
                                    y: size.height * (0.9 - 0.8 * CGFloat((value - lo) / range)))
                    if i == 0 { path.move(to: p) } else { path.addLine(to: p) }
                }
                context.stroke(path, with: .color(ice.opacity(0.85)), lineWidth: 1)
            }.frame(height: 20).accessibilityHidden(true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(10)
        .background(.black.opacity(0.68), in: RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).stroke(ice.opacity(0.3)))
        .accessibilityElement(children: .combine)
    }
}

private struct GlobeWidget: View {
    var body: some View {
        Canvas { ctx, size in
            let r = min(size.width, size.height) * 0.44
            let center = CGPoint(x: size.width / 2, y: size.height / 2)
            let circle = CGRect(x: center.x-r, y: center.y-r, width: 2*r, height: 2*r)
            ctx.stroke(Path(ellipseIn: circle), with: .color(ice), lineWidth: 0.8)
            for factor in [0.28, 0.58, 0.85] {
                let w = r * CGFloat(factor)
                ctx.stroke(Path(ellipseIn: CGRect(x: center.x-w, y: center.y-r, width: 2*w, height: 2*r)), with: .color(ice.opacity(0.55)), lineWidth: 0.6)
            }
            for y in [-0.6, -0.3, 0.0, 0.3, 0.6] {
                let offset = CGFloat(y) * r
                let w = sqrt(max(0, r*r-offset*offset))
                var line = Path()
                line.move(to: CGPoint(x:center.x-w,y:center.y+offset))
                line.addLine(to: CGPoint(x:center.x+w,y:center.y+offset))
                ctx.stroke(line, with: .color(ice.opacity(0.5)), lineWidth: 0.6)
            }
        }
    }
}
private struct OrbitOverlay: View {
    let phase: Double
    var body: some View {
        Canvas { context, size in
            let center = CGPoint(x: size.width/2, y: size.height*0.49)
            let r = min(size.width*0.43, size.height*0.27)
            for i in 0..<3 {
                let radius = r - CGFloat(i)*9
                let rect = CGRect(x:center.x-radius,y:center.y-radius,width:2*radius,height:2*radius)
                context.stroke(Path(ellipseIn: rect), with: .color(ice.opacity(0.16 + Double(i)*0.08)), style: StrokeStyle(lineWidth: 1, dash: i == 1 ? [2,5] : []))
                var arc = Path()
                let angle = phase * 360 * (i.isMultiple(of: 2) ? 1 : -1) + Double(i*120)
                arc.addArc(center: center, radius: radius, startAngle: .degrees(angle), endAngle: .degrees(angle+48), clockwise: false)
                context.stroke(arc, with: .color(ice.opacity(0.85)), style: StrokeStyle(lineWidth: 2, lineCap: .round))
            }
            for index in 0..<120 {
                let a = Double(index)*Double.pi/60
                let length: CGFloat = index.isMultiple(of: 5) ? 8 : 3
                var tick = Path()
                tick.move(to: CGPoint(x:center.x+CGFloat(cos(a))*r,y:center.y+CGFloat(sin(a))*r))
                tick.addLine(to: CGPoint(x:center.x+CGFloat(cos(a))*(r+length),y:center.y+CGFloat(sin(a))*(r+length)))
                context.stroke(tick, with: .color(ice.opacity(0.45)), lineWidth: 0.7)
            }
            var orbit = context
            orbit.translateBy(x: center.x, y: center.y)
            orbit.rotate(by: .degrees(-28))
            orbit.stroke(Path(ellipseIn: CGRect(x:-r*1.07,y:-r*0.40,width:r*2.14,height:r*0.8)), with: .color(ice.opacity(0.5)), lineWidth: 1.5)
            let y = center.y - r*0.7 + CGFloat(phase)*r*1.4
            var scan = Path()
            scan.move(to: CGPoint(x: center.x-r, y: y))
            scan.addLine(to: CGPoint(x: center.x+r, y: y))
            context.stroke(scan, with: .linearGradient(Gradient(colors:[.clear,ice,.clear]), startPoint:CGPoint(x:center.x-r,y:y), endPoint:CGPoint(x:center.x+r,y:y)), lineWidth: 1.5)
        }
    }
}
