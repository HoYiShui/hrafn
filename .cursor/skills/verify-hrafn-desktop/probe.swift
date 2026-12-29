// Diagnostic only. Compile with capture.swift helpers as documented in SKILL.md.
import ScreenCaptureKit

func awaitResult<T>(_ request: (@escaping (T?,Error?) -> Void) -> Void) throws -> T {
    let limit = clock()+8
    var result: Result<T,Error>?
    request { value, error in
        DispatchQueue.main.async {
            if let value { result = .success(value) }
            else { result = .failure(error ?? Blocked("no capture")) }
        }
    }
    while result == nil && clock()<limit { RunLoop.current.run(until:Date().addingTimeInterval(0.002)) }
    guard let result else { throw Blocked("ScreenCaptureKit timeout") }
    return try result.get()
}

func saveBytes(_ bytes: Data, _ url: URL) throws {
    try (bytes as NSData).compressed(using:.zlib).write(to:url,options:.withoutOverwriting)
}

func captureSurface(_ image: CGImage, _ out: URL) throws -> [String:Any] {
    guard image.bitmapInfo.rawValue==8194, image.bitsPerComponent==8, image.bitsPerPixel==32,
          let raw=image.dataProvider?.data as Data?,let icc=image.colorSpace?.copyICCData() as Data? else { throw Blocked("unknown native surface format") }
    try saveBytes(raw,out.appendingPathExtension("raw"))
    let profile = out.deletingLastPathComponent().appendingPathComponent(digest(icc)+".icc")
    if !fm.fileExists(atPath:profile.path) { try icc.write(to:profile,options:.withoutOverwriting) }
    return ["width":image.width,"height":image.height,"stride":image.bytesPerRow,"bitmap":image.bitmapInfo.rawValue,"alpha":image.alphaInfo.rawValue,"icc":digest(icc)]
}

func replayFrame(_ image: CGImage, _ roi: CGRect, _ dir: URL) throws {
    guard let crop=image.cropping(to:roi) else { throw Blocked("missing crop") }
    for index in 0..<4 {
        let name = dir.appendingPathComponent("replay-\(index)")
        guard let copy=NSBitmapImageRep(cgImage:crop).cgImage,
              let png=NSBitmapImageRep(cgImage:copy).representation(using:.png,properties:[:]),
              let rgb=CGColorSpace(name:CGColorSpace.sRGB) else { throw Blocked("bitmap conversion") }
        try png.write(to:name.appendingPathExtension("png"),options:.withoutOverwriting)
        guard let context=CGContext(data:nil,width:crop.width,height:crop.height,bitsPerComponent:8,bytesPerRow:crop.width*4,space:rgb,bitmapInfo:8194) else {throw Blocked("sRGB context")}
        context.draw(crop,in:CGRect(origin:.zero,size:roi.size))
        guard let data=context.data else {throw Blocked("sRGB conversion")}
        try saveBytes(Data(bytes:data,count:crop.width*crop.height*4),name.appendingPathExtension("srgb"))
    }
}

