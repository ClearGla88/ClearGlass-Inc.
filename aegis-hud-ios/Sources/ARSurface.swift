import SwiftUI
import UIKit
import AVFoundation
@preconcurrency import ARKit
@preconcurrency import SceneKit
import Metal

@MainActor
struct ARSurface: UIViewRepresentable {
    let mode: HUDMode
    let fps: Int
    let report: @MainActor (String) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(report: report) }
    func makeUIView(context: Context) -> ARSCNView {
        let view = ARSCNView(frame: .zero, options: nil)
        view.delegate = context.coordinator
        view.session.delegate = context.coordinator
        view.autoenablesDefaultLighting = false
        view.automaticallyUpdatesLighting = true
        view.preferredFramesPerSecond = fps
        view.scene = SCNScene()
        context.coordinator.start(view, mode: mode)
        return view
    }
    func updateUIView(_ view: ARSCNView, context: Context) {
        view.preferredFramesPerSecond = fps
        context.coordinator.start(view, mode: mode)
    }
    static func dismantleUIView(_ view: ARSCNView, coordinator: Coordinator) {
        view.session.pause()
        view.session.delegate = nil
        view.delegate = nil
    }

    final class Coordinator: NSObject, ARSCNViewDelegate, ARSessionDelegate {
        private let report: @MainActor (String) -> Void
        @MainActor private var currentMode: HUDMode?
        init(report: @escaping @MainActor (String) -> Void) {
            self.report = report
        }
        @MainActor func start(_ view: ARSCNView, mode: HUDMode) {
            guard currentMode != mode else { return }
            currentMode = mode
            guard AVCaptureDevice.authorizationStatus(for: .video) == .authorized else {
                view.session.pause()
                report("CAMERA NOT AUTHORIZED")
                return
            }
            let config: ARConfiguration
            switch mode {
            case .selfie:
                guard ARFaceTrackingConfiguration.isSupported else {
                    report("FACE TRACKING UNAVAILABLE")
                    return
                }
                let face = ARFaceTrackingConfiguration()
                face.maximumNumberOfTrackedFaces = 1
                config = face
            case .world:
                guard ARWorldTrackingConfiguration.isSupported else {
                    report("WORLD TRACKING UNAVAILABLE")
                    return
                }
                let world = ARWorldTrackingConfiguration()
                world.planeDetection = [.horizontal, .vertical]
                if ARWorldTrackingConfiguration.supportsSceneReconstruction(.mesh) {
                    world.sceneReconstruction = .mesh
                }
                config = world
            case .diagnostics:
                view.session.pause()
                return
            }
            report("ACQUIRING TRACKING")
            view.session.run(config, options: [.resetTracking, .removeExistingAnchors])
        }
        private func status(_ message: String) {
            let callback = report
            Task { @MainActor in callback(message) }
        }
        func session(_ session: ARSession, didFailWithError error: Error) {
            status("AR SESSION ERROR")
        }
        func sessionWasInterrupted(_ session: ARSession) {
            status("CAMERA INTERRUPTED")
        }
        func session(_ session: ARSession, cameraDidChangeTrackingState camera: ARCamera) {
            switch camera.trackingState {
            case .normal: status("POSE TRACKING ACTIVE")
            case .limited: status("TRACKING LIMITED")
            case .notAvailable: status("TRACKING UNAVAILABLE")
            }
        }
        func renderer(_ renderer: any SCNSceneRenderer, nodeFor anchor: ARAnchor) -> SCNNode? {
            guard let device = renderer.device else { return nil }
            if let face = anchor as? ARFaceAnchor,
               let geometry = ARSCNFaceGeometry(device: device) {
                geometry.update(from: face.geometry)
                let material = SCNMaterial()
                material.diffuse.contents = UIColor.cyan.withAlphaComponent(0.40)
                material.emission.contents = UIColor(red: 0.1, green: 0.75, blue: 0.9, alpha: 1)
                material.lightingModel = .constant
                material.fillMode = .lines
                material.isDoubleSided = true
                material.transparency = 0.55
                geometry.materials = [material]
                let root = SCNNode(geometry: geometry)
                root.name = "face-mesh"
                let point = SCNSphere(radius: 0.003)
                point.firstMaterial?.diffuse.contents = UIColor.cyan
                point.firstMaterial?.emission.contents = UIColor.cyan
                let gaze = SCNNode(geometry: point)
                gaze.name = "gaze"
                gaze.simdPosition = face.lookAtPoint
                root.addChildNode(gaze)
                return root
            }
            if let plane = anchor as? ARPlaneAnchor,
               let geometry = ARSCNPlaneGeometry(device: device) {
                geometry.update(from: plane.geometry)
                let material = SCNMaterial()
                material.diffuse.contents = UIColor.cyan.withAlphaComponent(0.23)
                material.fillMode = .lines
                material.lightingModel = .constant
                material.isDoubleSided = true
                geometry.materials = [material]
                return SCNNode(geometry: geometry)
            }
            return nil
        }
        func renderer(_ renderer: any SCNSceneRenderer, didUpdate node: SCNNode, for anchor: ARAnchor) {
            if let face = anchor as? ARFaceAnchor,
               let geometry = node.geometry as? ARSCNFaceGeometry {
                geometry.update(from: face.geometry)
                node.childNode(withName: "gaze", recursively: false)?.simdPosition = face.lookAtPoint
                node.isHidden = !face.isTracked
            } else if let plane = anchor as? ARPlaneAnchor,
                      let geometry = node.geometry as? ARSCNPlaneGeometry {
                geometry.update(from: plane.geometry)
            }
        }
    }
}
