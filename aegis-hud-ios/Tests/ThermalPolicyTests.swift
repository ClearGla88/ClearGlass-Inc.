import XCTest
@testable import AEGISHUD

final class ThermalPolicyTests: XCTestCase {
    func testThermalDegradation() {
        XCTAssertEqual(ThermalPolicy.fps(.nominal, lowPower: false), 60)
        XCTAssertEqual(ThermalPolicy.fps(.serious, lowPower: false), 30)
        XCTAssertEqual(ThermalPolicy.fps(.critical, lowPower: false), 30)
        XCTAssertEqual(ThermalPolicy.fps(.nominal, lowPower: true), 30)
    }
    func testBatteryWarning() {
        XCTAssertTrue(ThermalPolicy.batteryWarning(0.19))
        XCTAssertFalse(ThermalPolicy.batteryWarning(0.20))
        XCTAssertFalse(ThermalPolicy.batteryWarning(-1))
    }
}
