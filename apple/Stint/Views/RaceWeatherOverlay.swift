import SwiftUI

/// Realistic, non-interactive atmospheric weather layer rendered above the race map.
///
/// Renders `EmptyView()` when there is no weather sample or conditions are dry and mild,
/// incurring zero CPU/GPU cost on clear tracks.
struct RaceWeatherOverlay: View {
    let weather: WeatherSample?
    let isDay: Bool
    var active: Bool = true
    var reduceMotion: Bool = false

    private static let referenceEpoch: TimeInterval = 750_000_000

    static func hasVisibleEffect(for weather: WeatherSample?, isDay: Bool) -> Bool {
        guard let weather else { return false }
        let rainfall = sanitizedRainfall(weather.rainfall)
        let humidity = sanitizedHumidity(weather.humidity)
        let trackTemp = sanitizedFinite(weather.trackTemperature)
        if rainfall > 0.01 { return true }
        if humidity >= 72 { return true }
        if trackTemp >= 43 && isDay { return true }
        return false
    }

    private static func requiresAnimation(for weather: WeatherSample) -> Bool {
        sanitizedRainfall(weather.rainfall) > 0.01 || sanitizedHumidity(weather.humidity) >= 72
    }

    var body: some View {
        if let sample = weather, Self.hasVisibleEffect(for: sample, isDay: isDay) {
            let shouldAnimate = Self.requiresAnimation(for: sample)
            TimelineView(.animation(minimumInterval: 1.0 / 30.0, paused: !active || reduceMotion || !shouldAnimate)) { timeline in
                Canvas { context, size in
                    Self.render(
                        in: &context,
                        size: size,
                        weather: sample,
                        isDay: isDay,
                        reduceMotion: reduceMotion,
                        elapsed: timeline.date.timeIntervalSinceReferenceDate - Self.referenceEpoch
                    )
                }
            }
            .ignoresSafeArea()
            .allowsHitTesting(false)
            .accessibilityHidden(true)
        } else {
            EmptyView()
        }
    }

    // MARK: - Canvas Rendering

    private static func render(
        in context: inout GraphicsContext,
        size: CGSize,
        weather: WeatherSample,
        isDay: Bool,
        reduceMotion: Bool,
        elapsed: Double
    ) {
        guard size.width > 1, size.height > 1 else { return }

        let rainfall = sanitizedRainfall(weather.rainfall)
        let humidity = sanitizedHumidity(weather.humidity)
        let trackTemp = sanitizedFinite(weather.trackTemperature)
        let windSpeed = max(0.0, sanitizedFinite(weather.windSpeed))
        let windDirection = sanitizedFinite(weather.windDirection)
        let animationTime = reduceMotion ? 0.0 : elapsed

        let isRaining = rainfall > 0.01
        let isOvercast = humidity >= 72 || isRaining

        if !isRaining && trackTemp >= 43 && isDay {
            drawHotTrackSunGlow(in: &context, size: size, trackTemperature: trackTemp)
        }

        if isOvercast {
            drawOvercastClouds(
                in: &context,
                size: size,
                rainfall: rainfall,
                humidity: humidity,
                windDirection: windDirection,
                windSpeed: windSpeed,
                isDay: isDay,
                elapsed: animationTime
            )
        }

        if isRaining {
            drawRainAtmosphere(in: &context, size: size, rainfall: rainfall, isDay: isDay)
            if reduceMotion {
                drawStaticRainVeil(
                    in: &context,
                    size: size,
                    rainfall: rainfall,
                    windDirection: windDirection,
                    windSpeed: windSpeed,
                    isDay: isDay
                )
            } else {
                drawRainLayers(
                    in: &context,
                    size: size,
                    rainfall: rainfall,
                    windDirection: windDirection,
                    windSpeed: windSpeed,
                    isDay: isDay,
                    elapsed: animationTime
                )
                if rainfall > 0.35 {
                    drawGroundSplashes(
                        in: &context,
                        size: size,
                        rainfall: rainfall,
                        isDay: isDay,
                        elapsed: animationTime
                    )
                }
            }
        }
    }

    // MARK: - Hot Dry Track Glow

    private static func drawHotTrackSunGlow(
        in context: inout GraphicsContext,
        size: CGSize,
        trackTemperature: Double
    ) {
        let heatCurve = min(1.0, max(0.0, (trackTemperature - 43.0) / 16.0))
        let strength = 0.42 + 0.58 * heatCurve

        let topBandRect = CGRect(x: 0, y: 0, width: size.width, height: size.height * 0.32)
        context.fill(
            Path(topBandRect),
            with: .linearGradient(
                Gradient(stops: [
                    .init(color: Color(red: 1.0, green: 0.77, blue: 0.44).opacity(0.11 * strength), location: 0.0),
                    .init(color: Color(red: 1.0, green: 0.68, blue: 0.32).opacity(0.045 * strength), location: 0.45),
                    .init(color: .clear, location: 1.0)
                ]),
                startPoint: CGPoint(x: size.width * 0.5, y: 0),
                endPoint: CGPoint(x: size.width * 0.5, y: topBandRect.height)
            )
        )

        let fullRect = CGRect(origin: .zero, size: size)
        let sunCenter = CGPoint(x: size.width * 0.5, y: -size.height * 0.08)
        let sunRadius = max(size.width, size.height) * 0.52
        context.fill(
            Path(fullRect),
            with: .radialGradient(
                Gradient(stops: [
                    .init(color: Color(red: 1.0, green: 0.87, blue: 0.62).opacity(0.13 * strength), location: 0.0),
                    .init(color: Color(red: 1.0, green: 0.74, blue: 0.40).opacity(0.05 * strength), location: 0.48),
                    .init(color: .clear, location: 1.0)
                ]),
                center: sunCenter,
                startRadius: 0,
                endRadius: sunRadius
            )
        )
    }

