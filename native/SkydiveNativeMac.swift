import Foundation
import CoreGraphics
import AppKit
import ApplicationServices
import ImageIO
import CoreText
#if canImport(ScreenCaptureKit)
import ScreenCaptureKit
#endif

// ============================================================================
// SkydiveNativeMac.swift —— macOS 常驻原生桌面守护进程（NDJSON stdin/stdout）
//
// 零外部依赖，直接使用系统框架：
//   - ScreenCaptureKit (macOS 14+) / screencapture 回退：高速采屏 + 局部 1:1 裁剪 + 8x8 dHash
//   - CoreGraphics (CGEvent)：带 SKYD (0x534B5944) 指纹的原生键鼠注入与事件拦截抢占
//   - ApplicationServices (AXUIElement)：macOS 辅助功能实时控件树、输入框值/开关/展开状态与密码框保护
// ============================================================================

private let SKYD_TAG: Int64 = 0x534B5944 // "SKYD"

private final class SyncBox<T>: @unchecked Sendable {
    var value: T
    init(_ value: T) { self.value = value }
}

private let stdoutLock = NSLock()
private let stateLock = NSLock()

private var currentFrameGen: Int = 0
private var lastDHash: UInt64 = 0
private var hasLastDHash: Bool = false
private var lastDiffGray: [UInt8] = []
private var lastMonitorBounds: CGRect = CGRect(x: 0, y: 0, width: 1440, height: 900)
private var lastDisplayID: CGDirectDisplayID = CGMainDisplayID()
private var lastWindowMap: [Int: (pid: pid_t, title: String, process: String)] = [:]

private var armed: Bool = false
private var injecting: Bool = false
private var mouseThresholdPx: Double = 150.0
private var mouseGraceUntilMs: Int64 = 0
private var mouseAnchor: CGPoint? = nil
private var preemptTap: CFMachPort? = nil
private var preemptSource: CFRunLoopSource? = nil
private var tapRunLoop: CFRunLoop? = nil

private func nowMs() -> Int64 {
    return Int64(Date().timeIntervalSince1970 * 1000.0)
}

private func emit(_ obj: [String: Any]) {
    stdoutLock.lock()
    defer { stdoutLock.unlock() }
    guard JSONSerialization.isValidJSONObject(obj),
          let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
          var line = String(data: data, encoding: .utf8) else {
        return
    }
    line.append("\n")
    if let bytes = line.data(using: .utf8) {
        FileHandle.standardOutput.write(bytes)
    }
}

private func getInt(_ dict: [String: Any], _ key: String, _ def: Int) -> Int {
    if let n = dict[key] as? NSNumber { return n.intValue }
    if let s = dict[key] as? String, let v = Int(s) { return v }
    return def
}

private func getDouble(_ dict: [String: Any], _ key: String, _ def: Double) -> Double {
    if let n = dict[key] as? NSNumber { return n.doubleValue }
    if let s = dict[key] as? String, let v = Double(s) { return v }
    return def
}

private func getInt64(_ dict: [String: Any], _ key: String, _ def: Int64) -> Int64 {
    if let n = dict[key] as? NSNumber { return n.int64Value }
    if let s = dict[key] as? String, let v = Int64(s) { return v }
    return def
}

private func getBool(_ dict: [String: Any], _ key: String, _ def: Bool) -> Bool {
    if let b = dict[key] as? Bool { return b }
    if let n = dict[key] as? NSNumber { return n.boolValue }
    if let s = dict[key] as? String {
        let low = s.lowercased()
        if low == "true" || low == "1" { return true }
        if low == "false" || low == "0" { return false }
    }
    return def
}

private func getString(_ dict: [String: Any], _ key: String, _ def: String = "") -> String {
    if let s = dict[key] as? String { return s }
    if let n = dict[key] as? NSNumber { return n.stringValue }
    return def
}

private func truncateStr(_ s: String, _ maxLen: Int) -> String {
    if s.count <= maxLen { return s }
    return String(s.prefix(maxLen))
}

// ============================================================================
// 权限与多显示器几何
// ============================================================================

private func checkPermissions() -> [String: Any] {
    let ax = AXIsProcessTrusted()
    let sc = CGPreflightScreenCaptureAccess()
    return [
        "accessibility": ax,
        "screenRecording": sc,
    ]
}

private func listActiveDisplays() -> [CGDirectDisplayID] {
    var count: UInt32 = 0
    CGGetActiveDisplayList(0, nil, &count)
    if count == 0 { return [CGMainDisplayID()] }
    var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
    CGGetActiveDisplayList(count, &ids, &count)
    return Array(ids.prefix(Int(count)))
}

private func computeVirtualScreenBounds() -> (count: Int, rect: CGRect) {
    let ids = listActiveDisplays()
    var union = CGRect.null
    for id in ids {
        let b = CGDisplayBounds(id)
        if !b.isEmpty { union = union.isNull ? b : union.union(b) }
    }
    if union.isNull || union.isEmpty {
        union = CGRect(x: 0, y: 0, width: 1440, height: 900)
    }
    return (max(1, ids.count), union)
}

private func currentCursorPoint() -> CGPoint {
    if let ev = CGEvent(source: nil) {
        return ev.location
    }
    return CGPoint(x: 0, y: 0)
}

private func resolveActiveDisplay() -> (displayID: CGDirectDisplayID, bounds: CGRect) {
    let cursor = currentCursorPoint()
    let ids = listActiveDisplays()
    for id in ids {
        let b = CGDisplayBounds(id)
        if b.contains(cursor) {
            return (id, b)
        }
    }
    let mainID = CGMainDisplayID()
    let b = CGDisplayBounds(mainID)
    if !b.isEmpty { return (mainID, b) }
    return (mainID, CGRect(x: 0, y: 0, width: 1440, height: 900))
}

// ============================================================================
// 屏幕采集（ScreenCaptureKit macOS 14+ 优先，自动回退 /usr/sbin/screencapture）
// ============================================================================

