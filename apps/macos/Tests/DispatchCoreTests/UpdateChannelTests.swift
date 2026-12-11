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

    func testTheClosedV2BetaChannelFollowsPreview() {
        let store = defaults()
        store.set("v2", forKey: UpdateChannel.defaultsKey)
        XCTAssertEqual(UpdateChannel.current(defaults: store, buildDefault: "stable"), .preview)
        XCTAssertEqual(UpdateChannel.allCases, [.stable, .preview])
        XCTAssertNil(UpdateChannel(rawValue: "v2"))
    }

    func testOnlyPreviewAllowsTheTaggedChannel() {
        XCTAssertEqual(UpdateChannel.preview.sparkleChannels, ["preview"])
        XCTAssertEqual(UpdateChannel.stable.sparkleChannels, [])
    }
}