    // MARK: - Overcast Cloud Shadow Bands

    private static func drawOvercastClouds(
        in context: inout GraphicsContext,
        size: CGSize,
        rainfall: Double,
        humidity: Double,
        windDirection: Double,
        windSpeed: Double,
        isDay: Bool,
        elapsed: Double
    ) {
        let isRaining = rainfall > 0.01
        let humidityRamp = min(1.0, max(0.0, (humidity - 72.0) / 26.0))
        let cloudStrength: Double
        if isRaining {
            let rainRamp = min(1.0, (rainfall - 0.01) / 0.14)
            cloudStrength = max(0.35 + 0.65 * humidityRamp, (0.45 + 0.55 * rainfall) * rainRamp)
        } else {
            cloudStrength = 0.38 + 0.62 * humidityRamp
        }

        let fullRect = CGRect(origin: .zero, size: size)
        let baseTint = isDay
            ? Color(red: 0.18, green: 0.23, blue: 0.31)
            : Color(red: 0.04, green: 0.06, blue: 0.12)

        // Subtle dry overcast veil (rain applies its own richer atmospheric tint).
        if !isRaining {
            context.fill(
                Path(fullRect),
                with: .color(baseTint.opacity((isDay ? 0.055 : 0.08) * cloudStrength))
            )
            let horizonHeight = size.height * 0.34
            context.fill(
                Path(CGRect(x: 0, y: 0, width: size.width, height: horizonHeight)),
                with: .linearGradient(
                    Gradient(stops: [
                        .init(color: baseTint.opacity((isDay ? 0.09 : 0.12) * cloudStrength), location: 0.0),
                        .init(color: .clear, location: 1.0)
                    ]),
                    startPoint: CGPoint(x: size.width * 0.5, y: 0),
                    endPoint: CGPoint(x: size.width * 0.5, y: horizonHeight)
                )
            )
        }

        // Wind blows toward (windDirection + 180°). On a north-up map: +x = East, +y = South.
        let windRad = windDirection * .pi / 180.0
        var driftDirX = -sin(windRad)
        var driftDirY = cos(windRad)
        let dirLen = hypot(driftDirX, driftDirY)
        if dirLen > 0.001 {
            driftDirX /= dirLen
            driftDirY /= dirLen
        } else {
            driftDirX = 0.85
            driftDirY = 0.52
        }

        let baseDriftSpeed = 6.0 + min(windSpeed, 16.0) * 0.95
        let diagonal = hypot(size.width, size.height)
        let pad = diagonal * 0.42
        let spanX = size.width + pad * 2.0
        let spanY = size.height + pad * 2.0
        let unitCircle = Path(ellipseIn: CGRect(x: -1, y: -1, width: 2, height: 2))
        let cloudColor = isDay
            ? Color(red: 0.12, green: 0.17, blue: 0.25)
            : Color(red: 0.02, green: 0.04, blue: 0.09)
        let baseAngle = atan2(driftDirY, driftDirX)

        for band in 0..<6 {
            let seed = UInt64(band) &* 0x517C_C1B7_2722_0A95 &+ 0xA02B_D451
            let x0 = hashUnit(seed ^ 0x11) * spanX
            let y0 = hashUnit(seed ^ 0x22) * spanY
            let speedMul = 0.65 + 0.70 * hashUnit(seed ^ 0x33)
            let radiusX = diagonal * (0.24 + 0.18 * hashUnit(seed ^ 0x44))
            let radiusY = radiusX * (0.34 + 0.18 * hashUnit(seed ^ 0x55))
            let angleOffset = (hashUnit(seed ^ 0x66) - 0.5) * 0.32
            let weight = 0.68 + 0.32 * hashUnit(seed ^ 0x77)

            let cx = positiveModulo(x0 + driftDirX * baseDriftSpeed * speedMul * elapsed, spanX) - pad
            let cy = positiveModulo(y0 + driftDirY * baseDriftSpeed * speedMul * elapsed, spanY) - pad
            let peakOpacity = (isDay ? 0.105 : 0.135) * cloudStrength * weight

            var bandContext = context
            bandContext.translateBy(x: cx, y: cy)
            bandContext.rotate(by: .radians(baseAngle + angleOffset))
            bandContext.scaleBy(x: radiusX, y: radiusY)
            bandContext.fill(
                unitCircle,
                with: .radialGradient(
                    Gradient(stops: [
                        .init(color: cloudColor.opacity(peakOpacity), location: 0.0),
                        .init(color: cloudColor.opacity(peakOpacity * 0.62), location: 0.40),
                        .init(color: cloudColor.opacity(peakOpacity * 0.18), location: 0.74),
                        .init(color: .clear, location: 1.0)
                    ]),
                    center: .zero,
                    startRadius: 0,
                    endRadius: 1
                )
            )
        }
    }

