import AppKit
import CryptoKit

struct Blocked: Error, CustomStringConvertible {
    let description: String
    init(_ message: String) { description = message }
}

let args = CommandLine.arguments
let clock = { ProcessInfo.processInfo.systemUptime }
let fm = FileManager.default
let lib = UnsafeMutableRawPointer(bitPattern: -2)
func symbol(_ name: String) throws -> UnsafeMutableRawPointer {
    guard let value = dlsym(lib, name) else { throw Blocked("missing \(name)") }
    return value
}
let snapshot = try unsafeBitCast(symbol("CGWindowListCreateImage"), to: (@convention(c) (CGRect, UInt32, UInt32, UInt32) -> Unmanaged<CGImage>?).self)
let setPoint = try unsafeBitCast(symbol("CGEventSetWindowLocation"), to: (@convention(c) (CGEvent, CGPoint) -> Void).self)

func digest(_ data: Data) -> String { SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() }
func rectangle(_ b: CGRect) -> [Double] { [b.minX,b.minY,b.width,b.height] }
func attribute(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, key as CFString, &value) == .success else { return nil }
    return value
}
func bounds(_ el: AXUIElement) -> CGRect? {
    guard let origin = attribute(el,"AXPosition"), let size = attribute(el,"AXSize"),
          CFGetTypeID(origin) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
    var p = CGPoint.zero, s = CGSize.zero
    guard AXValueGetValue(origin as! AXValue, .cgPoint, &p), AXValueGetValue(size as! AXValue, .cgSize, &s) else { return nil }
    return CGRect(origin: p, size: s)
}
func windowInfo(_ pid: pid_t, _ id: UInt32) throws -> CGRect {
    let windows = CGWindowListCopyWindowInfo(.optionOnScreenOnly,0) as? [[String:Any]] ?? []
    guard let win = windows.first(where: { $0["kCGWindowOwnerPID"] as? pid_t == pid && $0["kCGWindowNumber"] as? UInt32 == id && $0["kCGWindowLayer"] as? Int == 0 }),
          let rect = win["kCGWindowBounds"], let b = CGRect(dictionaryRepresentation: rect as! CFDictionary) else { throw Blocked("window unavailable on current Space") }
    return b
}
func findAnchor(_ pid: pid_t, _ b: CGRect, _ match: String) throws -> CGRect {
    let app = AXUIElementCreateApplication(pid)
    let wins = attribute(app,"AXWindows") as? [AXUIElement] ?? []
    guard let win = wins.first(where: { bounds($0) == b }) else { throw Blocked("no matching AXWindow") }
    var queue = [(win,0)], index = 0, matches = Set<[Double]>()
    while index < queue.count && index < 2500 {
        let (el,depth) = queue[index]; index += 1
        let labels = ["AXTitle","AXDescription","AXHelp"].compactMap { attribute(el,$0) as? String }
        if labels.contains(match), let r = bounds(el), !r.isEmpty, b.contains(r) {
            matches.insert(rectangle(r.offsetBy(dx: -b.minX, dy: -b.minY)))
        }
        if depth < 5 { queue += (attribute(el,"AXChildren") as? [AXUIElement] ?? []).map { ($0,depth+1) } }
    }
    guard matches.count == 1, let r = matches.first else { throw Blocked("AX matches \(matches.count) for \(match)") }
    return CGRect(x:r[0],y:r[1],width:r[2],height:r[3])
}

