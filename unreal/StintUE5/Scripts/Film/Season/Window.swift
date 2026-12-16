import AppKit
import ScreenCaptureKit
import AVFoundation
import Foundation

final class Recorder: NSObject, SCRecordingOutputDelegate, SCStreamOutput, @unchecked Sendable {
    private let finished = DispatchSemaphore(value: 0)
    private func waitForStop() { _ = finished.wait(timeout: .now() + 8) }
    func waitForFile() async {
        await Task.detached { [self] in waitForStop() }.value
    }
    var labels = ""
    func recordingOutputDidStartRecording(_ recordingOutput: SCRecordingOutput) { print("recording") }
    func recordingOutput(_ recordingOutput: SCRecordingOutput, didFailWithError error: any Error) {
        print("recording error",error); finished.signal()
    }
    func recordingOutputDidFinishRecording(_ recordingOutput: SCRecordingOutput) { finished.signal() }
    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, let array = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[SCStreamFrameInfo:Any]],
              let info = array.first, let raw = info[.status] as? Int, let status = SCFrameStatus(rawValue: raw) else {return}
        labels += "\(sample.presentationTimeStamp.seconds),\(status.rawValue)\n"
    }
}
@main struct Record {
    static func main() async throws {
        _ = NSApplication.shared
        let args = CommandLine.arguments
        let id = Int32(args[1])!
        let out = URL(fileURLWithPath:args[2])
        var target: SCWindow?
        // The bridge can appear before AppKit publishes its first window.
        for _ in 0..<80 {
            let source = try await SCShareableContent.excludingDesktopWindows(true,onScreenWindowsOnly:true)
            target = source.windows.first(where: {
                $0.owningApplication?.processID == id && $0.owningApplication?.applicationName == "Stint"
                    && $0.frame.width > 700 && $0.windowLayer == 0
            })
            if target != nil { break }
            try await Task.sleep(for:.milliseconds(200))
        }
        guard let window=target else {print("no Stint window"); exit(1)}
        let filter=SCContentFilter(desktopIndependentWindow: window)
        let conf=SCStreamConfiguration()
        conf.width = 1600
        conf.height = 2 * Int((800 * window.frame.height / window.frame.width).rounded())
        conf.ignoreShadowsSingleWindow = true
        conf.minimumFrameInterval=CMTime(value:1,timescale:60)
        conf.queueDepth=5
        conf.showsCursor=false
        conf.capturesAudio=true
        conf.captureMicrophone=false
        conf.sampleRate=48000
        conf.channelCount=2
        let device = SCStream(filter:filter,configuration:conf,delegate:nil)
        let options=SCRecordingOutputConfiguration()
        options.outputURL=out
        options.videoCodecType = .h264
        options.outputFileType = .mp4
        let recorder = Recorder()
        let output=SCRecordingOutput(configuration:options,delegate:recorder)
        try device.addRecordingOutput(output)
        try device.addStreamOutput(recorder,type:.screen,sampleHandlerQueue:DispatchQueue(label:"window"))
        try await device.startCapture()
        for _ in 0..<1800 {
            try await Task.sleep(for:.milliseconds(100))
            if FileManager.default.fileExists(atPath:out.appendingPathExtension("stop").path) { break }
        }
        try await device.stopCapture()
        await recorder.waitForFile()
        try recorder.labels.write(to:out.appendingPathExtension("csv"),atomically:true,encoding:.utf8)
        print(conf.width,conf.height,recorder.labels.split(separator:"\n").count)
    }
}