    // MARK: - Rain Atmosphere & Reduce-Motion Veil

    private static func drawRainAtmosphere(
        in context: inout GraphicsContext,
        size: CGSize,
        rainfall: Double,
        isDay: Bool
    ) {
        let fadeIn = min(1.0, max(0.0, (rainfall - 0.01) / 0.14))
        let intensity = pow(rainfall, 0.78) * fadeIn
        let fullRect = CGRect(origin: .zero, size: size)

        // Cool overcast wash.
        let overcastWash = isDay
            ? Color(red: 0.14, green: 0.20, blue: 0.29).opacity((0.085 + 0.145 * intensity) * fadeIn)
            : Color(red: 0.04, green: 0.08, blue: 0.15).opacity((0.10 + 0.14 * intensity) * fadeIn)
        context.fill(Path(fullRect), with: .color(overcastWash))

        // Upper atmospheric rain mist horizon.
        let mistHeight = size.height * 0.34
        let mistColor = isDay
            ? Color(red: 0.62, green: 0.70, blue: 0.80)
            : Color(red: 0.14, green: 0.22, blue: 0.34)
        context.fill(
            Path(CGRect(x: 0, y: 0, width: size.width, height: mistHeight)),
            with: .linearGradient(
                Gradient(stops: [
                    .init(color: mistColor.opacity((isDay ? 0.15 : 0.18) * (0.4 + 0.6 * intensity) * fadeIn), location: 0.0),
                    .init(color: mistColor.opacity((isDay ? 0.05 : 0.06) * intensity * fadeIn), location: 0.52),
                    .init(color: .clear, location: 1.0)
                ]),
                startPoint: CGPoint(x: size.width * 0.5, y: 0),
                endPoint: CGPoint(x: size.width * 0.5, y: mistHeight)
            )
        )

        // Subtle wet vignette around screen edges.
        let vignetteColor = isDay
            ? Color(red: 0.10, green: 0.15, blue: 0.24)
            : Color(red: 0.01, green: 0.03, blue: 0.08)
        let edgeOpacity = (isDay ? 0.19 : 0.30) * (0.42 + 0.58 * intensity) * fadeIn
        let center = CGPoint(x: size.width * 0.5, y: size.height * 0.48)
        let innerRadius = min(size.width, size.height) * 0.30
        let outerRadius = hypot(size.width, size.height) * 0.62
        context.fill(
            Path(fullRect),
            with: .radialGradient(
                Gradient(stops: [
                    .init(color: .clear, location: 0.0),
                    .init(color: vignetteColor.opacity(edgeOpacity * 0.28), location: 0.62),
                    .init(color: vignetteColor.opacity(edgeOpacity), location: 1.0)
                ]),
                center: center,
                startRadius: innerRadius,
                endRadius: outerRadius
            )
        )
    }

    private static func drawStaticRainVeil(
        in context: inout GraphicsContext,
        size: CGSize,
        rainfall: Double,
        windDirection: Double,
        windSpeed: Double,
        isDay: Bool
    ) {
        let fadeIn = min(1.0, max(0.0, (rainfall - 0.01) / 0.14))
        let strength = (0.45 + 0.55 * rainfall) * fadeIn
        let slant = rainSlantAngle(windDirection: windDirection, windSpeed: windSpeed)
        let diagonal = hypot(size.width, size.height)
        let unitCircle = Path(ellipseIn: CGRect(x: -1, y: -1, width: 2, height: 2))
        let veilColor = isDay
            ? Color(red: 0.78, green: 0.85, blue: 0.93)
            : Color(red: 0.56, green: 0.69, blue: 0.86)

        // Soft static rain-curtain mist bands (zero streak motion).
        for index in 0..<5 {
            let seed = UInt64(index) &* 0x9E37_79B9_7F4A_7C15 &+ 0xC4D2
            let cx = size.width * (0.12 + 0.76 * (Double(index) / 4.0) + (hashUnit(seed ^ 1) - 0.5) * 0.10)
            let cy = size.height * (0.28 + 0.44 * hashUnit(seed ^ 2))
            let rx = diagonal * (0.09 + 0.05 * hashUnit(seed ^ 3))
            let ry = diagonal * (0.34 + 0.14 * hashUnit(seed ^ 4))
            let peak = (isDay ? 0.085 : 0.095) * strength

            var veilContext = context
            veilContext.translateBy(x: cx, y: cy)
            veilContext.rotate(by: .radians(-slant))
            veilContext.scaleBy(x: rx, y: ry)
            veilContext.fill(
                unitCircle,
                with: .radialGradient(
                    Gradient(stops: [
                        .init(color: veilColor.opacity(peak), location: 0.0),
                        .init(color: veilColor.opacity(peak * 0.45), location: 0.50),
                        .init(color: .clear, location: 1.0)
                    ]),
                    center: .zero,
                    startRadius: 0,
                    endRadius: 1
                )
            )
        }
    }

    // MARK: - Multi-Layer Parallax Raindrops

