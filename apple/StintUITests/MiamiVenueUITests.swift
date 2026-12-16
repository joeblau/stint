import XCTest

final class MiamiVenueUITests: XCTestCase {
    @MainActor func testSwitchDriverAndCamerasWhilePaused() throws {
        let app = XCUIApplication()
        app.launchEnvironment["STINT_CIRCUIT"] = "miami"
        app.launchArguments = ["-hud-auto-hide", "NO", "-onboarding-completed", "YES"]
        app.launch()
        func press(_ button: String) throws {
            #if os(macOS)
            if app.state != .runningForeground { app.activate() }
            #endif
            let element = app.buttons[button]
            guard element.waitForExistence(timeout: 15) else { return XCTFail("Missing \(button)") }
            #if os(macOS)
            element.click()
            #else
            element.tap()
            #endif
        }
        try press("Pause replay")
        XCTAssertTrue(app.buttons["Play replay"].waitForExistence(timeout: 5))
        let paused = app.sliders["Replay position"].value as? String
        try press("miami-race-view")
        let chase = app.staticTexts.matching(NSPredicate(format: "label IN %@ OR value IN %@",
            ["Stint 3D  ·  Chase","Unreal Engine  ·  Chase"], ["Stint 3D  ·  Chase","Unreal Engine  ·  Chase"]))
        XCTAssertTrue(chase.firstMatch.waitForExistence(timeout: 40))
        try press("driver-LEC")
        for camera in ["Onboard","Trackside","Aerial","Rear quarter","Chase"] {
            try press("miami-camera")
            XCTAssertEqual(app.buttons["miami-camera"].value as? String,camera)
            XCTAssertEqual(app.sliders["Replay position"].value as? String,paused)
        }
        try press("miami-race-view")
        XCTAssertTrue(app.buttons["follow-toggle"].waitForExistence(timeout: 10))
        XCTAssertEqual(app.sliders["Replay position"].value as? String,paused)
        try press("Play replay")
        XCTAssertTrue(app.buttons["Pause replay"].exists)
    }
}
