import Foundation

/// 2026 suppliers. OpenF1 sometimes uses longer team names than the bundled grid.
enum PowerUnit: UInt8, CaseIterable {
    case mercedes, ferrari, redBullFord, honda, audi

    static func supplier(for driver: Driver) -> Self? {
        let team = driver.team ?? Grid2026.drivers.first { $0.id == driver.id }?.team
        guard let team = team?.lowercased() else { return nil }
        if team.contains("racing bulls") || team.contains("red bull") { return .redBullFord }
        if team.contains("aston martin") { return .honda }
        if team.contains("audi") { return .audi }
        if ["ferrari", "haas", "cadillac"].contains(where: team.contains) { return .ferrari }
        if ["mercedes", "mclaren", "williams", "alpine"].contains(where: team.contains) { return .mercedes }
        return nil
    }

    /// Approximate RPM per km/h in gears 1...8, rounded from loaded Monza replay samples.
    /// Used for simulated shifts only. Customer gearboxes can differ from the works team's.
    var demoRatios: [Double] {
        switch self {
        case .mercedes:    [120, 89, 71, 60, 50.6, 44.7, 38.6, 34.4]
        case .ferrari:     [120, 92, 75, 63, 52.4, 45.2, 39.4, 34.9]
        case .redBullFord: [116, 96, 77, 64, 53.6, 46.0, 40.0, 35.7]
        case .honda:       [121, 88, 70, 58, 49.1, 43.1, 38.4, 34.7]
        case .audi:        [129, 96, 77, 63, 52.6, 45.1, 39.5, 35.1]
        }
    }

    /// The upper exhaust harmonics and broadband air noise vary substantially
    /// between onboard microphones. Keep the Honda note clear and the Audi bassy.
    var texture: (treble: Float, air: Float, rumble: Float) {
        switch self {
        case .mercedes:    (4.0, 0.65, 3.3)
        case .ferrari:     (7.5, 1.15, 6.0)
        case .redBullFord: (5.3, 1.05, 4.8)
        case .honda:       (3.4, 0.38, 2.8)
        case .audi:        (1.8, 0.45, 9.5)
        }
    }

    /// 2026 350 kW MGU-K electric whine, turbocharger wastegate character, and
    /// off-throttle engine-braking overrun crackle per manufacturer.
    var hybridCharacter: (mgukWhine: Float, turboWhistle: Float, overrunCrackle: Float) {
        switch self {
        case .mercedes:    (0.056, 0.044, 0.18)
        case .ferrari:     (0.048, 0.056, 0.32)
        case .redBullFord: (0.054, 0.062, 0.38)
        case .honda:       (0.046, 0.042, 0.34)
        case .audi:        (0.064, 0.050, 0.24)
        }
    }

    /// Exhaust collector formant frequency (Hz), resonance Q, airbox induction resonance (Hz),
    /// wastegate flutter intensity (2026 power units run without MGU-H), and recorded-loop tonal bias
    /// (positive favors screaming upper orders, negative favors deep low-end growl).
    var exhaustCharacter: (collectorHz: Float, collectorQ: Float, airboxHz: Float, wastegateFlutter: Float, tonalBias: Float) {
        switch self {
        case .mercedes:    (680, 1.55, 440, 0.42,  0.00)
        case .ferrari:     (860, 1.85, 510, 0.58,  0.14)
        case .redBullFord: (780, 1.75, 470, 0.72,  0.07)
        case .honda:       (720, 1.65, 460, 0.54,  0.02)
        case .audi:        (540, 1.50, 390, 0.48, -0.15)
        }
    }

    /// Relative harmonic amplitudes per four-stroke cycle. Shaped from low and high
    /// RPM regions of the onboard references in README, including microphone coloration.
    var harmonics: (low: [Double], high: [Double]) {
        switch self {
        case .mercedes:
            ([7, 26, 20, 17, 18, 36, 30, 19, 18, 14, 14, 9, 9, 7, 11, 7, 8, 11, 10, 8, 13, 13, 10, 11],
             [9, 17, 10, 45, 33, 25, 37, 6, 8, 10, 11, 7, 6, 9, 13, 17, 13, 14, 11, 15, 14, 8, 5, 5])
        case .ferrari:
            ([14, 22, 21, 30, 15, 24, 15, 11, 17, 10, 9, 9, 8, 9, 8, 10, 14, 13, 9, 8, 10, 10, 15, 12],
             [17, 12, 26, 37, 12, 22, 13, 11, 15, 12, 8, 14, 21, 11, 13, 14, 9, 13, 13, 10, 14, 14, 10, 9])
        case .redBullFord:
            ([6, 20, 32, 25, 17, 25, 14, 12, 14, 8, 10, 14, 9, 9, 11, 8, 11, 14, 11, 10, 14, 9, 10, 9],
             [6, 20, 21, 19, 14, 20, 15, 14, 25, 11, 13, 15, 13, 15, 34, 17, 15, 12, 10, 8, 10, 6, 8, 6])
        case .honda:
            ([10, 21, 14, 11, 10, 50, 13, 18, 15, 5, 3, 6, 2, 3, 3, 2, 2, 7, 4, 5, 6, 3, 3, 5],
             [7, 17, 12, 11, 9, 66, 7, 6, 6, 3, 2, 5, 2, 2, 3, 2, 9, 15, 6, 2, 2, 3, 4, 5])
        case .audi:
            ([25, 24, 32, 23, 14, 25, 15, 14, 24, 11, 10, 14, 9, 9, 10, 6, 6, 7, 5, 5, 6, 5, 5, 6],
             [27, 25, 35, 32, 10, 18, 17, 14, 45, 12, 9, 9, 5, 4, 9, 8, 6, 7, 4, 5, 12, 5, 4, 8])
        }
    }
}