    private struct RainLayerSpec {
        let seedSalt: UInt64
        let minCount: Double
        let maxCount: Double
        let minLength: Double
        let maxLength: Double
        let minSpeed: Double
        let maxSpeed: Double
        let lineWidth: CGFloat
        let dimOpacity: Double
        let brightOpacity: Double
        let isForeground: Bool
    }

    private static func drawRainLayers(
        in context: inout GraphicsContext,
        size: CGSize,
        rainfall: Double,
        windDirection: Double,
        windSpeed: Double,
        isDay: Bool,
        elapsed: Double
    ) {
        let fadeIn = min(1.0, max(0.0, (rainfall - 0.01) / 0.14))
        let rainCurve = pow(rainfall, 0.72)
        let areaScale = min(1.45, max(0.55, sqrt((size.width * size.height) / (1280.0 * 800.0))))
        let slant = rainSlantAngle(windDirection: windDirection, windSpeed: windSpeed)
        let sinSlant = sin(slant)
        let cosSlant = cos(slant)
        let windBoost = 1.0 + 0.28 * min(1.0, windSpeed / 14.0)

        let bgSpec = RainLayerSpec(
            seedSalt: 0x10A1_3B55_89C3_7711,
            minCount: 55,
            maxCount: 240,
            minLength: 10,
            maxLength: 20,
            minSpeed: 410,
            maxSpeed: 620,
            lineWidth: 0.55,
            dimOpacity: isDay ? 0.12 : 0.10,
            brightOpacity: isDay ? 0.19 : 0.18,
            isForeground: false
        )
        let midSpec = RainLayerSpec(
            seedSalt: 0x44F7_92D1_30E5_61A3,
            minCount: 38,
            maxCount: 175,
            minLength: 18,
            maxLength: 34,
            minSpeed: 700,
            maxSpeed: 1060,
            lineWidth: 0.80,
            dimOpacity: isDay ? 0.16 : 0.15,
            brightOpacity: isDay ? 0.27 : 0.27,
            isForeground: false
        )
        let fgSpec = RainLayerSpec(
            seedSalt: 0x8B29_6E03_D7A1_15C9,
            minCount: 18,
            maxCount: 84,
            minLength: 28,
            maxLength: 52,
            minSpeed: 1080,
            maxSpeed: 1580,
            lineWidth: 1.05 + CGFloat(0.18 * rainCurve),
            dimOpacity: isDay ? 0.18 : 0.18,
            brightOpacity: isDay ? 0.34 : 0.38,
            isForeground: true
        )

        drawRainLayer(
            in: &context,
            size: size,
            spec: bgSpec,
            rainCurve: rainCurve,
            fadeIn: fadeIn,
            areaScale: areaScale,
            sinSlant: sinSlant,
            cosSlant: cosSlant,
            windBoost: windBoost,
            isDay: isDay,
            elapsed: elapsed
        )
        drawRainLayer(
            in: &context,
            size: size,
            spec: midSpec,
            rainCurve: rainCurve,
            fadeIn: fadeIn,
            areaScale: areaScale,
            sinSlant: sinSlant,
            cosSlant: cosSlant,
            windBoost: windBoost,
            isDay: isDay,
            elapsed: elapsed
        )
        drawRainLayer(
            in: &context,
            size: size,
            spec: fgSpec,
            rainCurve: rainCurve,
            fadeIn: fadeIn,
            areaScale: areaScale,
            sinSlant: sinSlant,
            cosSlant: cosSlant,
            windBoost: windBoost,
            isDay: isDay,
            elapsed: elapsed
        )
    }

