import SwiftUI

struct SettingsView: View {
    @Environment(\.openURL) private var openURL

    #if os(macOS)
    @AppStorage("photorealReplay") private var photorealReplay = false
    #endif

    var body: some View {
        Form {
            #if os(macOS)
            Section("3D replay") {
                Toggle("Photoreal lighting", isOn: $photorealReplay)
                Text("Uses 2560 × 1440 output and ray tracing on supported Macs. May lower frame rate. Applies when you open a replay.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            #endif
            Section("F1 Account") {
                Text("Log in with your F1 account to stream live sessions. Opens account.formula1.com in your browser.")
                    .font(.system(size: 12))
                    .foregroundStyle(.secondary)
                Button {
                    openURL(F1Account.loginURL)
                } label: {
                    Label("Log in with F1 account", systemImage: "play.tv")
                }
                .accessibilityIdentifier("settings-login")
            }
        }
        .formStyle(.grouped)
        .frame(width: 420)
        .tint(StintPalette.red)
    }
}
