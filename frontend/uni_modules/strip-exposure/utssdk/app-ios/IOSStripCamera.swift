import AVFoundation
import Foundation
import ImageIO
import UIKit

public final class IOSStripCamera: UIViewController, AVCapturePhotoCaptureDelegate {
    private static var active: IOSStripCamera?

    public static func open(_ bracket: Bool, _ callback: @escaping (String) -> Void) {
        DispatchQueue.main.async {
            guard active == nil else {
                callback(encode(["error": "相机已打开"]))
                return
            }
            let window = UIApplication.shared.connectedScenes
                .compactMap { $0 as? UIWindowScene }
                .filter { $0.activationState == .foregroundActive }
                .flatMap { $0.windows }
                .first { $0.isKeyWindow }
            guard var presenter = window?.rootViewController else {
                callback(encode(["error": "无法打开相机窗口"]))
                return
            }
            while let shown = presenter.presentedViewController { presenter = shown }
            let controller = IOSStripCamera(bracket: bracket, callback: callback)
            active = controller
            controller.modalPresentationStyle = .fullScreen
            presenter.present(controller, animated: true)
        }
    }

    public static func cancel() {
        DispatchQueue.main.async { active?.cancelCapture() }
    }

    public static func readPhoto(_ path: String) -> String {
        guard isCapturePath(path), let data = try? Data(contentsOf: URL(fileURLWithPath: path)) else { return "" }
        return "data:image/jpeg;base64," + data.base64EncodedString()
    }

    public static func discardPhoto(_ path: String) {
        guard isCapturePath(path) else { return }
        try? FileManager.default.removeItem(atPath: path)
    }

    private static func isCapturePath(_ path: String) -> Bool {
        let url = URL(fileURLWithPath: path).standardizedFileURL
        return url.deletingLastPathComponent().path == FileManager.default.temporaryDirectory.standardizedFileURL.path
            && url.lastPathComponent.hasPrefix("strip-") && url.pathExtension == "jpg"
    }

