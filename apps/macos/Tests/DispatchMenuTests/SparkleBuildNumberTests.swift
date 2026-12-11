#if SPARKLE_UPDATES
import Foundation
import Sparkle
import XCTest

final class SparkleBuildNumberTests: XCTestCase {
    func testReleaseBuildOrderingWithTheActualSparkleComparator() {
        let comparator = SUStandardVersionComparator.default
        let builds = ["47545232204.1", "47595555601.1", "1000000000001.1",
                      "1047545232204.1", "1047545232204.2", "1047545232204.10",
                      "1047545232205.1"]
        for (older, newer) in zip(builds, builds.dropFirst()) {
            XCTAssertEqual(comparator.compareVersion(older, toVersion: newer), .orderedAscending, "\(older) < \(newer)")
            XCTAssertEqual(comparator.compareVersion(newer, toVersion: older), .orderedDescending)
        }
    }
}
#endif