private func captureDisplayImage(_ displayID: CGDirectDisplayID, bounds: CGRect) -> CGImage? {
    #if canImport(ScreenCaptureKit)
    if #available(macOS 14.0, *) {
        let sem = DispatchSemaphore(value: 0)
        let box = SyncBox<CGImage?>(nil)
        Task.detached(priority: .userInitiated) {
            defer { sem.signal() }
            do {
                let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
                let targetDisplay = content.displays.first(where: { $0.displayID == displayID }) ?? content.displays.first
                guard let disp = targetDisplay else { return }
                let filter = SCContentFilter(display: disp, excludingWindows: [])
                let cfg = SCStreamConfiguration()
                let scale = max(1, Int(CGDisplayPixelsWide(displayID)) / max(1, Int(bounds.width)))
                cfg.width = Int(bounds.width) * max(1, min(2, scale))
                cfg.height = Int(bounds.height) * max(1, min(2, scale))
                cfg.showsCursor = false
                cfg.capturesAudio = false
                let img = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg)
                box.value = img
            } catch {
                box.value = nil
            }
        }
        if sem.wait(timeout: .now() + 2.5) == .success, let img = box.value {
            return img
        }
    }
    #endif

    // 通用回退：系统内置 screencapture CLI（支持 macOS 12/13 及 ScreenCaptureKit 不可用环境）
    let tmpPath = NSTemporaryDirectory() + "skydive-cap-\(ProcessInfo.processInfo.processIdentifier)-\(nowMs()).png"
    defer { try? FileManager.default.removeItem(atPath: tmpPath) }
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
    let rx = Int(bounds.origin.x.rounded())
    let ry = Int(bounds.origin.y.rounded())
    let rw = max(1, Int(bounds.size.width.rounded()))
    let rh = max(1, Int(bounds.size.height.rounded()))
    proc.arguments = ["-x", "-t", "png", "-R", "\(rx),\(ry),\(rw),\(rh)", tmpPath]
    proc.standardOutput = Pipe()
    proc.standardError = Pipe()
    do {
        try proc.run()
        proc.waitUntilExit()
        if proc.terminationStatus == 0,
           let provider = CGDataProvider(filename: tmpPath),
           let img = CGImage(pngDataProviderSource: provider, decode: nil, shouldInterpolate: true, intent: .defaultIntent) {
            return img
        }
    } catch {
        return nil
    }
    return nil
}

// ============================================================================
// 图像处理：缩放、dHash、像素差分、SoM/十字准星绘制、JPEG 编码
// ============================================================================

private func computeGrayBuffer(_ img: CGImage, width: Int, height: Int) -> [UInt8] {
    var pixels = [UInt8](repeating: 0, count: width * height)
    let colorSpace = CGColorSpaceCreateDeviceGray()
    guard let ctx = CGContext(
        data: &pixels,
        width: width,
        height: height,
        bitsPerComponent: 8,
        bytesPerRow: width,
        space: colorSpace,
        bitmapInfo: CGImageAlphaInfo.none.rawValue
    ) else {
        return pixels
    }
    ctx.interpolationQuality = .low
    ctx.draw(img, in: CGRect(x: 0, y: 0, width: width, height: height))
    return pixels
}

private func computeDHash(_ img: CGImage) -> UInt64 {
    let gray = computeGrayBuffer(img, width: 9, height: 8)
    var hash: UInt64 = 0
    var bit: UInt64 = 1
    for y in 0..<8 {
        for x in 0..<8 {
            if gray[y * 9 + x] > gray[y * 9 + x + 1] {
                hash |= bit
            }
            bit <<= 1
        }
    }
    return hash
}

private func hammingDistance(_ a: UInt64, _ b: UInt64) -> Int {
    return (a ^ b).nonzeroBitCount
}

private func computeDiffStats(_ img: CGImage) -> (changedPixels: Int, diffBox: [String: Int]?) {
    let w = 64
    let h = 64
    let cur = computeGrayBuffer(img, width: w, height: h)
    stateLock.lock()
    let prev = lastDiffGray
    lastDiffGray = cur
    stateLock.unlock()

    if prev.count != cur.count {
        return (w * h, ["x1": 0, "y1": 0, "x2": 1000, "y2": 1000])
    }
    var changed = 0
    var minX = w
    var minY = h
    var maxX = -1
    var maxY = -1
    for y in 0..<h {
        for x in 0..<w {
            let d = abs(Int(cur[y * w + x]) - Int(prev[y * w + x]))
            if d >= 10 {
                changed += 1
                if x < minX { minX = x }
                if y < minY { minY = y }
                if x > maxX { maxX = x }
                if y > maxY { maxY = y }
            }
        }
    }
    if changed == 0 || maxX < minX || maxY < minY {
        return (0, nil)
    }
    return (changed, [
        "x1": Int(Double(minX) * 1000.0 / Double(w)),
        "y1": Int(Double(minY) * 1000.0 / Double(h)),
        "x2": Int(Double(maxX + 1) * 1000.0 / Double(w)),
        "y2": Int(Double(maxY + 1) * 1000.0 / Double(h)),
    ])
}

private func renderScaledAnnotatedImage(
    _ src: CGImage,
    outW: Int,
    outH: Int,
    cursorNormX: Int,
    cursorNormY: Int,
    includeZoom: Bool,
    includeSom: Bool,
    elements: [[String: Any]]
) -> CGImage? {
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let bitmapInfo = CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue
    guard let ctx = CGContext(
        data: nil,
        width: outW,
        height: outH,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: colorSpace,
        bitmapInfo: bitmapInfo
    ) else {
        return nil
    }
    ctx.interpolationQuality = .high
    ctx.draw(src, in: CGRect(x: 0, y: 0, width: outW, height: outH))

    // Set-of-Mark 编号徽章（与 Windows 版配色一致：弹窗橙色、普通黄色）
    if includeSom && !elements.isEmpty {
        let font = CTFontCreateWithName("Helvetica-Bold" as CFString, 11.0, nil)
        for (idx, el) in elements.enumerated() {
            let ex = getInt(el, "x", -1)
            let ey = getInt(el, "y", -1)
            if ex < 0 || ey < 0 || ex > 1000 || ey > 1000 { continue }
            let isModal = getBool(el, "modal", false)
            let px = CGFloat(ex) * CGFloat(outW) / 1000.0
            let topY = CGFloat(ey) * CGFloat(outH) / 1000.0
            let label = "\(idx + 1)"
            let bw: CGFloat = label.count >= 2 ? 20.0 : 14.0
            let bh: CGFloat = 14.0
            let bx = max(1.0, min(CGFloat(outW) - bw - 1.0, px - bw / 2.0))
            let byTop = max(1.0, min(CGFloat(outH) - bh - 1.0, topY - bh - 2.0))
            let rect = CGRect(x: bx, y: CGFloat(outH) - byTop - bh, width: bw, height: bh)

            if isModal {
                ctx.setFillColor(red: 0.96, green: 0.45, blue: 0.08, alpha: 0.92)
            } else {
                ctx.setFillColor(red: 0.98, green: 0.80, blue: 0.08, alpha: 0.90)
            }
            ctx.fill(rect)
            ctx.setStrokeColor(red: 0.08, green: 0.08, blue: 0.08, alpha: 0.9)
            ctx.setLineWidth(1.0)
            ctx.stroke(rect)

            let attr: [NSAttributedString.Key: Any] = [
                .font: font,
                .foregroundColor: CGColor(red: 0.05, green: 0.05, blue: 0.05, alpha: 1.0),
            ]
            let astr = NSAttributedString(string: label, attributes: attr)
            let line = CTLineCreateWithAttributedString(astr)
            let textBounds = CTLineGetBoundsWithOptions(line, [])
            ctx.textPosition = CGPoint(
                x: rect.minX + (bw - textBounds.width) / 2.0,
                y: rect.minY + (bh - textBounds.height) / 2.0 + 1.0
            )
            CTLineDraw(line, ctx)
        }
    }

    // 红色光标十字准星
    let cx = CGFloat(cursorNormX) * CGFloat(outW) / 1000.0
    let cy = CGFloat(outH) - (CGFloat(cursorNormY) * CGFloat(outH) / 1000.0)
    ctx.setStrokeColor(red: 1.0, green: 0.15, blue: 0.15, alpha: 0.95)
    ctx.setLineWidth(2.0)
    ctx.move(to: CGPoint(x: cx - 10, y: cy))
    ctx.addLine(to: CGPoint(x: cx + 10, y: cy))
    ctx.move(to: CGPoint(x: cx, y: cy - 10))
    ctx.addLine(to: CGPoint(x: cx, y: cy + 10))
    ctx.strokePath()

    // 可选 1:1 光标放大镜角落插图
    if includeZoom {
        let patchSize = min(220, min(src.width, src.height))
        let srcCx = Int(Double(cursorNormX) * Double(src.width) / 1000.0)
        let srcCy = Int(Double(cursorNormY) * Double(src.height) / 1000.0)
        let sx = max(0, min(src.width - patchSize, srcCx - patchSize / 2))
        let sy = max(0, min(src.height - patchSize, srcCy - patchSize / 2))
        if let patch = src.cropping(to: CGRect(x: sx, y: sy, width: patchSize, height: patchSize)) {
            let insetSize = min(180, outW / 5)
            let placeRight = cursorNormX < 500
            let ix = placeRight ? CGFloat(outW - insetSize - 10) : 10.0
            let iy = CGFloat(outH - insetSize - 10)
            let insetRect = CGRect(x: ix, y: iy, width: CGFloat(insetSize), height: CGFloat(insetSize))
            ctx.draw(patch, in: insetRect)
            ctx.setStrokeColor(red: 1.0, green: 0.85, blue: 0.0, alpha: 1.0)
            ctx.setLineWidth(2.5)
            ctx.stroke(insetRect)
        }
    }

    return ctx.makeImage()
}