    private static func drawRainLayer(
        in context: inout GraphicsContext,
        size: CGSize,
        spec: RainLayerSpec,
        rainCurve: Double,
        fadeIn: Double,
        areaScale: Double,
        sinSlant: Double,
        cosSlant: Double,
        windBoost: Double,
        isDay: Bool,
        elapsed: Double
    ) {
        let count = Int(((spec.minCount + (spec.maxCount - spec.minCount) * rainCurve) * areaScale).rounded())
        guard count > 0 else { return }

        let baseLength = spec.minLength + (spec.maxLength - spec.minLength) * rainCurve
        let baseSpeed = (spec.minSpeed + (spec.maxSpeed - spec.minSpeed) * rainCurve) * windBoost
        let padX = max(64.0, abs(sinSlant) * baseLength * 2.0 + 48.0)
        let padY = baseLength * 1.8 + 32.0
        let spanX = size.width + padX * 2.0
        let spanY = size.height + padY * 2.0

        var dimPath = Path()
        var brightPath = Path()

        for index in 0..<count {
            let seed = spec.seedSalt ^ (UInt64(index) &* 0x9E37_79B9_7F4A_7C15)
            let x0 = hashUnit(seed ^ 0x01) * spanX
            let y0 = hashUnit(seed ^ 0x02) * spanY
            let speedMul = 0.80 + 0.40 * hashUnit(seed ^ 0x03)
            let lengthMul = 0.72 + 0.56 * hashUnit(seed ^ 0x04)
            let brightness = hashUnit(seed ^ 0x05)

            let speed = baseSpeed * speedMul
            let length = baseLength * lengthMul
            let x = positiveModulo(x0 + sinSlant * speed * elapsed, spanX) - padX
            let y = positiveModulo(y0 + cosSlant * speed * elapsed, spanY) - padY
            let endX = x + sinSlant * length
            let endY = y + cosSlant * length

            if max(x, endX) < -4 || min(x, endX) > size.width + 4
                || max(y, endY) < -4 || min(y, endY) > size.height + 4
            {
                continue
            }

            let start = CGPoint(x: x, y: y)
            let end = CGPoint(x: endX, y: endY)
            if spec.isForeground {
                // Soft trailing streak + brighter leading tip for natural motion blur.
                let tipX = x + sinSlant * (length * 0.58)
                let tipY = y + cosSlant * (length * 0.58)
                dimPath.move(to: start)
                dimPath.addLine(to: end)
                if brightness > 0.35 {
                    brightPath.move(to: CGPoint(x: tipX, y: tipY))
                    brightPath.addLine(to: end)
                }
            } else if brightness > 0.52 {
                brightPath.move(to: start)
                brightPath.addLine(to: end)
            } else {
                dimPath.move(to: start)
                dimPath.addLine(to: end)
            }
        }

        let intensityScale = (0.62 + 0.38 * rainCurve) * fadeIn
        let strokeStyle = StrokeStyle(lineWidth: spec.lineWidth, lineCap: .round)

        // On light day maps, cool slate-blue shadows paired with pale silver-white glints
        // keep streaks naturally legible over both standard map streets and satellite imagery.
        let dimColor: Color
        let brightColor: Color
        if isDay {
            dimColor = spec.isForeground
                ? Color(red: 0.44, green: 0.55, blue: 0.68)
                : Color(red: 0.48, green: 0.59, blue: 0.72)
            brightColor = spec.isForeground
                ? Color(red: 0.94, green: 0.97, blue: 1.0)
                : Color(red: 0.84, green: 0.90, blue: 0.97)
        } else {
            dimColor = Color(red: 0.62, green: 0.75, blue: 0.92)
            brightColor = spec.isForeground
                ? Color(red: 0.86, green: 0.93, blue: 1.0)
                : Color(red: 0.76, green: 0.86, blue: 0.98)
        }

        if !dimPath.isEmpty {
            context.stroke(dimPath, with: .color(dimColor.opacity(spec.dimOpacity * intensityScale)), style: strokeStyle)
        }
        if !brightPath.isEmpty {
            context.stroke(brightPath, with: .color(brightColor.opacity(spec.brightOpacity * intensityScale)), style: strokeStyle)
        }
    }

    // MARK: - Ground Splash Ripples

    private static func drawGroundSplashes(
        in context: inout GraphicsContext,
        size: CGSize,
        rainfall: Double,
        isDay: Bool,
        elapsed: Double
    ) {
        let splashIntensity = min(1.0, max(0.0, (rainfall - 0.35) / 0.65))
        guard splashIntensity > 0.001 else { return }

        let areaScale = min(1.4, max(0.6, sqrt((size.width * size.height) / (1280.0 * 800.0))))
        let count = Int(((12.0 + 30.0 * splashIntensity) * areaScale).rounded())
        guard count > 0 else { return }

        var bucket0 = Path()
        var bucket1 = Path()
        var bucket2 = Path()
        var bucket3 = Path()
        var glintPath = Path()

        for index in 0..<count {
            let baseSeed = 0x73D2_4F19_B86E_0C41 ^ (UInt64(index) &* 0x517C_C1B7_2722_0A95)
            let period = 0.46 + 0.44 * hashUnit(baseSeed ^ 0x101)
            let offset = hashUnit(baseSeed ^ 0x202) * period
            let phaseCycles = (elapsed + offset) / period
            let cycleFloat = floor(phaseCycles)
            let life = phaseCycles - cycleFloat

            // Re-seed location every cycle so splashes pop across the wet surface naturally.
            let spawnSeed = baseSeed ^ (cycleFloat.bitPattern &* 0x9E37_79B9_7F4A_7C15)
            let x = (0.04 + 0.92 * hashUnit(spawnSeed ^ 0x303)) * size.width
            let yNorm = 0.42 + 0.55 * pow(hashUnit(spawnSeed ^ 0x404), 0.80)
            let y = yNorm * size.height

            let depthScale = 0.68 + 0.52 * ((yNorm - 0.42) / 0.55)
            let eased = 1.0 - pow(1.0 - life, 2.0)
            let radiusX = (2.2 + (8.5 + 3.5 * splashIntensity) * eased) * depthScale
            let radiusY = radiusX * 0.34
            let rect = CGRect(x: x - radiusX, y: y - radiusY, width: radiusX * 2.0, height: radiusY * 2.0)

            let alphaFactor: Double
            if life < 0.14 {
                alphaFactor = life / 0.14
            } else {
                alphaFactor = pow(1.0 - (life - 0.14) / 0.86, 1.55)
            }

            if alphaFactor >= 0.72 {
                bucket3.addEllipse(in: rect)
            } else if alphaFactor >= 0.44 {
                bucket2.addEllipse(in: rect)
            } else if alphaFactor >= 0.20 {
                bucket1.addEllipse(in: rect)
            } else if alphaFactor > 0.04 {
                bucket0.addEllipse(in: rect)
            }

            // Crisp micro droplet bounce right on impact.
            if life < 0.22 {
                let crownR = 1.1 * depthScale
                glintPath.addEllipse(
                    in: CGRect(
                        x: x - crownR,
                        y: y - crownR - 2.2 * (life / 0.22) * depthScale,
                        width: crownR * 2.0,
                        height: crownR * 2.0
                    )
                )
            }
        }

        let rippleColor = isDay
            ? Color(red: 0.72, green: 0.82, blue: 0.94)
            : Color(red: 0.68, green: 0.82, blue: 0.98)
        let peakOpacity = (isDay ? 0.22 : 0.25) * (0.45 + 0.55 * splashIntensity)
        let strokeStyle = StrokeStyle(lineWidth: 0.75)

        if !bucket0.isEmpty {
            context.stroke(bucket0, with: .color(rippleColor.opacity(peakOpacity * 0.22)), style: strokeStyle)
        }
        if !bucket1.isEmpty {
            context.stroke(bucket1, with: .color(rippleColor.opacity(peakOpacity * 0.46)), style: strokeStyle)
        }
        if !bucket2.isEmpty {
            context.stroke(bucket2, with: .color(rippleColor.opacity(peakOpacity * 0.74)), style: strokeStyle)
        }
        if !bucket3.isEmpty {
            context.stroke(bucket3, with: .color(rippleColor.opacity(peakOpacity)), style: strokeStyle)
        }
        if !glintPath.isEmpty {
            context.fill(glintPath, with: .color(rippleColor.opacity(peakOpacity * 0.85)))
        }
    }

