import Foundation
import SwiftUI

@main
struct CameraSmokeApp: App {
    var body: some Scene {
        WindowGroup {
            CameraSmokeView()
        }
    }
}

private struct CameraSmokeView: View {
    @State private var isCapturing = false
    @State private var status = "选择一种模式，然后在取景界面按下快门。"
    @State private var photos: [CapturedPhoto] = []

    var body: some View {
        NavigationView {
            List {
                Section {
                    Button("0 EV 单拍") { beginCapture(bracket: false) }
                    Button("三档包围曝光") { beginCapture(bracket: true) }
                }
                .disabled(isCapturing)

                Section("拍摄结果") {
                    Text(status)
                        .accessibilityIdentifier("capture-status")
                    ForEach(photos, id: \.path) { photo in
                        VStack(alignment: .leading, spacing: 4) {
                            Text(photo.ev.formatted(.number.precision(.fractionLength(0...2)).sign(strategy: .always())) + " EV")
                                .font(.headline)
                            Text(photo.metadata)
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                        }
                    }
                }
            }
            .navigationTitle("试纸相机测试")
        }
        .navigationViewStyle(.stack)
    }

    private func beginCapture(bracket: Bool) {
        isCapturing = true
        photos = []
        status = "等待拍摄"
        IOSStripCamera.open(bracket) { payload in
            isCapturing = false
            guard let response = try? JSONDecoder().decode(CaptureResponse.self, from: Data(payload.utf8)) else {
                status = "无法读取相机回调"
                return
            }
            if let error = response.error {
                status = error
                return
            }

            let captured = response.photos ?? []
            photos = captured.sorted { $0.ev < $1.ev }
            captured.forEach { IOSStripCamera.discardPhoto($0.path) }

            var summary = "收到 " + String(captured.count) + "/" + (bracket ? "3" : "1") + " 张照片"
            if let elapsed = response.elapsedMs {
                summary += " · " + String(elapsed) + " ms"
            }
            if let message = response.message {
                summary += "\n" + message
            }
            status = summary
        }
    }
}

private struct CaptureResponse: Decodable {
    let photos: [CapturedPhoto]?
    let elapsedMs: Int?
    let error: String?
    let message: String?
}

private struct CapturedPhoto: Decodable {
    let ev: Double
    let path: String
    let exposureSeconds: Double?
    let iso: Double?

    var metadata: String {
        let shutter = exposureSeconds.map { ($0 * 1000).formatted(.number.precision(.fractionLength(0...2))) + " ms" }
        let sensitivity = iso.map { "ISO " + $0.formatted(.number.precision(.fractionLength(0))) }
        let values = [shutter, sensitivity].compactMap { $0 }
        return values.isEmpty ? "未报告快门或 ISO" : values.joined(separator: " · ")
    }
}