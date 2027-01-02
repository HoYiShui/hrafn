// Build with capture.swift helpers (without the final drive invocation).
// Real click + Escape, full-window diagnostics only. Use a separate run for drags.
private let recoveryMarker = Int64.random(in: 1...Int64.max)
private var recoveryEvents = [[String:Any]]()
private var interrupted = false

// Alma exposes the visible tip as a separate AXHelpTag with the same text.
private func searchButton(_ pid: pid_t, _ frame: CGRect) throws -> CGRect {
    let app = AXUIElementCreateApplication(pid)
    let windows = attribute(app,"AXWindows") as? [AXUIElement] ?? []
    guard let target = windows.first(where: { bounds($0) == frame }) else { throw Blocked("missing window") }
    var matches = [CGRect](), queue = [target], next = 0
    while next < queue.count {
        guard next < 2500 else { throw Blocked("incomplete AX traversal") }
        let element = queue[next]
        next += 1
        if attribute(element,"AXRole") as? String == "AXButton",
           ["AXTitle", "AXDescription", "AXHelp"].contains(where: { attribute(element,$0) as? String == "搜索会话 ⌘K" }),
           let rect = bounds(element), !rect.isEmpty, frame.contains(rect) {
            matches.append(rect.offsetBy(dx:-frame.minX,dy:-frame.minY))
        }
        queue += attribute(element,"AXChildren") as? [AXUIElement] ?? []
    }
    guard matches.count == 1 else { throw Blocked("search AXButton count \(matches.count)") }
    return matches[0]
}