    private static func encode(_ value: [String: Any]) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: value),
              let text = String(data: data, encoding: .utf8) else {
            return "{\"error\":\"相机结果无法读取\"}"
        }
        return text
    }

    private let bracket: Bool
    private let callback: (String) -> Void
    private let queue = DispatchQueue(label: "strip-camera")
    private let session = AVCaptureSession()
    private let output = AVCapturePhotoOutput()
    private var device: AVCaptureDevice?
    private var previewLayer: AVCaptureVideoPreviewLayer?
    private var photos: [[String: Any]] = []
    private var requestedBiases: [Float] = [0]
    private var seenBiases = Set<Float>()
    private var started = Date()
    private var finished = false
    private var captureID: Int64?
    private var usedFallback = false
    private let viewport = UIView()
    private let shutter = UIButton(type: .system)
    private let hint = UILabel()

    private init(bracket: Bool, callback: @escaping (String) -> Void) {
        self.bracket = bracket
        self.callback = callback
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { return nil }

    public override var supportedInterfaceOrientations: UIInterfaceOrientationMask { .portrait }

    public override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        let guide = UIView()
        guide.layer.borderWidth = 2
        guide.layer.cornerRadius = 12
        guide.layer.borderColor = UIColor(red: 0.46, green: 0.93, blue: 0.72, alpha: 1).cgColor
        viewport.addSubview(guide)
        guide.translatesAutoresizingMaskIntoConstraints = false
        hint.text = "将试纸和比色卡放入框内，保持手机稳定"
        hint.textColor = .white
        hint.textAlignment = .center
        hint.numberOfLines = 0
        shutter.setTitle(bracket ? "拍摄曝光序列" : "拍摄 0 EV", for: .normal)
        shutter.isEnabled = false
        shutter.addTarget(self, action: #selector(takePhoto), for: .touchUpInside)
        let cancel = UIButton(type: .system)
        cancel.setTitle("取消", for: .normal)
        cancel.addTarget(self, action: #selector(cancelCapture), for: .touchUpInside)
        let buttons = UIStackView(arrangedSubviews: [cancel, shutter])
        buttons.distribution = .fillEqually
        let stack = UIStackView(arrangedSubviews: [viewport, hint, buttons])
        stack.axis = .vertical
        stack.spacing = 12
        stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stack)
        let safe = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: safe.topAnchor),
            stack.bottomAnchor.constraint(equalTo: safe.bottomAnchor, constant: -8),
            stack.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
            buttons.heightAnchor.constraint(equalToConstant: 48),
            guide.leadingAnchor.constraint(equalTo: viewport.leadingAnchor, constant: 18),
            guide.trailingAnchor.constraint(equalTo: viewport.trailingAnchor, constant: -18),
            guide.centerYAnchor.constraint(equalTo: viewport.centerYAnchor),
            guide.heightAnchor.constraint(equalToConstant: 120),
        ])

        NotificationCenter.default.addObserver(
            self, selector: #selector(backgrounded), name: UIApplication.didEnterBackgroundNotification, object: nil)
        NotificationCenter.default.addObserver(
            self, selector: #selector(interrupted(_:)), name: .AVCaptureSessionWasInterrupted, object: session)
        NotificationCenter.default.addObserver(
            self, selector: #selector(interrupted(_:)), name: .AVCaptureSessionRuntimeError, object: session)
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized: queue.async { self.configure() }
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .video) { allowed in
                self.queue.async {
                    if allowed { self.configure() }
                    else { self.finish(error: "相机权限未授权") }
                }
            }
        default: queue.async { self.finish(error: "相机权限未授权") }
        }
    }

    deinit { NotificationCenter.default.removeObserver(self) }

    public override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        previewLayer?.frame = viewport.bounds
    }

    private func configure() {
        guard !finished else { return }
        guard let back = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .back),
              let input = try? AVCaptureDeviceInput(device: back) else {
            finish(error: "没有可用的后置相机")
            return
        }
        session.beginConfiguration()
        if session.canSetSessionPreset(.photo) { session.sessionPreset = .photo }
        guard session.canAddInput(input), session.canAddOutput(output) else {
            session.commitConfiguration()
            finish(error: "相机配置失败")
            return
        }
        session.addInput(input)
        session.addOutput(output)
        if let connection = output.connection(with: .video), connection.isVideoOrientationSupported {
            connection.videoOrientation = .portrait
        }
        session.commitConfiguration()
        guard output.availablePhotoCodecTypes.contains(.jpeg) else {
            finish(error: "相机无法输出 JPEG")
            return
        }
        device = back
        let layer = AVCaptureVideoPreviewLayer(session: session)
        layer.videoGravity = .resizeAspectFill
        DispatchQueue.main.async {
            self.viewport.layer.insertSublayer(layer, at: 0)
            self.previewLayer = layer
            layer.frame = self.viewport.bounds
            if let connection = layer.connection, connection.isVideoOrientationSupported {
                connection.videoOrientation = .portrait
            }
        }
        session.startRunning()
        if session.isRunning {
            DispatchQueue.main.async { self.shutter.isEnabled = true }
        } else {
            finish(error: "相机未能启动")
        }
    }

    @objc private func takePhoto() {
        shutter.isEnabled = false
        hint.text = "正在拍摄，请保持稳定"
        queue.async {
            self.started = Date()
            self.waitForMetering()
        }
    }

    private func waitForMetering() {
        guard !finished, session.isRunning, let device = device else { return }
        if (device.isAdjustingFocus || device.isAdjustingExposure || device.isAdjustingWhiteBalance),
           Date().timeIntervalSince(started) < 1.2 {
            queue.asyncAfter(deadline: .now() + 0.075) { self.waitForMetering() }
            return
        }
        if (try? device.lockForConfiguration()) != nil {
            if device.isFocusModeSupported(.locked) { device.focusMode = .locked }
            if device.isWhiteBalanceModeSupported(.locked) { device.whiteBalanceMode = .locked }
            if device.isExposureModeSupported(.continuousAutoExposure) { device.exposureMode = .continuousAutoExposure }
            device.unlockForConfiguration()
        }
        var biases: [Float] = [0]
        if bracket && output.maxBracketedCapturePhotoCount > 1 {
            for requested in [Float(-1), Float(1)] {
                let bias = min(max(requested, device.minExposureTargetBias), device.maxExposureTargetBias)
                if !biases.contains(bias) && biases.count < output.maxBracketedCapturePhotoCount {
                    biases.append(bias)
                }
            }
        }
        capture(biases)
    }

    private func capture(_ biases: [Float]) {
        requestedBiases = biases
        let format: [String: Any] = [AVVideoCodecKey: AVVideoCodecType.jpeg]
        let settings: AVCapturePhotoSettings
        if biases.count > 1 {
            let legs = biases.map { AVCaptureAutoExposureBracketedStillImageSettings.autoExposureSettings(exposureTargetBias: $0) }
            settings = AVCapturePhotoBracketSettings(rawPixelFormatType: 0, processedFormat: format, bracketedSettings: legs)
        } else {
            settings = AVCapturePhotoSettings(format: format)
        }
        settings.photoQualityPrioritization = .speed
        captureID = settings.uniqueID
        let id = settings.uniqueID
        output.capturePhoto(with: settings, delegate: self)
        queue.asyncAfter(deadline: .now() + 8) {
            guard !self.finished, self.captureID == id else { return }
            self.completeCapture()
        }
    }

    public func photoOutput(_ output: AVCapturePhotoOutput, didFinishProcessingPhoto photo: AVCapturePhoto, error: Error?) {
        queue.async {
            guard !self.finished, photo.resolvedSettings.uniqueID == self.captureID,
                  error == nil, let data = photo.fileDataRepresentation() else { return }
            let exif = photo.metadata[kCGImagePropertyExifDictionary as String] as? [String: Any] ?? [:]
            let sequence = photo.sequenceCount
            let reportedBias = (photo.bracketSettings as? AVCaptureAutoExposureBracketedStillImageSettings)?.exposureTargetBias
            let requestedBias = self.requestedBiases.indices.contains(sequence - 1)
                ? self.requestedBiases[sequence - 1] : 0
            let ev = reportedBias ?? requestedBias
            guard self.seenBiases.insert(ev).inserted else { return }
            let path = FileManager.default.temporaryDirectory.appendingPathComponent("strip-" + UUID().uuidString + ".jpg")
            do {
                try data.write(to: path, options: .atomic)
                var entry: [String: Any] = ["ev": ev, "path": path.path]
                if let duration = exif[kCGImagePropertyExifExposureTime as String] { entry["exposureSeconds"] = duration }
                if let iso = (exif[kCGImagePropertyExifISOSpeedRatings as String] as? [NSNumber])?.first { entry["iso"] = iso }
                self.photos.append(entry)
            } catch {
                self.seenBiases.remove(ev)
                IOSStripCamera.discardPhoto(path.path)
            }
        }
    }

    public func photoOutput(_ output: AVCapturePhotoOutput, didFinishCaptureFor settings: AVCaptureResolvedPhotoSettings, error: Error?) {
        queue.async {
            guard !self.finished, settings.uniqueID == self.captureID else { return }
            if self.photos.isEmpty && self.requestedBiases.count > 1 {
                self.usedFallback = true
                self.capture([0])
            } else {
                self.completeCapture()
            }
        }
    }

    private func completeCapture() {
        if photos.isEmpty {
            finish(error: "未能获取照片，请调整光照后重拍")
        } else {
            var response: [String: Any] = [
                "photos": photos, "elapsedMs": Int(Date().timeIntervalSince(started) * 1000)
            ]
            if usedFallback { response["message"] = "包围曝光失败，已回退到单张" }
            finish(response: response)
        }
    }

    @objc private func cancelCapture() { queue.async { self.finish(error: "拍摄已取消") } }
    @objc private func backgrounded() { queue.async { self.finish(error: "相机已关闭，请重新拍摄") } }
    @objc private func interrupted(_ notification: Notification) {
        queue.async { self.finish(error: "相机会话中断，请重新拍摄") }
    }

    private func finish(error: String) {
        finish(response: ["error": error])
    }

    private func finish(response: [String: Any]) {
        guard !finished else { return }
        finished = true
        captureID = nil
        if session.isRunning { session.stopRunning() }
        if response["error"] != nil {
            photos.compactMap { $0["path"] as? String }.forEach { IOSStripCamera.discardPhoto($0) }
        }
        DispatchQueue.main.async {
            self.dismiss(animated: true) {
                IOSStripCamera.active = nil
                self.callback(IOSStripCamera.encode(response))
            }
        }
    }
}
