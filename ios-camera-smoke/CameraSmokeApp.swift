import Foundation
import SwiftUI

@main
struct CameraSmokeApp: App {
    var body: some Scene {
        WindowGroup { CameraSmokeView() }
    }
}

private struct CameraSmokeView: View {
    @State private var isCapturing = false
    @State private var status = "每档拍摄 3 张，用于验证原生分档采集。"
    @State private var groups: [CaptureGroup] = []

    var body: some View {
        NavigationView {
            List {
                Section {
                    Button("0 EV 对照 · 3 张") { beginCapture(bracket: false) }
                    Button("三档曝光对比 · 每档 3 张") { beginCapture(bracket: true) }
                }
                .disabled(isCapturing)
                Section("拍摄结果") {
                    Text(status).accessibilityIdentifier("capture-status")
                }
                ForEach(groups, id: \.requestedEv) { group in
                    Section(CapturedPhoto.evText(group.requestedEv)) {
                        Text("采集 \(group.photos.count)/\(group.targetCount)")
                        ForEach(group.photos, id: \.path) { photo in
                            Text(photo.metadata).font(.footnote)
                        }
                        ForEach(group.issues, id: \.self) { issue in
                            Text(issue).foregroundStyle(.secondary)
                        }
                    }
                }
            }
            .navigationTitle("试纸相机测试")
        }
        .navigationViewStyle(.stack)
    }

    private func beginCapture(bracket: Bool) {
        groups = []
        guard let limits = try? JSONDecoder().decode(
            ExposureLimits.self, from: Data(IOSStripCamera.exposureCapabilities().utf8)
        ) else {
            status = "无法读取后置相机能力"
            return
        }
        if bracket && (limits.minStep >= 0 || limits.maxStep <= 0) {
            status = "此相机不支持正、负曝光补偿"
            return
        }
        let steps = Int((1.5 / limits.stepEv).rounded())
        let count = min(3, limits.maxPhotos)
        let settings: [String: Any] = [
            "cameraId": limits.cameraId, "stepEv": limits.stepEv, "zeroCount": count,
            "negativeCount": count, "positiveCount": count, "negativeStep": max(limits.minStep, -steps),
            "positiveStep": min(limits.maxStep, steps)
        ]
        guard let encoded = try? JSONSerialization.data(withJSONObject: settings),
              let json = String(data: encoded, encoding: .utf8) else {
            status = "无法生成拍摄设置"
            return
        }

        isCapturing = true
        status = "等待拍摄"
        IOSStripCamera.openConfigured(bracket, json) { payload in
            isCapturing = false
            guard let response = try? JSONDecoder().decode(CaptureResponse.self, from: Data(payload.utf8)) else {
                status = "无法读取相机回调"
                return
            }
            if let error = response.error {
                status = error
                return
            }
            groups = response.groups ?? []
            let photos = groups.flatMap(\.photos)
            photos.forEach { IOSStripCamera.discardPhoto($0.path) }
            let total = groups.reduce(0) { $0 + $1.targetCount }
            status = "收到 \(photos.count)/\(total) 张照片"
            if let elapsed = response.elapsedMs { status += " · \(elapsed) ms" }
        }
    }
}

private struct ExposureLimits: Decodable {
    let cameraId: String
    let minStep: Int
    let maxStep: Int
    let stepEv: Double
    let maxPhotos: Int
}

private struct CaptureResponse: Decodable {
    let groups: [CaptureGroup]?
    let elapsedMs: Int?
    let error: String?
}

private struct CaptureGroup: Decodable {
    let requestedEv: Double
    let targetCount: Int
    let photos: [CapturedPhoto]
    let issues: [String]
}

private struct CapturedPhoto: Decodable {
    let ev: Double?
    let path: String
    let exposureSeconds: Double?
    let iso: Double?

    static func evText(_ ev: Double) -> String {
        let sign = ev > 0 ? "+" : ""
        return sign + ev.formatted(.number.precision(.fractionLength(0...2))) + " EV"
    }

    var metadata: String {
        let reported = ev.map { Self.evText($0) } ?? "EV 未报告"
        let shutter = exposureSeconds.map { ($0 * 1000).formatted(.number.precision(.fractionLength(0...2))) + " ms" }
        let sensitivity = iso.map { "ISO " + $0.formatted(.number.precision(.fractionLength(0))) }
        return [reported, shutter, sensitivity].compactMap { $0 }.joined(separator: " · ")
    }
}