    // MARK: - Deterministic Math Helpers (Zero Allocation)

    private static func rainSlantAngle(windDirection: Double, windSpeed: Double) -> Double {
        let windRad = windDirection * .pi / 180.0
        // Primary lateral component from wind bearing plus subtle foreshortening for N/S winds.
        let lateral = max(-1.0, min(1.0, -sin(windRad) - 0.30 * cos(windRad)))
        let windFactor = min(1.0, max(0.0, windSpeed / 15.0))
        return lateral * windFactor * 0.42
    }

    @inline(__always)
    private static func hashUnit(_ seed: UInt64) -> Double {
        var x = seed &+ 0x9E37_79B9_7F4A_7C15
        x = (x ^ (x >> 30)) &* 0xBF58_476D_1CE4_E5B9
        x = (x ^ (x >> 27)) &* 0x94D0_49BB_1331_11EB
        x = x ^ (x >> 31)
        return Double(x >> 11) * (1.0 / Double(1 << 53))
    }

    @inline(__always)
    private static func positiveModulo(_ value: Double, _ modulus: Double) -> Double {
        guard modulus > 0 else { return 0 }
        let remainder = value.truncatingRemainder(dividingBy: modulus)
        return remainder < 0 ? remainder + modulus : remainder
    }

    @inline(__always)
    private static func sanitizedRainfall(_ value: Double) -> Double {
        value.isFinite ? min(1.0, max(0.0, value)) : 0.0
    }

    @inline(__always)
    private static func sanitizedHumidity(_ value: Double) -> Double {
        value.isFinite ? min(100.0, max(0.0, value)) : 0.0
    }

    @inline(__always)
    private static func sanitizedFinite(_ value: Double) -> Double {
        value.isFinite ? value : 0.0
    }
}

// MARK: - Weather Popover