private func encodeJpeg(_ img: CGImage, quality: Int) -> Data? {
    let data = NSMutableData()
    guard let dest = CGImageDestinationCreateWithData(data as CFMutableData, "public.jpeg" as CFString, 1, nil) else {
        return nil
    }
    let q = max(0.3, min(0.95, Double(quality) / 100.0))
    let opts: [CFString: Any] = [kCGImageDestinationLossyCompressionQuality: q]
    CGImageDestinationAddImage(dest, img, opts as CFDictionary)
    guard CGImageDestinationFinalize(dest) else { return nil }
    return data as Data
}

// ============================================================================
// macOS Accessibility (AXUIElement) 实时控件树与前台上下文采集
// ============================================================================

private func axCopyAttr(_ el: AXUIElement, _ attr: String) -> AnyObject? {
    var val: AnyObject?
    let err = AXUIElementCopyAttributeValue(el, attr as CFString, &val)
    return err == .success ? val : nil
}

private func axString(_ el: AXUIElement, _ attr: String) -> String {
    guard let val = axCopyAttr(el, attr) else { return "" }
    if let s = val as? String { return s }
    if let n = val as? NSNumber { return n.stringValue }
    return ""
}

private func axRect(_ el: AXUIElement) -> CGRect? {
    guard let posVal = axCopyAttr(el, kAXPositionAttribute),
          let sizeVal = axCopyAttr(el, kAXSizeAttribute),
          CFGetTypeID(posVal) == AXValueGetTypeID(),
          CFGetTypeID(sizeVal) == AXValueGetTypeID() else {
        return nil
    }
    var pt = CGPoint.zero
    var sz = CGSize.zero
    let okP = AXValueGetValue(posVal as! AXValue, .cgPoint, &pt)
    let okS = AXValueGetValue(sizeVal as! AXValue, .cgSize, &sz)
    if !okP || !okS || sz.width < 2 || sz.height < 2 { return nil }
    return CGRect(origin: pt, size: sz)
}

private func mapAxRole(_ axRole: String, _ subrole: String) -> String? {
    if subrole == "AXSecureTextField" { return "Edit" }
    switch axRole {
    case "AXButton": return "Button"
    case "AXTextField", "AXTextArea", "AXSearchField", "AXIncrementor": return "Edit"
    case "AXComboBox", "AXPopUpButton", "AXMenuButton": return "ComboBox"
    case "AXCheckBox": return "CheckBox"
    case "AXRadioButton": return "RadioButton"
    case "AXTab": return "TabItem"
    case "AXMenuItem": return "MenuItem"
    case "AXLink": return "Hyperlink"
    case "AXList", "AXOutlineRow", "AXRow": return "ListItem"
    default: return nil
    }
}