func probe() throws {
    guard args.count==5,let pid=pid_t(args[1]),let id=UInt32(args[2]),let app=NSRunningApplication(processIdentifier:pid),let path=app.executableURL else { throw Blocked("usage: probe PID WINDOW doctor.json output") }
    let meta=try JSONSerialization.jsonObject(with:Data(contentsOf:URL(fileURLWithPath:args[3]))) as! [String:Any]
    let b=try windowInfo(pid,id)
    guard meta["path"] as? String==path.path,meta["pid"] as? Int32==pid,meta["window"] as? UInt32==id,
          meta["bounds"] as? [Double]==rectangle(b),meta["sha256"] as? String == (try digest(Data(contentsOf:path))),
          let scale=meta["scale"] as? Double else {throw Blocked("doctor identity")}
    let dir=URL(fileURLWithPath:args[4],isDirectory:true)
    try fm.createDirectory(at:dir,withIntermediateDirectories:false,attributes:[.posixPermissions:0o700])
    let content: SCShareableContent = try awaitResult { SCShareableContent.getExcludingDesktopWindows(true,onScreenWindowsOnly:true,completionHandler:$0) }
    guard let win=content.windows.first(where:{$0.windowID==id && $0.owningApplication?.processID==pid}) else { throw Blocked("SCK window") }
    let filter=SCContentFilter(desktopIndependentWindow:win)
    let config=SCStreamConfiguration()
    config.width=Int(b.width*scale);config.height=Int(b.height*scale)
    config.showsCursor=false;config.ignoreShadowsSingleWindow=true;config.pixelFormat=kCVPixelFormatType_32BGRA
    let isAlma=app.bundleIdentifier=="com.yetone.alma"
    let search=try findAnchor(pid,b,"搜索会话 ⌘K")
    let toggle=try findAnchor(pid,b,"收起侧边栏 ⌘B")
    let attachment=try findAnchor(pid,b,isAlma ? "添加文件":"添加附件")
    let neutral=CGPoint(x:100,y:557)
    func center(_ r:CGRect)->CGPoint { CGPoint(x:r.midX,y:r.midY) }
    let paperclip=CGPoint(x:(attachment.midX*scale).rounded()/scale,y:(attachment.midY*scale).rounded()/scale)
    let route:[(String,CGPoint,Int)]=[("static",neutral,10),("outside",CGPoint(x:search.minX-1,y:search.midY),4),("rest1",neutral,3),("forward",CGPoint(x:isAlma ? 178.25:178.5,y:search.midY),4),("rest2",neutral,3),("search",center(search),5),("rest3",neutral,4),("toggle",center(toggle),5),("rest4",neutral,4),("paper-control",CGPoint(x:paperclip.x,y:paperclip.y-70),5),("rest5",neutral,5),("attachment",paperclip,5),("leave",neutral,5)]
    _=app.activate(options:[]); RunLoop.current.run(until:Date().addingTimeInterval(0.5))
    let receipt=Receipt(),tap=try observeInput(pid,receipt)
    let moves=CGEventSourceStateID.combinedSessionState
    var report=[[String:Any]]()
    let file=dir.appendingPathComponent("diagnostic.json")
    for (phase,point,count) in route {
        let pos=CGPoint(x:b.minX+point.x,y:b.minY+point.y)
        guard app.isActive,exposed(id,at:pos),NSEvent.pressedMouseButtons==0,
              let ev=CGEvent(mouseEventSource:nil,mouseType:.mouseMoved,mouseCursorPosition:pos,mouseButton:.left) else {throw Blocked("inactive or covered")}
        receipt.location=pos;receipt.tag=Int64.random(in:1...Int64(Int32.max));receipt.timestamp=nil
        ev.setIntegerValueField(.eventSourceUserData,value:receipt.tag)
        let sent=clock();ev.post(tap:.cghidEventTap)
        RunLoop.current.run(until:Date().addingTimeInterval(0.06))
        let initialMoves=CGEventSource.counterForEventType(moves,eventType:.mouseMoved)
        for index in 0..<count {
            try autoreleasepool {
                let prefix="\(phase)-\(index)"
                let start=clock()
                guard let cg=snapshot(b,8,id,9)?.takeRetainedValue() else {throw Blocked("CG snapshot")}
                let mid=clock()
                let sample: CMSampleBuffer = try awaitResult { SCScreenshotManager.captureSampleBuffer(contentFilter:filter,configuration:config,completionHandler:$0) }
                let end=clock()
                guard let buffer=sample.imageBuffer,CVPixelBufferGetPixelFormatType(buffer)==kCVPixelFormatType_32BGRA,
                      CVPixelBufferGetWidth(buffer)==cg.width,CVPixelBufferGetHeight(buffer)==cg.height,
                      CVPixelBufferLockBaseAddress(buffer,.readOnly)==kCVReturnSuccess else {throw Blocked("SCK geometry or format")}
                defer {CVPixelBufferUnlockBaseAddress(buffer,.readOnly)}
                let stride=CVPixelBufferGetBytesPerRow(buffer)
                let sc=Data(bytes:CVPixelBufferGetBaseAddress(buffer)!,count:stride*cg.height)
                try saveBytes(sc,dir.appendingPathComponent(prefix+".sc.raw"))
                let format=try captureSurface(cg,dir.appendingPathComponent(prefix+".cg"))
                if index==0 && phase=="static" {try replayFrame(cg,CGRect(x:160,y:0,width:640,height:256),dir)}
                RunLoop.current.run(until:Date().addingTimeInterval(0.01))
                let extraMoves=CGEventSource.counterForEventType(moves,eventType:.mouseMoved) &- initialMoves
                guard receipt.timestamp != nil,receipt.buttonEvents==0,!receipt.interrupted,CGEvent.tapIsEnabled(tap:tap),app.isActive,
                      CGEvent(source:nil)?.location==pos,exposed(id,at:pos),try windowInfo(pid,id)==b else {throw Blocked("input or geometry changed at \(prefix)")}
                let profile=(CVBufferCopyAttachment(buffer,kCVImageBufferICCProfileKey,nil) as? Data).map(digest) ?? "absent"
                let scColor=CVImageBufferGetColorSpace(buffer)?.takeUnretainedValue()
                let scProfile=(scColor?.copyICCData() as Data?).map(digest) ?? "absent"
                report.append(["sc_space":scProfile,"name":prefix,"point":[point.x,point.y],"sent":sent,"start":start,"cg_end":mid,"sc_end":end,"sc_pts":sample.presentationTimeStamp.seconds,"sc_stride":stride,"sc_icc":profile,"sc_format":"BGRA","extra_moves":extraMoves,"cg":format,"received":true,"buttons_or_scroll":receipt.buttonEvents])
                try JSONSerialization.data(withJSONObject:report,options:[.prettyPrinted,.sortedKeys]).write(to:file,options:.atomic)
            }
        }
        print(phase,report.count,clock()-sent)
    }
}
do { try probe() } catch { FileHandle.standardError.write(Data("BLOCKED \(error)\n".utf8)); exit(2) }