/// Apple-native Liquid Glass popover displaying live track weather telemetry and overlay preview overrides.
struct WeatherPopover: View {
    let weather: WeatherSample?
    let packWeatherAvailable: Bool
    @Binding var override: WeatherOverride
    let isDay: Bool

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            header
            conditionSummary
            metricsGrid
            Divider().opacity(0.6)
            overlaySelector
        }
        .padding(20)
        .frame(width: 280)
        .accessibilityIdentifier("weather-popover")
    }

    // MARK: - Header

    private var header: some View {
        HStack(alignment: .center, spacing: 8) {
            Text("Track Weather")
                .font(.headline)
            Spacer(minLength: 4)
            Text(badgeTitle)
                .font(.system(size: 9, weight: .bold))
                .tracking(0.8)
                .foregroundStyle(badgeForeground)
                .padding(.horizontal, 7)
                .padding(.vertical, 3)
                .background(badgeBackground, in: Capsule())
                .accessibilityIdentifier("weather-source-badge")
        }
    }

    private var badgeTitle: String {
        Self.badgeTitle(packWeatherAvailable: packWeatherAvailable, override: override)
    }

    static func badgeTitle(packWeatherAvailable: Bool, override: WeatherOverride) -> String {
        if override != .auto { return "PREVIEW" }
        return packWeatherAvailable ? "RACE PACK" : "SIMULATED"
    }

    private var badgeForeground: Color {
        if override != .auto {
            return colorScheme == .dark ? Color.orange : Color(red: 0.72, green: 0.34, blue: 0.0)
        }
        return packWeatherAvailable ? StintPalette.white : Color.secondary
    }

    private var badgeBackground: Color {
        if override != .auto {
            return Color.orange.opacity(colorScheme == .dark ? 0.22 : 0.16)
        }
        return packWeatherAvailable ? Color(hex: "#1E9E5A") : Color.primary.opacity(0.10)
    }

    // MARK: - Condition Summary

    private var conditionSummary: some View {
        let info = Self.conditionInfo(for: weather, override: override, isDay: isDay)
        return HStack(spacing: 12) {
            Image(systemName: info.symbol)
                .font(.system(size: 24, weight: .medium))
                .symbolRenderingMode(.hierarchical)
                .foregroundStyle(info.tint(for: colorScheme))
                .frame(width: 34, height: 34)
                .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 10))
                .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 2) {
                Text(info.label)
                    .font(.system(size: 14, weight: .semibold))
                Text(info.detail)
                    .font(.system(size: 11))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            Spacer(minLength: 0)
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("weather-condition-summary")
    }

    // MARK: - 2×2 Metrics Grid

    private var metricsGrid: some View {
        let trackHot = isTrackHot
        let hotAccent = colorScheme == .dark
            ? Color(red: 1.0, green: 0.62, blue: 0.22)
            : Color(red: 0.80, green: 0.36, blue: 0.0)

        return Grid(horizontalSpacing: 8, verticalSpacing: 8) {
            GridRow {
                metricCard(
                    title: "TRACK",
                    symbol: "thermometer.sun.fill",
                    accent: trackHot ? hotAccent : nil
                ) {
                    Text(temperatureText(weather?.trackTemperature))
                        .font(.system(size: 16, weight: .semibold, design: .monospaced))
                        .foregroundStyle(trackHot ? hotAccent : Color.primary)
                    Text(trackHot ? "Hot surface" : "Asphalt")
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(trackHot ? hotAccent.opacity(0.85) : Color.secondary)
                }

                metricCard(
                    title: "AIR",
                    symbol: "thermometer.medium",
                    accent: nil
                ) {
                    Text(temperatureText(weather?.airTemperature))
                        .font(.system(size: 16, weight: .semibold, design: .monospaced))
                    Text("Ambient")
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(.secondary)
                }
            }

            GridRow {
                metricCard(
                    title: "HUMIDITY",
                    symbol: "humidity.fill",
                    accent: nil
                ) {
                    Text(humidityText(weather?.humidity))
                        .font(.system(size: 16, weight: .semibold, design: .monospaced))
                    Text(pressureText(weather?.pressure))
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(.secondary)
                }

                metricCard(
                    title: "WIND",
                    symbol: "wind",
                    accent: nil
                ) {
                    HStack(alignment: .center, spacing: 5) {
                        Text(windSpeedText(weather?.windSpeed))
                            .font(.system(size: 15, weight: .semibold, design: .monospaced))
                            .lineLimit(1)
                            .minimumScaleFactor(0.85)
                        if let sample = weather, sample.windDirection.isFinite {
                            Image(systemName: "location.north.fill")
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(.secondary)
                                .rotationEffect(.degrees(sample.windDirection))
                                .accessibilityHidden(true)
                        }
                    }
                    Text(windBearingText(weather?.windDirection))
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(.secondary)
                }
            }
        }
    }

    private func metricCard<Content: View>(
        title: String,
        symbol: String,
        accent: Color?,
        @ViewBuilder content: () -> Content
    ) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 4) {
                Image(systemName: symbol)
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(accent ?? Color.secondary)
                Text(title)
                    .font(.system(size: 9, weight: .bold))
                    .tracking(0.8)
                    .foregroundStyle(accent ?? Color.secondary)
            }
            VStack(alignment: .leading, spacing: 2) {
                content()
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 10)
        .padding(.vertical, 9)
        .background(
            (accent?.opacity(colorScheme == .dark ? 0.14 : 0.10) ?? Color.primary.opacity(0.06)),
            in: RoundedRectangle(cornerRadius: 11)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 11)
                .strokeBorder(
                    accent?.opacity(colorScheme == .dark ? 0.34 : 0.28) ?? Color.primary.opacity(0.08),
                    lineWidth: 1
                )
        )
        .accessibilityElement(children: .combine)
    }

    // MARK: - Overlay Override Selector

    private var overlaySelector: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Overlay")
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(.secondary)

            VStack(spacing: 2) {
                ForEach(WeatherOverride.allCases) { option in
                    let isSelected = override == option
                    Button {
                        override = option
                    } label: {
                        HStack(spacing: 10) {
                            Image(systemName: option.symbol)
                                .font(.system(size: 13, weight: .medium))
                                .foregroundStyle(isSelected ? StintPalette.red : Color.secondary)
                                .frame(width: 18)
                            Text(option.rawValue)
                                .font(.system(size: 13, weight: isSelected ? .semibold : .regular))
                                .foregroundStyle(.primary)
                            Spacer(minLength: 4)
                            if option == .auto && !packWeatherAvailable {
                                Text("No feed")
                                    .font(.system(size: 10))
                                    .foregroundStyle(.secondary)
                            }
                            if isSelected {
                                Image(systemName: "checkmark")
                                    .font(.system(size: 11, weight: .semibold))
                                    .foregroundStyle(.primary)
                            }
                        }
                        .padding(.horizontal, 9)
                        .padding(.vertical, 6)
                        .background(
                            Color.primary.opacity(isSelected ? 0.12 : 0),
                            in: RoundedRectangle(cornerRadius: 8)
                        )
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("weather-override-\(option.rawValue.lowercased().replacingOccurrences(of: " ", with: "-"))")
                    .accessibilityAddTraits(isSelected ? .isSelected : [])
                }
            }

            if override == .auto && !packWeatherAvailable {
                Text("No weather feed in this replay. Choose a condition above to preview.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .padding(.top, 2)
            }
        }
    }

    // MARK: - Condition & Formatting Helpers

    private var isTrackHot: Bool {
        guard let temp = weather?.trackTemperature, temp.isFinite else { return false }
        return temp >= 43
    }

    struct ConditionInfo {
        let symbol: String
        let label: String
        let detail: String
        let tone: ConditionTone

        enum ConditionTone {
            case rain
            case overcast
            case hot
            case clearDay
            case clearNight
            case unavailable
        }

        func tint(for colorScheme: ColorScheme) -> Color {
            switch tone {
            case .rain:
                return Color(hex: "#3A8DFF")
            case .overcast:
                return colorScheme == .dark ? StintPalette.pitGray : Color(red: 0.42, green: 0.46, blue: 0.52)
            case .hot:
                return colorScheme == .dark ? Color.orange : Color(red: 0.84, green: 0.40, blue: 0.0)
            case .clearDay:
                return colorScheme == .dark ? Color(red: 1.0, green: 0.80, blue: 0.24) : Color(red: 0.86, green: 0.56, blue: 0.0)
            case .clearNight:
                return colorScheme == .dark ? Color(red: 0.64, green: 0.76, blue: 1.0) : Color(red: 0.28, green: 0.38, blue: 0.66)
            case .unavailable:
                return .secondary
            }
        }
    }

    static func conditionSymbol(
        for weather: WeatherSample?,
        override: WeatherOverride = .auto,
        isDay: Bool
    ) -> String {
        conditionInfo(for: weather, override: override, isDay: isDay).symbol
    }

    private static func conditionInfo(
        for weather: WeatherSample?,
        override: WeatherOverride,
        isDay: Bool
    ) -> ConditionInfo {
        guard let weather else {
            return ConditionInfo(
                symbol: isDay ? "sun.max.fill" : "moon.stars.fill",
                label: "Dry Track",
                detail: "No weather telemetry",
                tone: .unavailable
            )
        }

        let rainfall = weather.rainfall.isFinite ? min(1.0, max(0.0, weather.rainfall)) : 0.0
        let humidity = weather.humidity.isFinite ? min(100.0, max(0.0, weather.humidity)) : 0.0
        let trackTemp = weather.trackTemperature.isFinite ? weather.trackTemperature : 0.0

        if rainfall >= 0.70 {
            return ConditionInfo(
                symbol: "cloud.heavyrain.fill",
                label: "Heavy Rain",
                detail: "Wet track · \(Int((rainfall * 100).rounded()))% intensity",
                tone: .rain
            )
        }
        if rainfall > 0.01 {
            let intensityPercent = max(1, Int((rainfall * 100).rounded()))
            return ConditionInfo(
                symbol: "cloud.rain.fill",
                label: rainfall < 0.35 ? "Light Rain" : "Rain",
                detail: "Damp track · \(intensityPercent)% intensity",
                tone: .rain
            )
        }
        if humidity >= 72 || override == .overcast {
            return ConditionInfo(
                symbol: "cloud.fill",
                label: "Overcast",
                detail: "Cloud cover · Dry track",
                tone: .overcast
            )
        }
        if trackTemp >= 43 && isDay {
            return ConditionInfo(
                symbol: "sun.max.fill",
                label: "Hot & Clear",
                detail: "High track temperature",
                tone: .hot
            )
        }
        if isDay {
            return ConditionInfo(
                symbol: "sun.max.fill",
                label: "Clear",
                detail: "Dry track conditions",
                tone: .clearDay
            )
        }
        return ConditionInfo(
            symbol: "moon.stars.fill",
            label: "Clear Night",
            detail: "Dry night conditions",
            tone: .clearNight
        )
    }

    private func temperatureText(_ value: Double?) -> String {
        guard let value, value.isFinite else { return "—" }
        return String(format: "%.1f°C", value)
    }

    private func humidityText(_ value: Double?) -> String {
        guard let value, value.isFinite else { return "—" }
        return "\(Int(min(100, max(0, value)).rounded()))%"
    }

    private func pressureText(_ value: Double?) -> String {
        guard let value, value.isFinite else { return "— hPa" }
        return "\(Int(value.rounded())) hPa"
    }

    private func windSpeedText(_ value: Double?) -> String {
        guard let value, value.isFinite else { return "—" }
        return String(format: "%.1f m/s", max(0, value))
    }

    private func windBearingText(_ degrees: Double?) -> String {
        guard let degrees, degrees.isFinite else { return "No bearing" }
        let normalized = ((degrees.truncatingRemainder(dividingBy: 360)) + 360)
            .truncatingRemainder(dividingBy: 360)
        return "\(Self.cardinalDirection(for: normalized)) · \(Int(normalized.rounded()) % 360)°"
    }

    private static func cardinalDirection(for degrees: Double) -> String {
        let index = Int((degrees + 22.5) / 45.0) & 7
        switch index {
        case 0: return "N"
        case 1: return "NE"
        case 2: return "E"
        case 3: return "SE"
        case 4: return "S"
        case 5: return "SW"
        case 6: return "W"
        default: return "NW"
        }
    }
}