private func collectAccessibilityContext(
    bounds: CGRect,
    maxNodes: Int,
    budgetMs: Int
) -> (foreground: [String: Any], elements: [[String: Any]], dialogTexts: [String], openApps: [String]) {
    let frontApp = NSWorkspace.shared.frontmostApplication
    let fgProcess = frontApp?.localizedName ?? frontApp?.bundleIdentifier ?? ""
    var fgTitle = ""
    var focusName = ""
    var focusRole = ""
    var focusText = ""
    var focusIsPassword = false
    var elements: [[String: Any]] = []
    var dialogTexts: [String] = []

    let openApps: [String] = NSWorkspace.shared.runningApplications
        .filter { $0.activationPolicy == .regular && !$0.isTerminated }
        .compactMap { $0.localizedName }
        .prefix(24)
        .map { $0 }

    guard AXIsProcessTrusted(), let pid = frontApp?.processIdentifier else {
        return (
            [
                "title": fgTitle,
                "process": fgProcess,
                "focusName": focusName,
                "focusRole": focusRole,
                "focusText": focusText,
                "focusIsPassword": focusIsPassword,
                "isElevated": false,
            ],
            elements,
            dialogTexts,
            openApps
        )
    }

    let deadline = nowMs() + Int64(max(15, budgetMs))
    let appEl = AXUIElementCreateApplication(pid)

    var rootWindows: [AXUIElement] = []
    if let focusedWin = axCopyAttr(appEl, kAXFocusedWindowAttribute) {
        let winEl = focusedWin as! AXUIElement
        fgTitle = truncateStr(axString(winEl, kAXTitleAttribute), 100)
        rootWindows.append(winEl)
    } else if let wins = axCopyAttr(appEl, kAXWindowsAttribute) as? [AXUIElement], let first = wins.first {
        fgTitle = truncateStr(axString(first, kAXTitleAttribute), 100)
        rootWindows.append(first)
    }

    if let focusObj = axCopyAttr(appEl, kAXFocusedUIElementAttribute) {
        let fEl = focusObj as! AXUIElement
        let r = axString(fEl, kAXRoleAttribute)
        let sr = axString(fEl, kAXSubroleAttribute)
        focusRole = mapAxRole(r, sr) ?? r.replacingOccurrences(of: "AX", with: "")
        focusName = truncateStr(axString(fEl, kAXTitleAttribute).isEmpty ? axString(fEl, kAXDescriptionAttribute) : axString(fEl, kAXTitleAttribute), 60)
        focusIsPassword = (sr == "AXSecureTextField")
        if !focusIsPassword {
            focusText = truncateStr(axString(fEl, kAXValueAttribute), 120)
        }
    }

    // BFS 增量遍历前台窗口（受 budgetMs 与 maxNodes 双重预算约束）
    var queue: [(el: AXUIElement, isModal: Bool, depth: Int)] = rootWindows.map { ($0, false, 0) }
    var head = 0
    var visited = 0
    let maxVisit = 450

    while head < queue.count && elements.count < maxNodes && visited < maxVisit && nowMs() < deadline {
        let cur = queue[head]
        head += 1
        visited += 1

        let axRole = axString(cur.el, kAXRoleAttribute)
        let subrole = axString(cur.el, kAXSubroleAttribute)
        let isModal = cur.isModal || axRole == "AXSheet" || subrole == "AXDialog" || subrole == "AXSystemDialog"

        if isModal && axRole == "AXStaticText" && dialogTexts.count < 8 {
            let txt = truncateStr(axString(cur.el, kAXValueAttribute).trimmingCharacters(in: .whitespacesAndNewlines), 90)
            if !txt.isEmpty { dialogTexts.append(txt) }
        }

        if let mappedRole = mapAxRole(axRole, subrole), let rect = axRect(cur.el) {
            let cx = rect.midX
            let cy = rect.midY
            if bounds.contains(CGPoint(x: cx, y: cy)) {
                let normX = max(0, min(1000, Int(((cx - bounds.origin.x) * 1000.0 / max(1.0, bounds.width)).rounded())))
                let normY = max(0, min(1000, Int(((cy - bounds.origin.y) * 1000.0 / max(1.0, bounds.height)).rounded())))
                let normW = max(1, min(1000, Int((rect.width * 1000.0 / max(1.0, bounds.width)).rounded())))
                let normH = max(1, min(1000, Int((rect.height * 1000.0 / max(1.0, bounds.height)).rounded())))

                var name = axString(cur.el, kAXTitleAttribute)
                if name.isEmpty { name = axString(cur.el, kAXDescriptionAttribute) }
                if name.isEmpty { name = axString(cur.el, "AXPlaceholderValue") }
                name = truncateStr(name.trimmingCharacters(in: .whitespacesAndNewlines), 60)

                let isPw = (subrole == "AXSecureTextField")
                var item: [String: Any] = [
                    "r": mappedRole,
                    "n": name,
                    "x": normX,
                    "y": normY,
                    "w": normW,
                    "h": normH,
                    "pw": isPw,
                ]
                if isModal { item["modal"] = true }
                if !isPw {
                    if mappedRole == "Edit" || mappedRole == "ComboBox" {
                        let v = truncateStr(axString(cur.el, kAXValueAttribute).trimmingCharacters(in: .whitespacesAndNewlines), 60)
                        if !v.isEmpty { item["val"] = v }
                    } else if mappedRole == "CheckBox" || mappedRole == "RadioButton" {
                        if let num = axCopyAttr(cur.el, kAXValueAttribute) as? NSNumber {
                            item["on"] = (num.intValue != 0)
                        }
                    }
                    if let sel = axCopyAttr(cur.el, kAXSelectedAttribute) as? NSNumber, sel.boolValue {
                        item["sel"] = true
                    }
                    if let exp = axCopyAttr(cur.el, kAXExpandedAttribute) as? NSNumber, exp.boolValue {
                        item["exp"] = true
                    }
                }
                if !name.isEmpty || mappedRole == "Edit" || mappedRole == "ComboBox" || mappedRole == "CheckBox" {
                    elements.append(item)
                }
            }
        }

        if cur.depth < 9, let children = axCopyAttr(cur.el, kAXChildrenAttribute) as? [AXUIElement] {
            for ch in children.prefix(40) {
                queue.append((ch, isModal, cur.depth + 1))
            }
        }
    }

    return (
        [
            "title": fgTitle,
            "process": fgProcess,
            "focusName": focusName,
            "focusRole": focusRole,
            "focusText": focusText,
            "focusIsPassword": focusIsPassword,
            "isElevated": false,
        ],
        elements,
        dialogTexts,
        openApps
    )
}

// ============================================================================
// CGEvent 底层抢占钩子（Esc / Ctrl+Shift+Space / 物理动鼠标立即急停）
// ============================================================================

private func preemptCallback(
    proxy: CGEventTapProxy,
    type: CGEventType,
    event: CGEvent,
    refcon: UnsafeMutableRawPointer?
) -> Unmanaged<CGEvent>? {
    if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
        if let tap = preemptTap {
            CGEvent.tapEnable(tap: tap, enable: true)
        }
        return Unmanaged.passUnretained(event)
    }

    // 放行自身带 SKYD 指纹的合成事件
    if event.getIntegerValueField(.eventSourceUserData) == SKYD_TAG {
        return Unmanaged.passUnretained(event)
    }

    stateLock.lock()
    let isArmed = armed
    let isInjecting = injecting
    let thresh = mouseThresholdPx
    let graceUntil = mouseGraceUntilMs
    let anchor = mouseAnchor
    stateLock.unlock()

    if !isArmed { return Unmanaged.passUnretained(event) }

    if type == .keyDown {
        let code = event.getIntegerValueField(.keyboardEventKeycode)
        let flags = event.flags
        // Esc (53) 或 Ctrl+Shift+Space (49)
        if code == 53 {
            stateLock.lock(); armed = false; stateLock.unlock()
            emit(["event": "preempt", "reason": "esc", "ts": nowMs()])
        } else if code == 49 && flags.contains(.maskControl) && flags.contains(.maskShift) {
            stateLock.lock(); armed = false; stateLock.unlock()
            emit(["event": "preempt", "reason": "hotkey", "ts": nowMs()])
        }
    } else if !isInjecting && nowMs() >= graceUntil {
        if type == .leftMouseDown || type == .rightMouseDown {
            stateLock.lock(); armed = false; stateLock.unlock()
            emit(["event": "preempt", "reason": "mouse_click", "ts": nowMs()])
        } else if type == .mouseMoved {
            let loc = event.location
            if let a = anchor {
                let dx = loc.x - a.x
                let dy = loc.y - a.y
                if hypot(dx, dy) >= thresh {
                    stateLock.lock(); armed = false; mouseAnchor = nil; stateLock.unlock()
                    emit(["event": "preempt", "reason": "mouse_move", "ts": nowMs()])
                }
            } else {
                stateLock.lock(); mouseAnchor = loc; stateLock.unlock()
            }
        }
    }

    return Unmanaged.passUnretained(event)
}

