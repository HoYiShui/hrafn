// Compile after the capture.swift helpers. Deliberate interventions are diagnostic only.
func runInteractions() throws {
    guard args.count==4 else { throw Blocked("usage: interaction alma.json preview.json output") }
    let dir=URL(fileURLWithPath:args[3])
    try fm.createDirectory(at:dir,withIntermediateDirectories:false,attributes:[.posixPermissions:0o700])
    var apps=[NSRunningApplication](), windows=[UInt32](), frames=[CGRect]()
    for (index, path) in args[1...2].enumerated() {
        guard let info=try JSONSerialization.jsonObject(with:Data(contentsOf:URL(fileURLWithPath:path))) as? [String:Any],
              let pid=info["pid"] as? pid_t,let id=info["window"] as? UInt32,
              let app=NSRunningApplication(processIdentifier:pid),let file=app.executableURL,
              app.bundleIdentifier==["com.yetone.alma","app.hrafn.desktop.tooltip"][index],
              file.path==info["path"] as? String,try digest(Data(contentsOf:file))==info["sha256"] as? String else {throw Blocked("wrong runtime")}
        let b=try windowInfo(pid,id)
        guard rectangle(b)==info["bounds"] as? [Double],info["scale"] as? Int==2 else {throw Blocked("geometry changed")}
        apps.append(app);windows.append(id);frames.append(b)
    }
    func wait(_ seconds:Double) { RunLoop.current.run(until:Date().addingTimeInterval(seconds)) }
    var results=[[String:Any]]()
    for i in 0...1 {
        let app=apps[i],pid=app.processIdentifier,b=frames[i],id=windows[i]
        let neutral=CGPoint(x:b.minX+100,y:b.minY+557)
        guard NSEvent.pressedMouseButtons==0 else {throw Blocked("mouse held")}
        _=app.activate(options:[]);wait(0.42)
        guard app.isActive,exposed(id,at:neutral) else {throw Blocked("window covered")}
        CGEvent(mouseEventSource:nil,mouseType:.mouseMoved,mouseCursorPosition:neutral,mouseButton:.left)?.post(tap:.cghidEventTap)
        wait(0.5)
        let anchor=try findAnchor(pid,b,"搜索会话 ⌘K")
        let pos=CGPoint(x:b.minX+anchor.midX,y:b.minY+anchor.midY)
        let receipt=Receipt(),tap=try observeInput(pid,receipt)
        defer { CFMachPortInvalidate(tap);withExtendedLifetime(receipt){} }
        for mode in ["still","pixel","line","focus"] {
            let prefix=(i==0 ? "alma-":"preview-")+mode+"-"
            let start=receipt.buttonEvents
            let wheelStart=receipt.scrolls.count
            for (step,point) in [("before",neutral),("held",pos),("action",pos),("return",pos),("leave",neutral)] {
                let active=(mode=="focus" && step=="action") ? 1-i : i
                if !apps[active].isActive { _=apps[active].activate(options:[]);wait(0.42) }
                guard apps[active].isActive,NSEvent.pressedMouseButtons==0,exposed(windows[active],at:point) else { throw Blocked("covered \(prefix)\(step)") }
                let move=step=="before" || step=="held" || step=="leave"
                if move {
                    receipt.timestamp=nil; receipt.location=point;receipt.tag=Int64.random(in:1...Int64(Int32.max))
                    guard let event=CGEvent(mouseEventSource:nil,mouseType:.mouseMoved,mouseCursorPosition:point,mouseButton:.left) else {throw Blocked("no mouse")}
                    event.setIntegerValueField(.eventSourceUserData,value:receipt.tag)
                    event.post(tap:.cghidEventTap)
                } else if step=="action" && (mode=="pixel" || mode=="line") {
                    guard CGEvent(source:nil)?.location==point,let wheel=CGEvent(scrollWheelEvent2Source:nil,units:mode=="pixel" ? .pixel:.line,wheelCount:1,wheel1:mode=="pixel" ? -30:-1,wheel2:0,wheel3:0) else {throw Blocked("wheel not sent")}
                    wheel.location=point;wheel.post(tap:.cghidEventTap)
                }
                wait(step=="before" || step=="leave" ? 0.5:0.85)
                let wheelExpected=(mode=="pixel" || mode=="line") && !["before","held"].contains(step)
                let sequence=Array(receipt.scrolls.dropFirst(wheelStart))
                if step=="action" { print(prefix, "events",sequence,"cursor",CGEvent(source:nil)!.location,"expected",point,"top",exposed(windows[active],at:point),"active",apps[active].isActive) }
                guard receipt.timestamp != nil, receipt.buttonEvents-start==sequence.count,
                      (wheelExpected ? sequence.contains(where:{$0[1] != 0 || $0[2] != 0}) : sequence.isEmpty),!receipt.interrupted, CGEvent.tapIsEnabled(tap:tap),
                      NSEvent.pressedMouseButtons==0,CGEvent(source:nil)?.location==point,apps[active].isActive,exposed(windows[active],at:point),
                      try windowInfo(pid,id)==b,let frame=snapshot(b,8,id,9)?.takeRetainedValue(),frame.width==Int(b.width*2),frame.height==Int(b.height*2),
                      let png=NSBitmapImageRep(cgImage:frame).representation(using:.png,properties:[:]) else {throw Blocked("unexpected input or geometry \(prefix)\(step) count=\(receipt.buttonEvents-start)")}
                let key=prefix+step
                try png.write(to:dir.appendingPathComponent(key+".png"),options:.withoutOverwriting)
                results.append(["name":key,"pid":pid,"window":id,"front":windows[active],"time":clock(),"button_or_scroll_events":receipt.buttonEvents-start,"wheel_sequence":sequence,"point":[point.x,point.y],"anchor":rectangle(anchor)])
                try JSONSerialization.data(withJSONObject:results,options:[.sortedKeys,.prettyPrinted]).write(to:dir.appendingPathComponent("events.json"),options:.atomic)
            }
            print(prefix,"observed")
        }
    }
}
do {try runInteractions()} catch {FileHandle.standardError.write(Data("BLOCKED \(error)\n".utf8));exit(2)}
