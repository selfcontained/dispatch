import DispatchCore
import XCTest

final class UpdateChannelTests: XCTestCase {
    private func defaults() -> UserDefaults {
        let name = "UpdateChannelTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        addTeardownBlock { defaults.removePersistentDomain(forName: name) }
        return defaults
    }

    func testBuildDefaultAppliesUntilAChannelIsSaved() {
        let store = defaults()
        XCTAssertEqual(UpdateChannel.current(defaults: store, buildDefault: "preview"), .preview)
        XCTAssertEqual(UpdateChannel.current(defaults: store, buildDefault: nil), .stable)
        XCTAssertEqual(UpdateChannel.current(defaults: store, buildDefault: "nightly"), .stable)
        XCTAssertEqual(UpdateChannel.current(defaults: store, buildDefault: "stable"), .stable)
        UpdateChannel.preview.save(defaults: store)
        XCTAssertEqual(UpdateChannel.current(defaults: store, buildDefault: "stable"), .preview)
        UpdateChannel.stable.save(defaults: store)
        XCTAssertEqual(UpdateChannel.current(defaults: store, buildDefault: "preview"), .stable)
    }

    func testOnlyPreviewAllowsTheTaggedChannel() {
        XCTAssertEqual(UpdateChannel.v2.sparkleChannels, [])
        XCTAssertEqual(UpdateChannel.v2.feedURLString(v2Feed: "beta-feed"), "beta-feed")
        XCTAssertNil(UpdateChannel.preview.feedURLString(v2Feed: "beta-feed"))
        XCTAssertNil(UpdateChannel.stable.feedURLString(v2Feed: "beta-feed"))
        XCTAssertEqual(UpdateChannel.preview.sparkleChannels, ["preview"])
        XCTAssertEqual(UpdateChannel.stable.sparkleChannels, [])
    }
}
