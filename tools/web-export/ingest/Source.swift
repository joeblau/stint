import Foundation

/// One process handles one session. Archive requests, including missing files,
/// terminate here. No requests for third-party recordings leave this process.
private final class RaceSource: URLProtocol {
    static var archive: URL?

    override class func canInit(with request: URLRequest) -> Bool {
        guard archive == nil, let url = request.url else { return true }
        return url.scheme != "https" || url.host != "api.openf1.org" ||
            !url.path.hasPrefix("/v1/") || url.lastPathComponent == "team_radio"
    }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        do {
            guard let url = request.url, url.host == "api.openf1.org",
                  let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil) else {
                throw URLError(.unsupportedURL)
            }
            let data = try Self.response(for: url)
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    private static func response(for url: URL) throws -> Data {
        let endpoint = url.lastPathComponent
        if endpoint == "team_radio" { return Data("[]".utf8) }
        guard let archive else { throw URLError(.unsupportedURL) }
        if endpoint == "sessions" { return try Data(contentsOf: archive.appendingPathComponent("sessions.json")) }
        let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        func number(_ key: String) -> Int? {
            query.first(where: { $0.name == key })?.value.flatMap(Int.init)
        }
        guard let session = number("session_key"), session > 0 else { throw URLError(.badURL) }
        let driver = number("driver_number").map { "-\($0)" } ?? ""
        let file = archive.appendingPathComponent("\(session)/\(endpoint)\(driver).json")
        return try Data(contentsOf: file, options: .mappedIfSafe)
    }
}

func makeDownloader(archive: URL?, cache: URL) -> RaceReplayDownloader {
    RaceSource.archive = archive
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [RaceSource.self]
    let session = URLSession(configuration: config)
    if archive != nil {
        // Archive input is immutable for this run. Never mix it with cached HTTP responses.
        return RaceReplayDownloader(client: OpenF1Client(session: session, requestSpacing: 0,
                                                         retryDelay: 0, cacheDirectory: nil))
    }
    // Retain OpenF1Client's production spacing, Retry-After handling and retries.
    return RaceReplayDownloader(client: OpenF1Client(session: session, cacheDirectory: cache))
}
