import Foundation

typealias Object = [String: Any]

enum CoreError: LocalizedError {
    case noPairing, invalidResponse, http(Int)
    var errorDescription: String? {
        switch self {
        case .noPairing: return "未连接个人后端"
        case .invalidResponse: return "无法核对服务返回的数据"
        case .http(401), .http(403): return "授权已失效"
        case .http(404): return "暂时无法访问这条记录"
        case .http(409): return "内容已变更，请重新核对"
        case .http(let status): return "请求未完成（\(status)）"
        }
    }
}

// Simulator-only injection for the isolated Core. Device pairing requires a
// separate, authenticated transport. Never put bearer material in launch arguments.
private struct Connection: Decodable {
    let port: UInt16
    let session_ref: UUID
    let token: String

    static func load() throws -> Self {
        #if targetEnvironment(simulator) && DEBUG
        let file = URL.applicationSupportDirectory.appending(path: "preview.pipe")
        let fd = open(file.path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW)
        guard fd >= 0 else { throw CoreError.noPairing }
        defer { close(fd) }
        var info = stat()
        guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFIFO else { throw CoreError.noPairing }
        var pollfd = Darwin.pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
        guard poll(&pollfd, 1, 500) > 0 else { throw CoreError.noPairing }
        var bytes = [UInt8](repeating:0,count:4096)
        let count = read(fd, &bytes, bytes.count)
        if count > 0, let c = try? JSONDecoder().decode(Self.self, from: Data(bytes.prefix(count))),
           c.port > 0, !c.token.isEmpty, !c.token.contains(where: { $0.isWhitespace }) { return c }
        #endif
        throw CoreError.noPairing
    }
}

private final class NoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

struct Core {
    private let connection: Connection
    private static let transport: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.httpShouldSetCookies = false
        config.urlCredentialStorage = nil
        config.timeoutIntervalForRequest = 15
        return URLSession(configuration: config, delegate: NoRedirect(), delegateQueue: nil)
    }()
    var instance: String { connection.session_ref.uuidString }
    init() throws { connection = try Connection.load() }

    func request(_ path: String, body: Object? = nil, key: String? = nil) async throws -> Object {
        let payload = try body.map { try JSONSerialization.data(withJSONObject: $0) }
        let (status, data) = try await transfer("/v1" + path, payload: payload, key: key)
        guard (200..<300).contains(status) else { throw CoreError.http(status) }
        guard let result = try JSONSerialization.jsonObject(with: data) as? Object else { throw CoreError.invalidResponse }
        return result
    }

    func transfer(_ path: String, payload: Data?, key: String?) async throws -> (Int, Data) {
        guard path.hasPrefix("/v1/"), let url = URL(string: "http://127.0.0.1:\(connection.port)\(path)") else {
            throw CoreError.invalidResponse
        }
        var request = URLRequest(url: url)
        #if HRAFN_JOINT && DEBUG && targetEnvironment(simulator)
        if path.hasSuffix("/messages?limit=50") { request.timeoutInterval = 300 }
        #endif
        request.setValue("Bearer \(connection.token)", forHTTPHeaderField: "Authorization")
        if let key { request.setValue(key, forHTTPHeaderField: "Idempotency-Key") }
        #if targetEnvironment(simulator) && DEBUG
        request.setValue("ios-17", forHTTPHeaderField: "X-Client-Id")
        #endif
        if let payload {
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = payload
        }
        let (data, response) = try await Self.transport.data(for: request)
        try Task.checkCancellation()
        guard let http = response as? HTTPURLResponse else { throw CoreError.invalidResponse }
        return (http.statusCode, data)
    }
}

extension Dictionary where Key == String, Value == Any {
    func text(_ key: String) -> String { self[key] as? String ?? "" }
    func object(_ key: String) -> Object { self[key] as? Object ?? [:] }
    func rows(_ key: String) -> [Object] { self[key] as? [Object] ?? [] }
    func int(_ key: String) -> Int { self[key] as? Int ?? 0 }
}
