import Foundation

// Run on macOS and cross-link the same public calls for the simulator/device.
let instance = hrafn_create()!
defer { hrafn_destroy(instance) }
@discardableResult
func send(_ payload: String) -> [String: Any] {
    let response = hrafn_event(instance, payload)!
    defer { hrafn_free_string(response) }
    let data = Data(String(cString: response).utf8)
    return try! JSONSerialization.jsonObject(with: data) as! [String: Any]
}
send(#"{"type":"layout","width":360,"height":400,"low":"3400","high":"3500","start_ms":1710000000000,"end_ms":1710003600000}"#)
let line = send(#"{"type":"line","id":"L7","price":"3470.5","start_ms":1710000000000,"revision":7}"#)
precondition(line["price"] as? String == "3470.5")
let frame = hrafn_frame(instance)
precondition(frame.version == 2 && frame.count > 0)
precondition(frame.commands[0].kind == 1 && abs(frame.commands[0].y1 - 118) < 0.001)
precondition(send(#"{"type":"begin_drag","frame":1,"x":120,"y":118,"tolerance":12}"#)["error"] as? String == "stale_frame")
send(#"{"type":"begin_drag","frame":2,"x":120,"y":118,"tolerance":12}"#)
for i in 1...30 {
    let y = 118 + 80.0 * Double(i) / 30
    let state = send(#"{"type":"drag","x":120,"y":\#(y)}"#)
    precondition(state["edited"] as? Bool == false && state["dragging"] as? Bool == true)
    let preview = hrafn_frame(instance)
    precondition(preview.version == UInt64(i + 3) && preview.commands[0].layer == 3)
}
let end = send(#"{"type":"end_drag","op_id":"E7"}"#)
precondition(end["edited"] as? Bool == true && end["price"] as? String == "3450.5")
precondition(abs(hrafn_frame(instance).commands[0].y1 - 198) < 0.001)
precondition(send(#"{"type":"end_drag","op_id":"E7"}"#)["error"] as? String == "not_dragging")
print("Swift → Rust → Swift: 30 previews, 1 edit, 3470.5 → 3450.5, y=118 → 198")
