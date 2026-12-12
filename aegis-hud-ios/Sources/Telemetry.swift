import Foundation
import SwiftUI
import UIKit
import QuartzCore
import Network

enum HUDMode: String, CaseIterable, Identifiable {
    case selfie = "SELFIE", world = "WORLD", diagnostics = "DIAGNOSTICS"
    var id: String { rawValue }
}

enum ThermalPolicy {
    static func fps(_ state: ProcessInfo.ThermalState, lowPower: Bool) -> Int {
        if lowPower { return 30 }
        switch state {
        case .nominal, .fair: return 60
        case .serious, .critical: return 30
        @unknown default: return 30
        }
    }
    static func batteryWarning(_ level: Float) -> Bool {
        level >= 0 && level < 0.2
    }
}

@MainActor
final class Telemetry: NSObject, ObservableObject {
    @Published private(set) var battery: Float = -1
    @Published private(set) var batteryState = "UNKNOWN"
    @Published private(set) var thermal: ProcessInfo.ThermalState = .nominal
    @Published private(set) var lowPower = false
    @Published private(set) var network = "CHECKING"
    @Published private(set) var frameMS: Double?
    @Published private(set) var frameHistory: [Double] = []
    @Published private(set) var thermalHistory: [Double] = []
    private var displayLink: CADisplayLink?
    private var monitor: NWPathMonitor?
    private var ticks = 0
    private var lastTimestamp: CFTimeInterval?
    private var running = false
    private var generation = UUID()
    private var priorBatteryMonitoring = false

    var thermalName: String {
        switch thermal {
        case .nominal: "NOMINAL"
        case .fair: "FAIR"
        case .serious: "SERIOUS"
        case .critical: "CRITICAL"
        @unknown default: "UNKNOWN"
        }
    }
    var fps: Int { ThermalPolicy.fps(thermal, lowPower: lowPower) }
    var physicalMemoryGB: Double {
        Double(ProcessInfo.processInfo.physicalMemory) / 1_073_741_824
    }
    func start() {
        guard !running else { return }
        running = true
        generation = UUID()
        let activeGeneration = generation
        priorBatteryMonitoring = UIDevice.current.isBatteryMonitoringEnabled
        UIDevice.current.isBatteryMonitoringEnabled = true
        sample()
        let m = NWPathMonitor()
        m.pathUpdateHandler = { [weak self] path in
            let label: String
            if path.status != .satisfied { label = "OFFLINE" }
            else if path.usesInterfaceType(.wifi) { label = "WI-FI" }
            else if path.usesInterfaceType(.cellular) { label = "CELLULAR" }
            else { label = "CONNECTED" }
            Task { @MainActor [weak self] in
                guard let self, self.running, self.generation == activeGeneration else { return }
                self.network = label
            }
        }
        m.start(queue: DispatchQueue(label: "aegis.path"))
        monitor = m
        let link = CADisplayLink(target: self, selector: #selector(tick(_:)))
        link.preferredFramesPerSecond = fps
        link.add(to: .main, forMode: .common)
        displayLink = link
    }
    func stop() {
        guard running else { return }
        running = false
        generation = UUID()
        displayLink?.invalidate()
        displayLink = nil
        monitor?.cancel()
        monitor = nil
        UIDevice.current.isBatteryMonitoringEnabled = priorBatteryMonitoring
        lastTimestamp = nil
        ticks = 0
        frameMS = nil
        frameHistory.removeAll()
        network = "INACTIVE"
    }
    @objc private func tick(_ link: CADisplayLink) {
        let previous = lastTimestamp
        lastTimestamp = link.timestamp
        ticks += 1
        if ticks % 6 == 0, let previous {
            let ms = (link.timestamp - previous) * 1000
            if ms.isFinite && ms > 0 {
                frameMS = ms
                frameHistory = Array((frameHistory + [ms]).suffix(90))
            }
        }
        if ticks % max(1, fps) == 0 {
            sample()
            link.preferredFramesPerSecond = fps
        }
    }
    private func sample() {
        battery = UIDevice.current.batteryLevel
        switch UIDevice.current.batteryState {
        case .unknown: batteryState = "UNKNOWN"
        case .unplugged: batteryState = "UNPLUGGED"
        case .charging: batteryState = "CHARGING"
        case .full: batteryState = "FULL"
        @unknown default: batteryState = "UNKNOWN"
        }
        thermal = ProcessInfo.processInfo.thermalState
        lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled
        thermalHistory = Array((thermalHistory + [Double(thermal.rawValue)]).suffix(90))
    }
}
