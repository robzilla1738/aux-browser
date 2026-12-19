import AuxCore
import AppIntents
import SwiftUI
import WidgetKit

/// Aux in Control Center, on the Lock Screen and on the Action Button.
@main
struct AuxControls: WidgetBundle {
    var body: some Widget {
        TalkToAuxControl()
        NewChatControl()
        NewTabControl()
        AgentLiveActivityWidget()
        SubscriptionQuotaWidget()
        NeedsYouWidget()
        WorkingWidget()
    }
}

struct TalkToAuxControl: ControlWidget {
    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: "\(AuxIdentity.namespace).ios.controls.talk") {
            ControlWidgetButton(action: TalkToAuxIntent()) {
                Label("Talk to Aux", systemImage: "waveform")
            }
        }
        .displayName("Talk to Aux")
        .description("Say a search or something for Aux to do.")
    }
}

struct NewChatControl: ControlWidget {
    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: "\(AuxIdentity.namespace).ios.controls.chat") {
            ControlWidgetButton(action: NewChatIntent()) {
                Label("Ask Aux", systemImage: "bubble.left.and.text.bubble.right")
            }
        }
        .displayName("Ask Aux")
        .description("Open a new chat with your agent.")
    }
}

struct NewTabControl: ControlWidget {
    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: "\(AuxIdentity.namespace).ios.controls.tab") {
            ControlWidgetButton(action: NewTabIntent()) {
                Label("New Aux Tab", systemImage: "plus.square.on.square")
            }
        }
        .displayName("New Aux Tab")
        .description("Open a new tab, ready to search.")
    }
}
