import Foundation

// Keep API requests and validation on Stint's own client. The bulk downloader
// has already split the historical windows into per-driver response files.
final class SessionIndex: URLProtocol {
    static let cache = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
    override class func canInit(with request: URLRequest) -> Bool { request.url?.host == "api.openf1.org" }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        guard let url = request.url, url.lastPathComponent == "sessions",
              let bytes = try? Data(contentsOf: Self.cache.appendingPathComponent("sessions.json")),
              let response = HTTPURLResponse(url:url,statusCode:200,httpVersion:nil,headerFields:nil) else {
            client?.urlProtocol(self, didFailWithError: URLError(.resourceUnavailable))
            return
        }
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: bytes)
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

@main struct BuildPacks {
    static func main() async throws {
        let folder = SessionIndex.cache
        let storage = ReplayStorage()
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [SessionIndex.self]
        for race in Season2026.races where !storage.savedCircuitIDs().contains(race.circuitID) {
            let id = race.circuitID
            let event = folder.appendingPathComponent(id)
            guard FileManager.default.fileExists(atPath: event.appendingPathComponent("ready").path) else { continue }
            let service = RaceReplayDownloader(client: OpenF1Client(session: URLSession(configuration: cfg),
                                    requestSpacing: 0, retryDelay: 0, cacheDirectory: event.appendingPathComponent("cache")))
            do {
                print("start", id, Date()); fflush(stdout)
                let item = try await service.downloadPack(race) { _, _ in }
                guard !storage.savedCircuitIDs().contains(id), item.saved.replay.recordings.count >= 10 else {
                    print("skipped",id,item.saved.replay.recordings.count)
                    continue
                }
                let pack = try storage.savePack(savedReplay: item.saved, rawReplay: item.raw, raceName: race.name,
                          extras: item.extras, audioFiles: item.audioFiles, rectificationSummary: item.rectificationSummary)
                print("saved",id,pack.replay.recordings.count,pack.replay.duration,item.audioFiles.count)
            } catch { print("error",id,error) }
            fflush(stdout)
        }
    }
}