private func ensurePreemptTapStarted() -> Bool {
    if preemptTap != nil { return true }
    guard AXIsProcessTrusted() else { return false }

    let mask: CGEventMask =
        (1 << CGEventType.keyDown.rawValue) |
        (1 << CGEventType.mouseMoved.rawValue) |
        (1 << CGEventType.leftMouseDown.rawValue) |
        (1 << CGEventType.rightMouseDown.rawValue)

    guard let tap = CGEvent.tapCreate(
        tap: .cgSessionEventTap,
        place: .headInsertEventTap,
        options: .listenOnly,
        eventsOfInterest: mask,
        callback: preemptCallback,
        userInfo: nil
    ) else {
        return false
    }

    let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
    preemptTap = tap
    preemptSource = source

    let readySem = DispatchSemaphore(value: 0)
    Thread.detachNewThread {
        let rl = CFRunLoopGetCurrent()
        tapRunLoop = rl
        if let src = source {
            CFRunLoopAddSource(rl, src, .commonModes)
        }
        CGEvent.tapEnable(tap: tap, enable: true)
        readySem.signal()
        CFRunLoopRun()
    }
    _ = readySem.wait(timeout: .now() + 1.0)
    return true
}

// ============================================================================
// 原生键鼠动作注入（带 SKYD 指纹）
// ============================================================================

private func normToPoint(_ x: Int, _ y: Int) -> CGPoint {
    stateLock.lock()
    let b = lastMonitorBounds
    stateLock.unlock()
    let cx = max(0, min(1000, x))
    let cy = max(0, min(1000, y))
    return CGPoint(
        x: b.origin.x + (Double(cx) / 1000.0) * b.width,
        y: b.origin.y + (Double(cy) / 1000.0) * b.height
    )
}

private func postTagged(_ ev: CGEvent?) {
    guard let ev = ev else { return }
    ev.setIntegerValueField(.eventSourceUserData, value: SKYD_TAG)
    ev.post(tap: .cghidEventTap)
}

private func moveMouse(_ pt: CGPoint) {
    postTagged(CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left))
}

private func clickAt(_ pt: CGPoint, button: CGMouseButton = .left, clicks: Int64 = 1) {
    let downType: CGEventType = (button == .right) ? .rightMouseDown : .leftMouseDown
    let upType: CGEventType = (button == .right) ? .rightMouseUp : .leftMouseUp
    moveMouse(pt)
    usleep(12_000)
    for c in 1...max(1, clicks) {
        if let down = CGEvent(mouseEventSource: nil, mouseType: downType, mouseCursorPosition: pt, mouseButton: button) {
            down.setIntegerValueField(.mouseEventClickState, value: c)
            postTagged(down)
        }
        usleep(12_000)
        if let up = CGEvent(mouseEventSource: nil, mouseType: upType, mouseCursorPosition: pt, mouseButton: button) {
            up.setIntegerValueField(.mouseEventClickState, value: c)
            postTagged(up)
        }
        if c < clicks { usleep(25_000) }
    }
}

private func dragBetween(_ from: CGPoint, _ to: CGPoint, steps: Int = 14) {
    moveMouse(from)
    usleep(15_000)
    postTagged(CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: from, mouseButton: .left))
    let n = max(4, steps)
    for i in 1...n {
        let t = Double(i) / Double(n)
        let p = CGPoint(x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t)
        postTagged(CGEvent(mouseEventSource: nil, mouseType: .leftMouseDragged, mouseCursorPosition: p, mouseButton: .left))
        usleep(10_000)
    }
    postTagged(CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: to, mouseButton: .left))
}

private func keyCodeForName(_ raw: String) -> CGKeyCode? {
    let k = raw.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
    let map: [String: CGKeyCode] = [
        "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
        "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17,
        "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26,
        "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35,
        "enter": 36, "return": 36, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42,
        ",": 43, "/": 44, "n": 45, "m": 46, ".": 47, "tab": 48, "space": 49, "`": 50,
        "backspace": 51, "bs": 51, "esc": 53, "escape": 53,
        "cmd": 55, "command": 55, "meta": 55, "win": 55, "super": 55,
        "shift": 56, "alt": 58, "opt": 58, "option": 58, "ctrl": 59, "control": 59,
        "f5": 96, "f6": 97, "f7": 98, "f3": 99, "f8": 100, "f9": 101, "f11": 103,
        "f10": 109, "f12": 111, "home": 115, "pageup": 116, "pgup": 116,
        "delete": 117, "del": 117, "f4": 118, "end": 119, "f2": 120,
        "pagedown": 121, "pgdn": 121, "f1": 122,
        "left": 123, "right": 124, "down": 125, "up": 126,
    ]
    return map[k]
}

private func sendKeyCombo(_ combo: String) {
    let parts = combo
        .split(separator: "+")
        .map { String($0).trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
        .filter { !$0.isEmpty }
    guard !parts.isEmpty else { return }

    var flags: CGEventFlags = []
    var mainKey: String = parts.last!
    if parts.count > 1 {
        for mod in parts.dropLast() {
            switch mod {
            case "cmd", "command", "meta", "win", "super": flags.insert(.maskCommand)
            case "ctrl", "control": flags.insert(.maskControl)
            case "alt", "opt", "option": flags.insert(.maskAlternate)
            case "shift": flags.insert(.maskShift)
            default: break
            }
        }
    } else if mainKey == "win" || mainKey == "super" || mainKey == "meta" {
        // 单独按 win/super 时映射到 Spotlight (Cmd+Space)，避免孤立修饰键无响应
        flags.insert(.maskCommand)
        mainKey = "space"
    }

    guard let code = keyCodeForName(mainKey) else { return }
    if let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true) {
        down.flags = flags
        postTagged(down)
    }
    usleep(12_000)
    if let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) {
        up.flags = flags
        postTagged(up)
    }
}

private func sendUnicodeText(_ text: String, pressEnter: Bool) {
    let lines = text.components(separatedBy: "\n")
    for (idx, segment) in lines.enumerated() {
        let utf16 = Array(segment.utf16)
        var offset = 0
        while offset < utf16.count {
            let end = min(utf16.count, offset + 16)
            var slice = Array(utf16[offset..<end])
            if let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true) {
                down.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: &slice)
                postTagged(down)
            }
            if let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false) {
                up.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: &slice)
                postTagged(up)
            }
            usleep(6_000)
            offset = end
        }
        if idx < lines.count - 1 {
            sendKeyCombo("return")
            usleep(15_000)
        }
    }
    if pressEnter {
        usleep(15_000)
        sendKeyCombo("return")
    }
}

