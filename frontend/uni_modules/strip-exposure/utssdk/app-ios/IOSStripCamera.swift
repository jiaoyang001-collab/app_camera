import AVFoundation
import Foundation
import ImageIO
import UIKit

public final class IOSStripCamera: UIViewController, AVCapturePhotoCaptureDelegate {
    private static var active: IOSStripCamera?
    private static let evStep: Float = 0.5
    private static let maxPhotos = 10
    private static let maxPixels = 5_000_000.0

    private struct Settings: Decodable {
        let cameraId: String
        let stepEv: Float
        let zeroCount: Int
        let negativeCount: Int?
        let positiveCount: Int?
        let negativeStep: Int?
        let positiveStep: Int?
    }

    private struct Group {
        let bias: Float
        let targetCount: Int
        var photos: [[String: Any]] = []
        var issues: [String] = []

        var payload: [String: Any] {
            ["requestedEv": bias, "targetCount": targetCount, "photos": photos, "issues": issues]
        }
    }

    private static func backCamera() -> AVCaptureDevice? {
        AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .back)
    }

    private static func limits(for camera: AVCaptureDevice) -> (min: Int, max: Int) {
        guard camera.isExposureModeSupported(.continuousAutoExposure) else { return (0, 0) }
        return (
            min(0, Int(ceil(camera.minExposureTargetBias / evStep))),
            max(0, Int(floor(camera.maxExposureTargetBias / evStep)))
        )
    }

    public static func exposureCapabilities() -> String {
        guard let camera = backCamera() else { return encode(["error": "没有可用的后置相机"]) }
        let range = limits(for: camera)
        return encode([
            "cameraId": camera.uniqueID, "minStep": range.min, "maxStep": range.max,
            "stepEv": evStep, "maxPhotos": maxPhotos, "selectionStep": true
        ])
    }

    public static func openConfigured(_ bracket: Bool, _ settings: String, _ callback: @escaping (String) -> Void) {
        guard let config = try? JSONDecoder().decode(Settings.self, from: Data(settings.utf8)) else {
            callback(encode(["error": "拍摄设置无效"]))
            return
        }
        present(bracket, settings: config, callback)
    }

    public static func open(_ bracket: Bool, _ callback: @escaping (String) -> Void) {
        present(bracket, settings: nil, callback)
    }

    private static func present(_ bracket: Bool, settings: Settings?, _ callback: @escaping (String) -> Void) {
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
            let controller = IOSStripCamera(bracket: bracket, configuredSettings: settings, callback: callback)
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
    private let configuredSettings: Settings?
    private var groups: [Group] = []
    private var groupIndex = 0
    private var groupAttempts = 0
    private var shotBias: Float?
    private var shotSaved = false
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
    private let livePreview = IOSStripPreview()
    private let videoOutput = AVCaptureVideoDataOutput()
    private let overlay = IOSStripOverlay()
    private let location = UILabel()
    private let countdown = UILabel()
    private var countdownTimer: Timer?
    private var deadline: TimeInterval = 0
    private var lastDetectionTime: TimeInterval = 0
    private let shutter = UIButton(type: .system)
    private let hint = UILabel()

    private init(bracket: Bool, configuredSettings: Settings?, callback: @escaping (String) -> Void) {
        self.bracket = bracket
        self.configuredSettings = configuredSettings
        self.callback = callback
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { return nil }

    public override var supportedInterfaceOrientations: UIInterfaceOrientationMask { .landscapeRight }
    public override var preferredInterfaceOrientationForPresentation: UIInterfaceOrientation { .landscapeRight }
    public override var prefersStatusBarHidden: Bool { true }

    public override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        viewport.clipsToBounds = true
        overlay.backgroundColor = .clear
        overlay.isOpaque = false
        overlay.isUserInteractionEnabled = false
        overlay.contentMode = .redraw
        overlay.frame = viewport.bounds
        overlay.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        viewport.addSubview(overlay)

        hint.text = "请让试纸、6 个定位色块和上下色带完整入镜"
        hint.textColor = .white
        hint.numberOfLines = 0
        hint.font = .systemFont(ofSize: 14)
        location.text = "正在打开相机"
        location.textColor = .systemTeal
        location.numberOfLines = 0
        location.font = .systemFont(ofSize: 14)
        countdown.text = "倒计时  60s"
        countdown.textColor = .white
        countdown.textAlignment = .center
        countdown.font = .monospacedDigitSystemFont(ofSize: 23, weight: .medium)
        countdown.accessibilityIdentifier = "capture-countdown"

        let cancel = UIButton(type: .system)
        for (button, title) in [(cancel, "取消"), (shutter, "立即拍照")] {
            button.setTitle(title, for: .normal)
            button.setTitleColor(.white, for: .normal)
            button.setTitleColor(.lightGray, for: .disabled)
            button.backgroundColor = .darkGray
            button.layer.cornerRadius = 4
            button.heightAnchor.constraint(equalToConstant: 40).isActive = true
        }
        shutter.isEnabled = false
        shutter.addTarget(self, action: #selector(takePhoto), for: .touchUpInside)
        cancel.addTarget(self, action: #selector(cancelCapture), for: .touchUpInside)
        let panel = UIStackView(arrangedSubviews: [hint, location, countdown, cancel, shutter])
        panel.axis = .vertical
        panel.spacing = 8
        panel.translatesAutoresizingMaskIntoConstraints = false
        viewport.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(viewport)
        view.addSubview(panel)
        let safe = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            viewport.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: 8),
            viewport.topAnchor.constraint(equalTo: safe.topAnchor, constant: 4),
            viewport.bottomAnchor.constraint(equalTo: safe.bottomAnchor, constant: -4),
            viewport.trailingAnchor.constraint(equalTo: panel.leadingAnchor, constant: -12),
            panel.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -10),
            panel.widthAnchor.constraint(equalTo: safe.widthAnchor, multiplier: 0.24),
            panel.centerYAnchor.constraint(equalTo: safe.centerYAnchor)
        ])

        livePreview.onDetection = { [weak self] detection in
            guard let self = self, self.shutter.isEnabled else { return }
            self.lastDetectionTime = ProcessInfo.processInfo.systemUptime
            self.overlay.detection = detection
            switch detection.status {
            case "ok": self.location.text = "已定位，请保持手机稳定"
            case "degraded": self.location.text = "已定位，请检查反光、阴影和试纸位置"
            default: self.location.text = "正在定位，请保持比色卡完整入镜"
            }
        }
        livePreview.onUnavailable = { [weak self] in
            self?.location.text = "定位资源无法加载，可手动拍照"
        }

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

    public override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        if #available(iOS 16.0, *) {
            setNeedsUpdateOfSupportedInterfaceOrientations()
            view.window?.windowScene?.requestGeometryUpdate(.iOS(interfaceOrientations: .landscapeRight))
        }
    }

    private func startCountdown(hasPreview: Bool) {
        location.text = hasPreview ? "正在定位" : "实时定位不可用，可手动拍照"
        shutter.isEnabled = true
        deadline = ProcessInfo.processInfo.systemUptime + 60
        countdownTimer = Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { [weak self] _ in
            self?.updateCountdown()
        }
        updateCountdown()
    }

    private func updateCountdown() {
        let now = ProcessInfo.processInfo.systemUptime
        let remaining = max(0, Int(ceil(deadline - now)))
        countdown.text = "倒计时  \(remaining)s"
        if overlay.detection != nil && now - lastDetectionTime > 1.2 {
            overlay.detection = nil
            location.text = "正在定位，请保持比色卡完整入镜"
        }
        if remaining == 0 { takePhoto() }
    }

    public override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        previewLayer?.frame = viewport.bounds
    }

    private func configure() {
        guard !finished else { return }
        guard let back = Self.backCamera(),
              let input = try? AVCaptureDeviceInput(device: back) else {
            finish(error: "没有可用的后置相机")
            return
        }
        if let configuredSettings = configuredSettings {
            guard prepareGroups(configuredSettings, camera: back) else { return }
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
        let hasPreview = session.canAddOutput(videoOutput)
        if hasPreview {
            videoOutput.alwaysDiscardsLateVideoFrames = true
            videoOutput.setSampleBufferDelegate(livePreview, queue: livePreview.queue)
            session.addOutput(videoOutput)
            if let connection = videoOutput.connection(with: .video), connection.isVideoOrientationSupported {
                connection.videoOrientation = .landscapeRight
            }
        }
        if let connection = output.connection(with: .video), connection.isVideoOrientationSupported {
            connection.videoOrientation = .landscapeRight
        }
        session.commitConfiguration()
        guard output.availablePhotoCodecTypes.contains(.jpeg) else {
            finish(error: "相机无法输出 JPEG")
            return
        }
        if (try? back.lockForConfiguration()) != nil {
            if back.isFocusPointOfInterestSupported { back.focusPointOfInterest = CGPoint(x: 0.5, y: 0.5) }
            if back.isFocusModeSupported(.continuousAutoFocus) { back.focusMode = .continuousAutoFocus }
            back.unlockForConfiguration()
        }
        device = back
        let layer = AVCaptureVideoPreviewLayer(session: session)
        layer.videoGravity = .resizeAspect
        DispatchQueue.main.async {
            self.viewport.layer.insertSublayer(layer, at: 0)
            self.previewLayer = layer
            layer.frame = self.viewport.bounds
            if let connection = layer.connection, connection.isVideoOrientationSupported {
                connection.videoOrientation = .landscapeRight
            }
        }
        session.startRunning()
        if session.isRunning {
            DispatchQueue.main.async { self.startCountdown(hasPreview: hasPreview) }
        } else {
            finish(error: "相机未能启动")
        }
    }

    @objc private func takePhoto() {
        guard shutter.isEnabled else { return }
        shutter.isEnabled = false
        countdownTimer?.invalidate()
        countdownTimer = nil
        overlay.detection = nil
        location.text = "正在拍摄，请保持稳定"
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
        if configuredSettings != nil {
            startGroup()
            return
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

    private func prepareGroups(_ settings: Settings, camera: AVCaptureDevice) -> Bool {
        guard settings.cameraId == camera.uniqueID, settings.stepEv == Self.evStep else {
            finish(error: "相机曝光能力已变化，请重新读取相机能力")
            return false
        }
        let countRange = 1...Self.maxPhotos
        guard countRange.contains(settings.zeroCount) else {
            finish(error: "每档拍摄张数须为 1–10 张")
            return false
        }
        groups = [Group(bias: 0, targetCount: settings.zeroCount)]
        if !bracket { return true }

        let range = Self.limits(for: camera)
        guard let negative = settings.negativeStep, let positive = settings.positiveStep,
              negative < 0, negative >= range.min, positive > 0, positive <= range.max else {
            finish(error: "曝光补偿超出相机范围，请重新读取相机能力并选择档位")
            return false
        }
        guard let negativeCount = settings.negativeCount, let positiveCount = settings.positiveCount,
              countRange.contains(negativeCount), countRange.contains(positiveCount) else {
            finish(error: "每档拍摄张数须为 1–10 张")
            return false
        }
        groups.append(Group(bias: Float(negative) * Self.evStep, targetCount: negativeCount))
        groups.append(Group(bias: Float(positive) * Self.evStep, targetCount: positiveCount))
        return true
    }

    private func startGroup() {
        guard !finished, let camera = device else { return }
        guard groups.indices.contains(groupIndex) else {
            finish(response: ["groups": groups.map(\.payload), "elapsedMs": Int(Date().timeIntervalSince(started) * 1000)])
            return
        }
        groupAttempts = 0
        let index = groupIndex
        let bias = groups[index].bias
        updateCaptureStatus("正在稳定 \(bias) EV 曝光")
        guard camera.isExposureModeSupported(.continuousAutoExposure) else {
            // The only valid group on a camera without compensation is the baseline.
            captureGroupPhoto()
            return
        }
        do {
            try camera.lockForConfiguration()
            camera.exposureMode = .continuousAutoExposure
            let deadline = ProcessInfo.processInfo.systemUptime + 2.5
            camera.setExposureTargetBias(bias) { [weak self] _ in
                self?.queue.async { [weak self] in self?.waitForGroupExposure(index, until: deadline) }
            }
            camera.unlockForConfiguration()
            queue.asyncAfter(deadline: .now() + 2.5) { [weak self] in
                guard let self = self, self.isWaitingForGroup(index) else { return }
                self.advanceGroup(issue: "曝光未能稳定")
            }
        } catch {
            advanceGroup(issue: "无法设置曝光补偿")
        }
    }

    private func isWaitingForGroup(_ index: Int) -> Bool {
        !finished && groupIndex == index && groupAttempts == 0
    }

    private func waitForGroupExposure(_ index: Int, until deadline: TimeInterval) {
        guard isWaitingForGroup(index), let camera = device else { return }
        if camera.isAdjustingExposure || abs(camera.exposureTargetBias - groups[index].bias) > 0.05 {
            if ProcessInfo.processInfo.systemUptime >= deadline {
                advanceGroup(issue: "曝光未能稳定")
            } else {
                queue.asyncAfter(deadline: .now() + 0.075) { [weak self] in
                    self?.waitForGroupExposure(index, until: deadline)
                }
            }
            return
        }
        if camera.isExposureModeSupported(.locked), (try? camera.lockForConfiguration()) != nil {
            camera.exposureMode = .locked
            camera.unlockForConfiguration()
        }
        captureGroupPhoto()
    }

    private func captureGroupPhoto() {
        let group = groups[groupIndex]
        groupAttempts += 1
        shotSaved = false
        shotBias = device?.exposureTargetBias
        updateCaptureStatus("\(group.bias) EV · 连拍 \(groupAttempts)/\(group.targetCount)")
        capture([group.bias])
    }

    private func advanceGroup(issue: String? = nil) {
        if let issue = issue { recordGroupIssue(issue) }
        groupIndex += 1
        queue.async { [weak self] in self?.startGroup() }
    }

    private func recordGroupIssue(_ issue: String) {
        if !groups[groupIndex].issues.contains(issue) { groups[groupIndex].issues.append(issue) }
    }

    private func updateCaptureStatus(_ message: String) {
        DispatchQueue.main.async { [weak self] in self?.location.text = message }
    }

    private static func boundedJPEG(_ bytes: Data) -> Data? {
        guard let source = CGImageSourceCreateWithData(bytes as CFData, nil),
              let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [String: Any],
              let width = props[kCGImagePropertyPixelWidth as String] as? Double,
              let height = props[kCGImagePropertyPixelHeight as String] as? Double,
              width > 0, height > 0 else { return nil }
        if width * height <= maxPixels { return bytes }
        let maxSide = Int((max(width, height) * sqrt(maxPixels / (width * height))).rounded(.down))
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxSide
        ]
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary),
              let buffer = CFDataCreateMutable(nil, 0),
              let destination = CGImageDestinationCreateWithData(buffer, "public.jpeg" as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: 0.95] as CFDictionary)
        return CGImageDestinationFinalize(destination) ? buffer as Data : nil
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
            if self.configuredSettings != nil {
                self.recordGroupIssue("拍照超时")
                for index in self.groups.indices where index > self.groupIndex {
                    self.groups[index].issues.append("相机会话超时，未采集")
                }
                self.groupIndex = self.groups.count
                self.startGroup()
            } else {
                self.completeCapture()
            }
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
            let configured = self.configuredSettings != nil
            let ev = configured ? self.shotBias : (reportedBias ?? requestedBias)
            if configured {
                guard !self.shotSaved else { return }
            } else if let ev = ev {
                guard self.seenBiases.insert(ev).inserted else { return }
            }
            guard let jpeg = configured ? Self.boundedJPEG(data) : data else {
                self.recordGroupIssue("照片尺寸处理失败")
                return
            }
            let path = FileManager.default.temporaryDirectory.appendingPathComponent("strip-" + UUID().uuidString + ".jpg")
            do {
                try jpeg.write(to: path, options: .atomic)
                var entry: [String: Any] = ["path": path.path]
                if let ev = ev { entry["ev"] = ev }
                if let duration = exif[kCGImagePropertyExifExposureTime as String] { entry["exposureSeconds"] = duration }
                if let iso = (exif[kCGImagePropertyExifISOSpeedRatings as String] as? [NSNumber])?.first { entry["iso"] = iso }
                if configured {
                    self.groups[self.groupIndex].photos.append(entry)
                    self.shotSaved = true
                } else {
                    self.photos.append(entry)
                }
            } catch {
                if !configured, let ev = ev { self.seenBiases.remove(ev) }
                IOSStripCamera.discardPhoto(path.path)
            }
        }
    }

    public func photoOutput(_ output: AVCapturePhotoOutput, didFinishCaptureFor settings: AVCaptureResolvedPhotoSettings, error: Error?) {
        queue.async {
            guard !self.finished, settings.uniqueID == self.captureID else { return }
            self.captureID = nil
            if self.configuredSettings != nil {
                if error != nil || !self.shotSaved { self.recordGroupIssue("本次拍照未收到有效照片") }
                if self.groupAttempts < self.groups[self.groupIndex].targetCount {
                    self.captureGroupPhoto()
                } else {
                    self.advanceGroup()
                }
            } else if self.photos.isEmpty && self.requestedBiases.count > 1 {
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
            (photos + groups.flatMap(\.photos)).compactMap { $0["path"] as? String }
                .forEach { IOSStripCamera.discardPhoto($0) }
        }
        DispatchQueue.main.async {
            self.countdownTimer?.invalidate()
            self.countdownTimer = nil
            self.shutter.isEnabled = false
            let window = self.view.window
            self.dismiss(animated: true) {
                if #available(iOS 16.0, *) {
                    window?.rootViewController?.setNeedsUpdateOfSupportedInterfaceOrientations()
                    window?.windowScene?.requestGeometryUpdate(.iOS(interfaceOrientations: .portrait))
                }
                IOSStripCamera.active = nil
                self.callback(IOSStripCamera.encode(response))
            }
        }
    }
}
