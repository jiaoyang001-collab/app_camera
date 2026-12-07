import AVFoundation
import CoreImage
import JavaScriptCore
import UIKit

final class IOSStripPreview: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate {
    struct Detection: Decodable {
        let width: Int
        let height: Int
        let status: String
        let boxes: [[Double]]
    }

    let queue = DispatchQueue(label: "strip-preview", qos: .userInitiated)
    var onDetection: ((Detection) -> Void)?
    var onUnavailable: (() -> Void)?

    private let imageContext = CIContext(options: [.cacheIntermediates: false])
    private let colorSpace = CGColorSpaceCreateDeviceRGB()
    private lazy var detector = Self.makeDetector()
    private var lastAnalysis = -Double.infinity
    private var reportedUnavailable = false

    func captureOutput(_ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection) {
        let now = ProcessInfo.processInfo.systemUptime
        guard now - lastAnalysis >= 0.25, let pixels = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        lastAnalysis = now
        guard let detector = detector else {
            if !reportedUnavailable {
                reportedUnavailable = true
                DispatchQueue.main.async { [weak self] in self?.onUnavailable?() }
            }
            return
        }

        let frame = CIImage(cvPixelBuffer: pixels)
        let scale = 384 / max(frame.extent.width, frame.extent.height)
        let scaled = frame.transformed(by: CGAffineTransform(scaleX: scale, y: scale))
        let width = Int(scaled.extent.width.rounded(.down))
        let height = Int(scaled.extent.height.rounded(.down))
        guard width > 0, height > 0,
              let image = imageContext.createCGImage(scaled, from: CGRect(x: 0, y: 0, width: width, height: height)),
              let bitmap = CGContext(
                data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
                space: colorSpace,
                bitmapInfo: CGBitmapInfo.byteOrder32Big.rawValue | CGImageAlphaInfo.noneSkipLast.rawValue
              ) else { return }
        bitmap.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        guard let data = bitmap.data else { return }
        let encoded = Data(bytes: data, count: width * height * 4).base64EncodedString()
        guard let json = detector.call(withArguments: [encoded, width, height])?.toString(),
              let result = try? JSONDecoder().decode(Detection.self, from: Data(json.utf8)) else { return }
        DispatchQueue.main.async { [weak self] in self?.onDetection?(result) }
    }

    private static func makeDetector() -> JSValue? {
        let resource = Bundle.main.url(forResource: "strip-preview-marker", withExtension: "js")
            ?? Bundle(for: IOSStripPreview.self).url(forResource: "strip-preview-marker", withExtension: "js")
        guard let url = resource, let source = try? String(contentsOf: url, encoding: .utf8),
              let context = JSContext() else { return nil }
        // The shared browser module ends with an ES module export. JavaScriptCore evaluates its body as a script.
        let script = source.replacingOccurrences(of: #"(?m)^export \{[^\r\n]+\}\s*$"#, with: "", options: .regularExpression)
        context.evaluateScript(script)
        guard context.exception == nil else { return nil }
        return context.evaluateScript("""
            (() => {
                const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
                const codes = new Uint8Array(128);
                for (let i = 0; i < alphabet.length; i++) codes[alphabet.charCodeAt(i)] = i;
                const detector = createDetector({ maxDimension: 384, draw: false });
                return (encoded, width, height) => {
                    const pixels = new Uint8Array(width * height * 4);
                    for (let i = 0, j = 0; i < encoded.length; i += 4) {
                        const word = codes[encoded.charCodeAt(i)] << 18 |
                            codes[encoded.charCodeAt(i + 1)] << 12 |
                            codes[encoded.charCodeAt(i + 2)] << 6 | codes[encoded.charCodeAt(i + 3)];
                        pixels[j++] = word >> 16;
                        pixels[j++] = word >> 8;
                        pixels[j++] = word;
                    }
                    const result = detector.detectMarker({ data: pixels, width, height });
                    const boxes = (result.blocks || []).map(({ x, y, w, h }) => [x, y, w, h, 0]);
                    for (const cell of result.cells || []) {
                        const size = cell.size || result.cellSize || 10;
                        boxes.push([cell.x - size / 2, cell.y - size / 2, size, size, cell.ok ? 1 : 2]);
                    }
                    return JSON.stringify({ width, height, status: result.status || "fail", boxes });
                };
            })()
            """)
    }
}

final class IOSStripOverlay: UIView {
    var detection: IOSStripPreview.Detection? { didSet { setNeedsDisplay() } }

    override func draw(_ rect: CGRect) {
        guard let context = UIGraphicsGetCurrentContext() else { return }
        let size = detection.map { CGSize(width: $0.width, height: $0.height) } ?? CGSize(width: 4, height: 3)
        let preview = AVMakeRect(aspectRatio: size, insideRect: bounds)
        context.setStrokeColor(UIColor(red: 0.45, green: 0.65, blue: 0.9, alpha: 1).cgColor)
        context.setLineWidth(2)
        for x in [preview.minX + 1, preview.maxX - 1] {
            for y in [preview.minY + 1, preview.maxY - 1] {
                context.move(to: CGPoint(x: x + (x < preview.midX ? 18 : -18), y: y))
                context.addLine(to: CGPoint(x: x, y: y))
                context.addLine(to: CGPoint(x: x, y: y + (y < preview.midY ? 18 : -18)))
            }
        }
        context.strokePath()
        guard let detection = detection else { return }
        let colors: [UIColor] = [.cyan, UIColor(red: 0.54, green: 0.98, blue: 0.60, alpha: 1), .systemYellow]
        let scale = preview.width / size.width
        context.clip(to: preview)
        for box in detection.boxes where box.count == 5 {
            let kind = Int(box[4])
            guard colors.indices.contains(kind) else { continue }
            context.setStrokeColor(colors[kind].cgColor)
            context.stroke(CGRect(
                x: preview.minX + CGFloat(box[0]) * scale, y: preview.minY + CGFloat(box[1]) * scale,
                width: CGFloat(box[2]) * scale, height: CGFloat(box[3]) * scale
            ))
        }
    }
}