// ============================================================================
// RPC 命令处理器
// ============================================================================

private func handleFastHash() -> [String: Any] {
    let t0 = nowMs()
    if !CGPreflightScreenCaptureAccess() {
        return ["ok": false, "error": "screen_recording_denied", "ms": Double(nowMs() - t0)]
    }
    let (dispID, bounds) = resolveActiveDisplay()
    guard let img = captureDisplayImage(dispID, bounds: bounds) else {
        return ["ok": false, "error": "capture_failed", "ms": Double(nowMs() - t0)]
    }
    let dhash = computeDHash(img)
    stateLock.lock()
    let diff = hasLastDHash ? hammingDistance(lastDHash, dhash) : 64
    let gen = currentFrameGen
    stateLock.unlock()
    return [
        "ok": true,
        "hash": String(format: "%016llx", dhash),
        "hammingDiff": diff,
        "frameGen": gen,
        "ms": Double(nowMs() - t0),
    ]
}

private func handleCrop(_ req: [String: Any]) -> [String: Any] {
    let t0 = nowMs()
    if !CGPreflightScreenCaptureAccess() {
        return [
            "ok": false,
            "error": "screen_recording_denied",
            "message": "请先在 macOS「系统设置 → 隐私与安全性 → 屏幕录制」中勾选 DeepSeek Harness（或终端）后重试。",
        ]
    }
    let x = max(0, min(1000, getInt(req, "x", 500)))
    let y = max(0, min(1000, getInt(req, "y", 500)))
    let size = max(128, min(1024, getInt(req, "size", 512)))
    let quality = max(40, min(95, getInt(req, "quality", 84)))
    let resizeTo = max(0, min(1024, getInt(req, "resizeTo", 0)))

    let (dispID, bounds) = resolveActiveDisplay()
    guard let full = captureDisplayImage(dispID, bounds: bounds) else {
        return ["ok": false, "error": "capture_failed"]
    }

    let cw = min(size, full.width)
    let ch = min(size, full.height)
    let cx = Int((Double(x) / 1000.0) * Double(full.width))
    let cy = Int((Double(y) / 1000.0) * Double(full.height))
    let relLeft = max(0, min(full.width - cw, cx - cw / 2))
    let relTop = max(0, min(full.height - ch, cy - ch / 2))

    guard var cropped = full.cropping(to: CGRect(x: relLeft, y: relTop, width: cw, height: ch)) else {
        return ["ok": false, "error": "crop_failed"]
    }

    var outW = cw
    var outH = ch
    if resizeTo > 0 && resizeTo != cw {
        outW = resizeTo
        outH = max(1, Int((Double(ch) * Double(resizeTo) / Double(cw)).rounded()))
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        let bitmapInfo = CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue
        if let ctx = CGContext(data: nil, width: outW, height: outH, bitsPerComponent: 8, bytesPerRow: 0, space: colorSpace, bitmapInfo: bitmapInfo) {
            ctx.interpolationQuality = .high
            ctx.draw(cropped, in: CGRect(x: 0, y: 0, width: outW, height: outH))
            if let scaled = ctx.makeImage() { cropped = scaled }
        }
    }

    guard let jpeg = encodeJpeg(cropped, quality: quality) else {
        return ["ok": false, "error": "jpeg_encode_failed"]
    }
    return [
        "ok": true,
        "left": relLeft,
        "top": relTop,
        "width": cw,
        "height": ch,
        "outWidth": outW,
        "outHeight": outH,
        "monitorW": full.width,
        "monitorH": full.height,
        "bytes": jpeg.count,
        "jpegBase64": jpeg.base64EncodedString(),
        "ms": Double(nowMs() - t0),
    ]
}