func recordSearchRecovery() throws {
    guard args.count == 3 else { throw Blocked("usage: recovery doctor-dir new-click-dir") }
    let source = URL(fileURLWithPath: args[1]), output = URL(fileURLWithPath: args[2])
    try fm.createDirectory(at: output, withIntermediateDirectories: false, attributes: [.posixPermissions:0o700])
    var journal = [[String:Any]]()
    let types: [CGEventType] = [.mouseMoved, .leftMouseDown, .leftMouseUp, .leftMouseDragged,
                               .rightMouseDown, .rightMouseUp, .otherMouseDown, .otherMouseUp,
                               .rightMouseDragged, .otherMouseDragged, .scrollWheel, .keyDown, .keyUp]
    let mask = types.reduce(CGEventMask(0)) { $0 | (1 << $1.rawValue) }
    func wait(_ seconds: Double) { RunLoop.current.run(until: Date().addingTimeInterval(seconds)) }
    for (side, bundle) in [("alma", "com.yetone.alma"), ("preview", "app.hrafn.desktop.tooltip")] {
        let data = try Data(contentsOf: source.appendingPathComponent(side + ".json"))
        guard let binding = try JSONSerialization.jsonObject(with: data) as? [String:Any],
              let pid = binding["pid"] as? pid_t, let id = binding["window"] as? UInt32,
              let app = NSRunningApplication(processIdentifier: pid), app.bundleIdentifier == bundle,
              let url = app.executableURL, url.path == binding["path"] as? String,
              try digest(Data(contentsOf: url, options: .mappedIfSafe)) == binding["sha256"] as? String
        else { throw Blocked("runtime changed") }
        let frame = try windowInfo(pid,id), ax = AXUIElementCreateApplication(pid)
        guard rectangle(frame) == binding["bounds"] as? [Double], binding["scale"] as? Int == 2,
              let windows = attribute(ax,"AXWindows") as? [AXUIElement],
              let target = windows.first(where: { bounds($0) == frame }), NSEvent.pressedMouseButtons == 0
        else { throw Blocked("window, scale or buttons changed") }
        _ = app.activate(options: [])
        AXUIElementPerformAction(target, kAXRaiseAction as CFString)
        wait(0.5)
        let anchor = try searchButton(pid,frame)
        let center = CGPoint(x: frame.minX+anchor.midX, y: frame.minY+anchor.midY)
        let neutral = CGPoint(x: frame.minX+100, y: frame.minY+557)
        func checkFront(_ p: CGPoint) throws {
            guard app.isActive, try windowInfo(pid,id) == frame, exposed(id,at:p),
                  let key = attribute(ax,"AXFocusedWindow"), bounds(key as! AXUIElement) == frame,
                  !interrupted else { throw Blocked("focus, exposure or input changed") }
        }
        try checkFront(center)
        recoveryEvents = []
        guard let tap = CGEvent.tapCreateForPid(pid: pid, place: .tailAppendEventTap, options: .listenOnly,
            eventsOfInterest: mask, callback: { _, kind, event, _ in
                if event.getIntegerValueField(.eventSourceUserData) == recoveryMarker {
                    recoveryEvents.append(["type":kind.rawValue, "point":[event.location.x,event.location.y],
                        "key":event.getIntegerValueField(.keyboardEventKeycode), "timestamp_ns":event.timestamp])
                } else { interrupted = true }
                return Unmanaged.passUnretained(event)
            },userInfo:nil) else { throw Blocked("missing input monitor") }
        CFRunLoopAddSource(CFRunLoopGetCurrent(), CFMachPortCreateRunLoopSource(nil,tap,0), .commonModes)
        CGEvent.tapEnable(tap:tap,enable:true)
        defer { CFMachPortInvalidate(tap) }
        func post(_ event: CGEvent?) throws {
            guard let event else { throw Blocked("event unavailable") }
            event.setIntegerValueField(.eventSourceUserData,value:recoveryMarker)
            event.post(tap:.cghidEventTap)
        }
        func move(_ p: CGPoint) throws {
            try checkFront(p)
            try post(CGEvent(mouseEventSource:nil,mouseType:.mouseMoved,mouseCursorPosition:p,mouseButton:.left))
        }
        func capture(_ phase: String, _ p: CGPoint, _ count: Int) throws {
            try checkFront(p)
            guard CGEvent.tapIsEnabled(tap:tap), recoveryEvents.count == count,
                  CGEvent(source:nil)?.location == p, NSEvent.pressedMouseButtons == 0,
                  let image = snapshot(frame,8,id,9)?.takeRetainedValue(), image.width == Int(frame.width*2),
                  image.height == Int(frame.height*2), let png = NSBitmapImageRep(cgImage:image).representation(using:.png,properties:[:])
            else { throw Blocked("input or frame mismatch at \(phase)") }
            let name = "\(side)-\(phase).png"
            try png.write(to:output.appendingPathComponent(name),options:.withoutOverwriting)
            let focus = attribute(ax,"AXFocusedUIElement").flatMap { attribute($0 as! AXUIElement,"AXRole") as? String }
            journal.append(["side":side,"window":id,"pid":pid,"phase":phase,"file":name,"focus":["AXRole":focus ?? "AXUnknown"],
                            "events":recoveryEvents,"uptime":clock(),"anchor":rectangle(anchor),"sha256":digest(png)])
            try JSONSerialization.data(withJSONObject:journal,options:[.prettyPrinted,.sortedKeys])
                .write(to:output.appendingPathComponent("receipt.json"),options:.atomic)
        }
        try move(center); wait(0.75); try capture("hover",center,1)
        guard try searchButton(pid,frame) == anchor,
              let down = CGEvent(mouseEventSource:nil,mouseType:.leftMouseDown,mouseCursorPosition:center,mouseButton:.left),
              let up = CGEvent(mouseEventSource:nil,mouseType:.leftMouseUp,mouseCursorPosition:center,mouseButton:.left)
        else { throw Blocked("search moved or click unavailable") }
        try checkFront(center)
        try post(down); wait(0.04); try post(up); wait(0.48); try capture("clicked",center,3)
        try post(CGEvent(keyboardEventSource:nil,virtualKey:53,keyDown:true))
        try post(CGEvent(keyboardEventSource:nil,virtualKey:53,keyDown:false))
        wait(0.45); try capture("escape",center,5)
        try move(neutral); wait(0.44); try move(center); wait(0.75); try capture("recovered",center,7)
        try move(neutral); wait(0.48); try capture("neutral",neutral,8)
    }
}

do { try recordSearchRecovery() }
catch { FileHandle.standardError.write(Data("BLOCKED \(error)\n".utf8)); exit(2) }