struct Step: Codable { let name: String; let point: [Double]; let ms: Int; let event: String? }
func exposed(_ id: UInt32, at point: CGPoint) -> Bool {
    var target: AXUIElement?
    var owner: pid_t = 0
    guard AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(),Float(point.x),Float(point.y),&target) == .success,
          let target, AXUIElementGetPid(target,&owner) == .success else { return false }
    let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly,.excludeDesktopElements],0) as? [[String:Any]] ?? []
    for win in windows {
        guard win["kCGWindowLayer"] as? Int == 0, win["kCGWindowOwnerPID"] as? pid_t == owner,
              let bounds = win["kCGWindowBounds"], let rect = CGRect(dictionaryRepresentation: bounds as! CFDictionary),
              (win["kCGWindowAlpha"] as? Double ?? 1) > 0, rect.contains(point) else { continue }
        return win["kCGWindowNumber"] as? UInt32 == id
    }
    return false
}
func mouseEvent(_ kind: String, _ id: UInt32, _ b: CGRect, _ p: CGPoint, _ index: Int) throws -> CGEvent {
    let kinds: [String:NSEvent.EventType] = ["mouseMoved":.mouseMoved,"leftMouseDown":.leftMouseDown,"leftMouseDragged":.leftMouseDragged,"leftMouseUp":.leftMouseUp]
    guard CGRect(origin:.zero,size:b.size).contains(p), let type = kinds[kind],
          let event = NSEvent.mouseEvent(with:type,location:.zero,modifierFlags:[],timestamp:clock(),windowNumber:Int(id),context:nil,eventNumber:1000+index,clickCount:type == .mouseMoved ? 0 : 1,pressure:0)?.cgEvent else {throw Blocked("invalid mouse event")}
    event.location = CGPoint(x:b.minX+p.x,y:b.minY+p.y)
    setPoint(event,p)
    for field: UInt32 in [91,92] { event.setIntegerValueField(CGEventField(rawValue:field)!,value:Int64(id)) }
    return event
}
struct Plan: Codable { let anchor: [Double]; let label: String; let roi: [Int]; let steps: [Step]; let survey: Bool? }
func fitPreview(_ pid: pid_t) throws {
    guard NSRunningApplication(processIdentifier:pid)?.bundleIdentifier == "app.hrafn.desktop.preview28",
          let windows = attribute(AXUIElementCreateApplication(pid),"AXWindows") as? [AXUIElement],
          windows.count == 1,let window = windows.first else { throw Blocked("isolated Preview not ready") }
    var point = CGPoint(x:1470,y:-80)
    var size = CGSize(width:1658,height:962)
    guard NSScreen.screens.contains(where: { screen in
        guard let id = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? UInt32 else { return false }
        return screen.backingScaleFactor == 2 && CGDisplayBounds(id).contains(CGRect(origin:point,size:size))
    }),let origin = AXValueCreate(.cgPoint,&point),let dimensions = AXValueCreate(.cgSize,&size),
          AXUIElementSetAttributeValue(window,"AXPosition" as CFString,origin) == .success,
          AXUIElementSetAttributeValue(window,"AXSize" as CFString,dimensions) == .success else { throw Blocked("cannot match LG test geometry") }
    Thread.sleep(forTimeInterval:0.3)
    if bounds(window)?.origin == point && bounds(window)?.size != size {
        guard AXUIElementSetAttributeValue(window,"AXSize" as CFString,dimensions) == .success else { throw Blocked("cannot set size on destination display") }
        Thread.sleep(forTimeInterval:0.3)
    }
    guard bounds(window) == CGRect(origin:point,size:size) else { throw Blocked("window geometry mismatch") }
    let found = try findAnchor(pid,CGRect(origin:point,size:size),"收起侧边栏 ⌘B")
    guard !found.isEmpty else { throw Blocked("toolbar unavailable") }
}
final class Receipt {
    var tag: Int64 = 0
    var location = CGPoint.zero
    var type = CGEventType.mouseMoved
    var timestamp: UInt64?
}
func observeInput(_ pid: pid_t, _ receipt: Receipt) throws -> CFMachPort {
    let mask = [CGEventType.mouseMoved,.leftMouseDown,.leftMouseDragged,.leftMouseUp].reduce(CGEventMask(0)) { $0 | (1 << $1.rawValue) }
    guard let tap = CGEvent.tapCreateForPid(pid:pid,place:.tailAppendEventTap,options:.listenOnly,eventsOfInterest:mask,callback:{ _,type,event,context in
        let r = Unmanaged<Receipt>.fromOpaque(context!).takeUnretainedValue()
        if type == r.type && r.tag != 0 && event.getIntegerValueField(.eventSourceUserData) == r.tag && event.location == r.location {
            r.timestamp = event.timestamp
        }
        return Unmanaged.passUnretained(event)
    },userInfo:Unmanaged.passUnretained(receipt).toOpaque()) else { throw Blocked("cannot observe target input") }
    let source = CFMachPortCreateRunLoopSource(nil,tap,0)
    CFRunLoopAddSource(CFRunLoopGetCurrent(),source,.commonModes)
    CGEvent.tapEnable(tap:tap,enable:true)
    return tap
}
func drive() throws {
    if args.count == 3, args[1] == "fit-isolated", let pid = pid_t(args[2]) {
        try fitPreview(pid)
        return
    }
    guard args.count == 5 || args.count == 7, let pid = pid_t(args[1]), let id = UInt32(args[2]),
          let app = NSRunningApplication(processIdentifier:pid), let url = app.executableURL?.standardizedFileURL,
          let bundle = app.bundleURL.flatMap(Bundle.init(url:)), let name = app.bundleIdentifier,
          ["com.yetone.alma","app.hrafn.desktop.preview28"].contains(name),
          url.path == URL(fileURLWithPath:args[3]).standardizedFileURL.path,
          url.path.hasSuffix(name == "com.yetone.alma" ? "/Alma.app/Contents/MacOS/Alma" : "/Hrafn Preview.app/Contents/MacOS/Hrafn"),
          CGPreflightScreenCaptureAccess(), CGPreflightPostEventAccess(), AXIsProcessTrusted() else { throw Blocked("app identity, permissions or arguments") }
    let hash = digest(try Data(contentsOf:url,options:.mappedIfSafe))
    guard hash == args[4] else { throw Blocked("on-disk executable SHA-256 differs") }
    let b = try windowInfo(pid,id)
    guard let screen = NSScreen.screens.first(where: { screen in
        guard let n = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? UInt32 else { return false }
        return CGDisplayBounds(n).contains(b)
    }), let frame = snapshot(.null,8,id,9)?.takeRetainedValue(), let profile = screen.colorSpace?.iccProfileData else { throw Blocked("window must fit one display with readable color profile") }
    let scale = screen.backingScaleFactor
    guard CGFloat(frame.width) == b.width*scale, CGFloat(frame.height) == b.height*scale else { throw Blocked("non-native frame size") }
    var report: [String:Any] = ["pid":pid,"window":id,"bounds":rectangle(b),"path":url.path,"sha256":hash,"version":bundle.object(forInfoDictionaryKey:"CFBundleVersion") as? String ?? "", "bundle":name,"scale":scale,"display":screen.localizedName,"display_id":screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")]!,"profile":digest(profile),"reduce_motion":NSWorkspace.shared.accessibilityDisplayShouldReduceMotion,"active":app.isActive,"time":ISO8601DateFormatter().string(from:Date()),"os":ProcessInfo.processInfo.operatingSystemVersionString]
    if args.count == 7 {
        let plan = try JSONDecoder().decode(Plan.self, from: Data(contentsOf:URL(fileURLWithPath:args[5])))
        report["survey"] = plan.survey ?? false
        let dir = URL(fileURLWithPath:args[6], isDirectory:true)
        guard plan.roi.count == 4, plan.anchor.count == 4, !plan.steps.isEmpty, !fm.fileExists(atPath:dir.path) else { throw Blocked("invalid plan or output already exists") }
        let roi = CGRect(x:plan.roi[0], y:plan.roi[1], width:plan.roi[2], height:plan.roi[3])
        guard CGRect(x:0,y:0,width:frame.width,height:frame.height).contains(roi), !roi.isEmpty else { throw Blocked("ROI outside captured window") }
        if !plan.label.isEmpty {
            let actual = try findAnchor(pid,b,plan.label)
            guard rectangle(actual) == plan.anchor else { throw Blocked("anchor changed: \(rectangle(actual))") }
        }
        try fm.createDirectory(at:dir,withIntermediateDirectories:false,attributes:[.posixPermissions:0o700])
        let originalActive = app.isActive
        var frames: [(CGImage, String)] = [], samples = [[String:Any]](), events = [[String:Any]]()
        let receipt = Receipt()
        let tap = try observeInput(pid,receipt)
        defer { CFMachPortInvalidate(tap); withExtendedLifetime(receipt) {} }
        let start = clock()
        var emergencyRelease: CGEvent?
        defer { if !app.isTerminated { emergencyRelease?.postToPid(pid) } }
        for (i,step) in plan.steps.enumerated() {
            guard step.point.count == 2, (1...3000).contains(step.ms), !app.isTerminated, try windowInfo(pid,id) == b else { throw Blocked("window changed during capture") }
            let p = CGPoint(x:step.point[0], y:step.point[1])
            let kind = step.event ?? "mouseMoved"
            let ev = try mouseEvent(kind,id,b,p,i)
            let visible = exposed(id,at:ev.location)
            if kind != "mouseMoved" {
                guard visible, app.isActive == originalActive else { throw Blocked("covered or focus changed during gesture") }
                if kind == "leftMouseDown" {
                    guard p == CGPoint(x:124,y:70), plan.label == "收起侧边栏 ⌘B" else { throw Blocked("unknown drag origin") }
                    emergencyRelease = try mouseEvent("leftMouseUp",id,b,p,i+1)
                } else if emergencyRelease == nil { throw Blocked("drag without press") }
            }
            receipt.tag = Int64.random(in:1...Int64(Int32.max))
            receipt.location = ev.location
            receipt.type = ev.type
            receipt.timestamp = nil
            ev.setIntegerValueField(.eventSourceUserData,value:receipt.tag)
            let sent = clock()
            ev.postToPid(pid)
            if kind == "leftMouseUp" { emergencyRelease = nil }
            events.append(["index":i,"name":step.name,"point":step.point,"ms":(sent-start)*1000,"event":kind,"active":app.isActive,"exposed":visible])
            repeat {
                _ = CFRunLoopRunInMode(.defaultMode,0,true)
                guard !app.isTerminated, app.isActive == originalActive else { throw Blocked("focus or process changed during sample") }
                let a = clock()
                guard let full = snapshot(.null,8,id,9)?.takeRetainedValue(), let crop = full.cropping(to:roi), full.width == frame.width, full.height == frame.height else { throw Blocked("capture dropped") }
                let z = clock()
                let file = String(format:"%04d.png",frames.count)
                let bitmap = NSBitmapImageRep(cgImage:crop)
                guard let copy = bitmap.cgImage else { throw Blocked("pixel copy") }
                frames.append((copy,file))
                samples.append(["index":i,"file":file,"start_ms":(a-sent)*1000,"end_ms":(z-sent)*1000])
                let gap = 0.010 - (clock()-a)
                if gap > 0 { Thread.sleep(forTimeInterval:gap) }
            } while (clock()-sent)*1000 < Double(step.ms)
            events[i]["received"] = receipt.timestamp != nil
            events[i]["exposed_after"] = exposed(id,at:ev.location)
        }
        report["stable_window"] = try windowInfo(pid,id) == b && app.isActive == originalActive && !app.isTerminated
        report["events"] = events; report["samples"] = samples; report["roi"] = plan.roi; report["anchor"] = plan.anchor; report["label"] = plan.label
        for (image,file) in frames {
            try autoreleasepool {
                guard let data = NSBitmapImageRep(cgImage:image).representation(using:.png,properties:[:]) else { throw Blocked("lossless output unavailable") }
                try data.write(to:dir.appendingPathComponent(file),options:.withoutOverwriting)
            }
        }
        try JSONSerialization.data(withJSONObject:report,options:[.sortedKeys,.prettyPrinted]).write(to:dir.appendingPathComponent("trace.json"),options:.withoutOverwriting)
        report.removeValue(forKey:"samples"); report["frames"] = samples.count
    }
    print(String(decoding:try JSONSerialization.data(withJSONObject:report,options:.sortedKeys),as:UTF8.self))
}
do { try drive() } catch { FileHandle.standardError.write(Data("BLOCKED \(error)\n".utf8)); exit(2) }