private func collectOpenWindows(frontPid: pid_t?) -> [[String: Any]] {
    var out: [[String: Any]] = []
    var winMap: [Int: (pid: pid_t, title: String, process: String)] = [:]
    guard let infoList = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
        return out
    }
    var seenKeys = Set<String>()
    for w in infoList {
        let layer = (w[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
        if layer != 0 { continue }
        let owner = (w[kCGWindowOwnerName as String] as? String) ?? ""
        let title = (w[kCGWindowName as String] as? String) ?? ""
        let pid = pid_t((w[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value ?? 0)
        if owner.isEmpty || pid <= 0 { continue }
        if let bDict = w[kCGWindowBounds as String] as? [String: Any],
           let ww = (bDict["Width"] as? NSNumber)?.doubleValue,
           let wh = (bDict["Height"] as? NSNumber)?.doubleValue,
           (ww < 120 || wh < 80) {
            continue
        }
        let dispTitle = title.isEmpty ? owner : truncateStr(title, 68)
        let dedupKey = "\(pid)::\(dispTitle)"
        if seenKeys.contains(dedupKey) { continue }
        seenKeys.insert(dedupKey)
        let wid = out.count + 1
        let winNum = (w[kCGWindowNumber as String] as? NSNumber)?.intValue ?? wid
        winMap[wid] = (pid: pid, title: dispTitle, process: owner)
        out.append([
            "id": wid,
            "handle": String(winNum),
            "pid": Int(pid),
            "process": owner,
            "title": dispTitle,
            "active": (frontPid != nil && pid == frontPid && out.isEmpty),
            "minimized": false,
        ])
        if out.count >= 16 { break }
    }
    stateLock.lock()
    lastWindowMap = winMap
    stateLock.unlock()
    return out
}

private func activateExistingMacWindow(winId: Int, pidArg: Int32) -> (ok: Bool, title: String) {
    stateLock.lock()
    let entry = lastWindowMap[winId]
    stateLock.unlock()
    let targetPid = entry?.pid ?? pid_t(pidArg)
    let targetTitle = entry?.title ?? ""
    guard targetPid > 0, let app = NSRunningApplication(processIdentifier: targetPid) else {
        return (false, "")
    }
    app.activate(options: [.activateIgnoringOtherApps])
    if AXIsProcessTrusted() {
        let appEl = AXUIElementCreateApplication(targetPid)
        if let wins = axCopyAttr(appEl, kAXWindowsAttribute) as? [AXUIElement] {
            for win in wins {
                let t = axString(win, kAXTitleAttribute)
                if !targetTitle.isEmpty && (t == targetTitle || t.contains(targetTitle) || targetTitle.contains(t)) {
                    AXUIElementPerformAction(win, kAXRaiseAction as CFString)
                    break
                }
            }
        }
    }
    usleep(120_000)
    return (true, targetTitle.isEmpty ? (app.localizedName ?? "") : targetTitle)
}

private func handleCapture(_ req: [String: Any]) -> [String: Any] {
    let tTotal = nowMs()
    if !CGPreflightScreenCaptureAccess() {
        return [
            "ok": false,
            "error": "screen_recording_denied",
            "message": "请先在 macOS「系统设置 → 隐私与安全性 → 屏幕录制」中勾选 DeepSeek Harness（或终端），重启后再试。",
        ]
    }

    let maxWidth = max(320, min(1920, getInt(req, "maxWidth", 1280)))
    let quality = max(30, min(95, getInt(req, "quality", 68)))
    let includeUia = getBool(req, "includeUia", true)
    let includeZoom = getBool(req, "includeZoom", false)
    let includeGrid = getBool(req, "includeGrid", false)
    let includeSom = getBool(req, "includeSom", true)
    let uiaMaxNodes = max(1, min(120, getInt(req, "uiaMaxNodes", 48)))
    let uiaBudgetMs = max(15, min(200, getInt(req, "uiaBudgetMs", 55)))

    let (dispID, bounds) = resolveActiveDisplay()
    let captureTs = nowMs()

    let tUia0 = nowMs()
    let axData = includeUia
        ? collectAccessibilityContext(bounds: bounds, maxNodes: uiaMaxNodes, budgetMs: uiaBudgetMs)
        : (
            foreground: [
                "title": "",
                "process": NSWorkspace.shared.frontmostApplication?.localizedName ?? "",
                "focusName": "",
                "focusRole": "",
                "focusText": "",
                "focusIsPassword": false,
                "isElevated": false,
            ],
            elements: [],
            dialogTexts: [],
            openApps: NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular }.compactMap { $0.localizedName }
        )
    let uiaMs = Double(nowMs() - tUia0)

    let tCap0 = nowMs()
    guard let rawImg = captureDisplayImage(dispID, bounds: bounds) else {
        return ["ok": false, "error": "capture_failed"]
    }

    let dhash = computeDHash(rawImg)
    let (changedPixels, diffBox) = computeDiffStats(rawImg)

    let cursorPt = currentCursorPoint()
    let cursorNormX = max(0, min(1000, Int(((cursorPt.x - bounds.origin.x) * 1000.0 / max(1.0, bounds.width)).rounded())))
    let cursorNormY = max(0, min(1000, Int(((cursorPt.y - bounds.origin.y) * 1000.0 / max(1.0, bounds.height)).rounded())))

    let outW = min(maxWidth, rawImg.width)
    let outH = max(1, Int((Double(rawImg.height) * Double(outW) / Double(max(1, rawImg.width))).rounded()))
    guard let annotated = renderScaledAnnotatedImage(
        rawImg,
        outW: outW,
        outH: outH,
        cursorNormX: cursorNormX,
        cursorNormY: cursorNormY,
        includeZoom: includeZoom,
        includeSom: includeSom,
        elements: axData.elements
    ), let jpeg = encodeJpeg(annotated, quality: quality) else {
        return ["ok": false, "error": "encode_failed"]
    }
    let capMs = Double(nowMs() - tCap0)

    stateLock.lock()
    currentFrameGen += 1
    let gen = currentFrameGen
    let hamming = hasLastDHash ? hammingDistance(lastDHash, dhash) : 64
    lastDHash = dhash
    hasLastDHash = true
    lastMonitorBounds = bounds
    lastDisplayID = dispID
    stateLock.unlock()

    let monitorsCount = listActiveDisplays().count
    var resp: [String: Any] = [
        "ok": true,
        "platform": "darwin",
        "frameGen": gen,
        "captureTs": captureTs,
        "monitors": max(1, monitorsCount),
        "virtualDesktop": ["index": 1, "count": 1],
        "hash": String(format: "%016llx", dhash),
        "hammingDiff": hamming,
        "changedPixels": changedPixels,
        "hasZoom": includeZoom,
        "hasGrid": includeGrid,
        "hasSom": includeSom && !axData.elements.isEmpty,
        "width": outW,
        "height": outH,
        "bytes": jpeg.count,
        "jpegBase64": jpeg.base64EncodedString(),
        "monitor": [
            "left": Int(bounds.origin.x),
            "top": Int(bounds.origin.y),
            "width": Int(bounds.size.width),
            "height": Int(bounds.size.height),
        ],
        "cursor": ["x": cursorNormX, "y": cursorNormY],
        "foreground": axData.foreground,
        "dialogTexts": axData.dialogTexts,
        "openApps": axData.openApps,
        "openWindows": collectOpenWindows(frontPid: NSWorkspace.shared.frontmostApplication?.processIdentifier),
        "trayApps": [] as [String],
        "elements": axData.elements,
        "timingMs": [
            "captureEncode": capMs,
            "uia": uiaMs,
            "total": Double(nowMs() - tTotal),
        ],
    ]
    if let box = diffBox { resp["diffBox"] = box }
    return resp
}

private func handleAction(_ req: [String: Any]) -> [String: Any] {
    let t0 = nowMs()
    let expectedGen = getInt(req, "expectedFrameGen", 0)
    stateLock.lock()
    let gen = currentFrameGen
    stateLock.unlock()
    if expectedGen > 0 && expectedGen != gen {
        return ["ok": false, "error": "stale_frame_gen", "currentFrameGen": gen]
    }

    let action = getString(req, "action")
    if action != "wait" && !AXIsProcessTrusted() {
        return [
            "ok": false,
            "error": "accessibility_denied",
            "message": "请先在 macOS「系统设置 → 隐私与安全性 → 辅助功能」中勾选 DeepSeek Harness（或终端），以允许键鼠操控。",
        ]
    }

    let captureTs = getInt64(req, "captureTs", 0)
    let maxStaleMs = getInt(req, "maxStaleMs", 0)
    if captureTs > 0 && maxStaleMs > 0 && ["click", "double_click", "right_click", "drag"].contains(action) {
        let age = nowMs() - captureTs
        if age > Int64(maxStaleMs) {
            let h = handleFastHash()
            let diff = getInt(h, "hammingDiff", 0)
            if getBool(h, "ok", false) && diff >= 14 {
                return ["ok": false, "error": "stale_frame_changed", "ageMs": age, "hammingDiff": diff]
            }
        }
    }

    stateLock.lock()
    injecting = true
    mouseAnchor = nil
    mouseGraceUntilMs = max(mouseGraceUntilMs, nowMs() + 350)
    stateLock.unlock()
    defer {
        stateLock.lock()
        injecting = false
        mouseAnchor = nil
        mouseGraceUntilMs = max(mouseGraceUntilMs, nowMs() + 260)
        stateLock.unlock()
    }

    switch action {
    case "move":
        moveMouse(normToPoint(getInt(req, "x", 500), getInt(req, "y", 500)))
    case "mouse_down":
        let pt = normToPoint(getInt(req, "x", 500), getInt(req, "y", 500))
        moveMouse(pt)
        postTagged(CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: pt, mouseButton: .left))
    case "mouse_up":
        let pt = normToPoint(getInt(req, "x", 500), getInt(req, "y", 500))
        moveMouse(pt)
        postTagged(CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: pt, mouseButton: .left))
    case "click":
        clickAt(normToPoint(getInt(req, "x", 500), getInt(req, "y", 500)), button: .left, clicks: 1)
    case "double_click":
        clickAt(normToPoint(getInt(req, "x", 500), getInt(req, "y", 500)), button: .left, clicks: 2)
    case "right_click":
        clickAt(normToPoint(getInt(req, "x", 500), getInt(req, "y", 500)), button: .right, clicks: 1)
    case "select_option":
        let pt = normToPoint(getInt(req, "x", 500), getInt(req, "y", 500))
        let opt = getString(req, "option")
        clickAt(pt, button: .left, clicks: 1)
        usleep(180_000)
        if !opt.isEmpty {
            sendUnicodeText(opt, pressEnter: true)
        }
    case "drag":
        let p1 = normToPoint(getInt(req, "x1", 500), getInt(req, "y1", 500))
        let p2 = normToPoint(getInt(req, "x2", 500), getInt(req, "y2", 500))
        dragBetween(p1, p2)
    case "scroll":
        if req["x"] != nil && req["y"] != nil {
            moveMouse(normToPoint(getInt(req, "x", 500), getInt(req, "y", 500)))
            usleep(10_000)
        }
        let dy = Int32(max(-40, min(40, getInt(req, "dy", -3))))
        if let ev = CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 1, wheel1: dy, wheel2: 0, wheel3: 0) {
            postTagged(ev)
        }
    case "type_delta":
        let txt = getString(req, "text")
        if !txt.isEmpty { sendUnicodeText(txt, pressEnter: false) }
    case "type":
        let txt = getString(req, "text")
        let pressEnter = getBool(req, "enter", false)
        sendUnicodeText(txt, pressEnter: pressEnter)
    case "key":
        let combo = getString(req, "combo")
        if !combo.isEmpty { sendKeyCombo(combo) }
    case "switch_window":
        let wid = getInt(req, "winId", 0)
        let pidArg = Int32(getInt(req, "pid", 0))
        let res = activateExistingMacWindow(winId: wid, pidArg: pidArg)
        if !res.ok {
            return ["ok": false, "error": "window_not_found", "ms": Double(nowMs() - t0)]
        }
        return ["ok": true, "action": "switch_window", "switchedTo": res.title, "ms": Double(nowMs() - t0)]
    case "wait":
        let ms = max(50, min(5000, getInt(req, "ms", 500)))
        let deadline = nowMs() + Int64(ms)
        let smart = getBool(req, "smart", true) && ms >= 300 && CGPreflightScreenCaptureAccess()
        while nowMs() < deadline {
            usleep(120_000)
            if smart {
                let h = handleFastHash()
                if getBool(h, "ok", false) && getInt(h, "hammingDiff", 0) >= 6 {
                    break
                }
            }
        }
    default:
        return ["ok": false, "error": "unknown action: \(action)", "ms": Double(nowMs() - t0)]
    }

    return ["ok": true, "action": action, "ms": Double(nowMs() - t0)]
}

private func handleCommand(_ cmd: String, _ req: [String: Any]) -> [String: Any] {
    switch cmd {
    case "ping":
        stateLock.lock()
        let gen = currentFrameGen
        let isArmed = armed
        stateLock.unlock()
        return [
            "ok": true,
            "platform": "darwin",
            "ts": nowMs(),
            "frameGen": gen,
            "armed": isArmed,
            "permissions": checkPermissions(),
        ]
    case "arm_guard":
        let tapOk = ensurePreemptTapStarted()
        stateLock.lock()
        mouseThresholdPx = max(40.0, getDouble(req, "mouseThresholdPx", 150.0))
        mouseAnchor = nil
        mouseGraceUntilMs = nowMs() + Int64(max(0, getInt(req, "graceMs", 600)))
        armed = tapOk
        stateLock.unlock()
        return ["ok": true, "armed": tapOk, "needsAccessibility": !tapOk]
    case "disarm_guard":
        stateLock.lock()
        armed = false
        mouseAnchor = nil
        stateLock.unlock()
        return ["ok": true, "armed": false]
    case "release_inputs":
        return ["ok": true]
    case "capture":
        return handleCapture(req)
    case "crop":
        return handleCrop(req)
    case "hash":
        return handleFastHash()
    case "act":
        return handleAction(req)
    case "pet_update":
        return ["ok": true, "nativePet": false]
    case "pet_hide":
        return ["ok": true, "nativePet": false]
    case "overlay_draw", "overlay_annotate", "overlay_clear":
        return ["ok": true, "supported": false, "platform": "darwin"]
    case "overlay_status":
        return ["ok": true, "supported": false, "platform": "darwin", "interactive": false, "annotations": [] as [Any]]
    case "overlay_probe":
        return ["ok": false, "supported": false, "platform": "darwin", "error": "overlay_not_supported_on_darwin"]
    case "shutdown":
        stateLock.lock()
        armed = false
        stateLock.unlock()
        if let rl = tapRunLoop { CFRunLoopStop(rl) }
        return ["ok": true]
    default:
        return ["ok": false, "error": "unknown command: \(cmd)"]
    }
}

// ============================================================================
// 主入口：启动后立即发 ready 事件并进入 NDJSON 命令循环
// ============================================================================

let (monCount, vBounds) = computeVirtualScreenBounds()
lastMonitorBounds = CGDisplayBounds(CGMainDisplayID())
if lastMonitorBounds.isEmpty { lastMonitorBounds = vBounds }

emit([
    "event": "ready",
    "platform": "darwin",
    "nativePet": false,
    "pid": ProcessInfo.processInfo.processIdentifier,
    "monitors": monCount,
    "virtualScreen": [
        "left": Int(vBounds.origin.x),
        "top": Int(vBounds.origin.y),
        "width": Int(vBounds.size.width),
        "height": Int(vBounds.size.height),
    ],
    "permissions": checkPermissions(),
])

while let rawLine = readLine(strippingNewline: true) {
    let line = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
    if line.isEmpty { continue }
    var reqId = 0
    guard let data = line.data(using: .utf8),
          let req = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
        emit(["id": reqId, "ok": false, "error": "invalid_json"])
        continue
    }
    reqId = getInt(req, "id", 0)
    let cmd = getString(req, "cmd")
    var resp = handleCommand(cmd, req)
    resp["id"] = reqId
    emit(resp)
    if cmd == "shutdown" { break }
}
