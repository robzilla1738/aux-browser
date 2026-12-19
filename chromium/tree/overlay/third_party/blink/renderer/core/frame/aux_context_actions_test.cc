// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.
#include "third_party/blink/renderer/core/frame/aux_context_actions.h"

#include <vector>
#include <string>

#include "base/run_loop.h"
#include "third_party/blink/public/common/input/web_coalesced_input_event.h"
#include "third_party/blink/public/web/web_navigation_params.h"
#include "third_party/blink/renderer/core/loader/frame_load_request.h"
#include "third_party/blink/renderer/core/testing/fake_local_frame_host.h"
#include "third_party/blink/renderer/platform/loader/fetch/resource_request.h"
#include "base/atomicops.h"
#include "base/memory/read_only_shared_memory_region.h"
#include "base/test/bind.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "third_party/blink/public/common/input/web_mouse_event.h"
#include "third_party/blink/public/platform/web_drag_data.h"
#include "third_party/blink/renderer/core/dom/dom_node_ids.h"
#include "third_party/blink/renderer/core/dom/events/event.h"
#include "third_party/blink/renderer/core/dom/events/native_event_listener.h"
#include "third_party/blink/renderer/core/dom/shadow_root.h"
#include "third_party/blink/renderer/core/editing/ime/input_method_controller.h"
#include "third_party/blink/renderer/core/event_type_names.h"
#include "third_party/blink/renderer/core/exported/web_view_impl.h"
#include "third_party/blink/renderer/core/frame/local_frame.h"
#include "third_party/blink/renderer/core/frame/web_frame_widget_impl.h"
#include "third_party/blink/renderer/core/frame/web_local_frame_impl.h"
#include "third_party/blink/renderer/core/geometry/dom_rect.h"
#include "third_party/blink/renderer/core/html/forms/html_input_element.h"
#include "third_party/blink/renderer/core/html/forms/html_text_area_element.h"
#include "third_party/blink/renderer/core/html/html_element.h"
#include "third_party/blink/renderer/core/html_names.h"
#include "third_party/blink/renderer/core/input/event_handler.h"
#include "third_party/blink/renderer/core/page/page.h"
#include "third_party/blink/renderer/core/style/computed_style.h"
#include "third_party/blink/renderer/core/testing/page_test_base.h"
#include "third_party/blink/renderer/core/testing/sim/sim_request.h"
#include "third_party/blink/renderer/core/testing/sim/sim_test.h"
#include "third_party/blink/renderer/platform/heap/persistent.h"
#include "third_party/blink/renderer/platform/testing/runtime_enabled_features_test_helpers.h"
#include "third_party/skia/include/core/SkBitmap.h"
namespace blink {
namespace {
class MutateOnInput final : public NativeEventListener {
 public:
  explicit MutateOnInput(base::RepeatingClosure callback)
      : callback_(std::move(callback)) {}
  void Invoke(ExecutionContext*, Event*) override { callback_.Run(); }

 private:
  base::RepeatingClosure callback_;
};
class CancelOnInput final : public NativeEventListener {
 public:
  void Invoke(ExecutionContext*, Event* event) override {
    event->preventDefault();
  }
};
class AuxContextActionsTest : public PageTestBase {
 protected:
  using Result = mojom::blink::AuxContextActionResult;
  void SetUp() override {
    PageTestBase::SetUp(gfx::Size(800, 600));
    GetDocument().SetURL(KURL("https://www.linkedin.com/messaging/"));
    SetBodyInnerHTML(
        R"HTML(<section id="root"><a id="recipient" href="https://www.linkedin.com/in/alex/">Alex</a><textarea id="editor">Old draft</textarea><button id="send">Send</button></section><textarea id="other"></textarea>)HTML");
    UpdateAllLifecyclePhasesForTest();
    proofs_ = MakeGarbageCollected<AuxContextActions>();
    authority_ = base::ReadOnlySharedMemoryRegion::Create(
        sizeof(base::subtle::Atomic32));
    ASSERT_TRUE(authority_.IsValid());
    base::subtle::Release_Store(
        authority_.mapping.GetMemoryAs<base::subtle::Atomic32>(), 1);
  }
  Element* Node(const char* id) {
    return GetDocument().getElementById(AtomicString(id));
  }
  mojom::blink::AuxContextActionParamsPtr Params(bool fill = true) {
    auto value = mojom::blink::AuxContextActionParams::New();
    value->root_node_id = DOMNodeIds::IdForNode(Node("root"));
    value->recipient_node_id = DOMNodeIds::IdForNode(Node("recipient"));
    value->editor_node_id = DOMNodeIds::IdForNode(Node("editor"));
    value->action_node_id =
        DOMNodeIds::IdForNode(Node(fill ? "editor" : "send"));
    value->recipient_url = "https://www.linkedin.com/in/alex/";
    value->before_text = "Old draft";
    value->text = fill ? "Requested draft" : "Old draft";
    value->action_id = "original-action";
    value->source_digest = String::FromUtf8(std::string(64, 'a'));
    value->owner = owner_;
    value->input_scale = 1;
    value->authority = authority_.region.Duplicate();
    value->authority_deadline = base::TimeTicks::Now() + base::Seconds(2);
    value->invitation = false;
    value->operation = fill ? mojom::blink::AuxContextActionOperation::kFill
                            : mojom::blink::AuxContextActionOperation::kClick;
    return value;
  }
  String Prepare(bool fill = true) {
    return proofs_->Prepare(GetDocument(), Params(fill));
  }
  Result Fill(const String& token) {
    return proofs_->Apply(
        GetDocument(), token, owner_,
        base::BindLambdaForTesting(
            [this](const mojom::blink::AuxContextActionParams& params) {
              auto* editor = To<HTMLTextAreaElement>(Node("editor"));
              if (!AuxContextActions::MarkActiveInputDispatched()) {
                return Result::kRefused;
              }
              editor->Focus();
              editor->select();
              const bool applied =
                  GetFrame().GetInputMethodController().CommitText(params.text,
                                                                   {}, 0);
              return applied ? Result::kApplied : Result::kUncertain;
            }));
  }
  Persistent<AuxContextActions> proofs_;
  base::MappedReadOnlyRegion authority_;
  String owner_ = String::FromUtf8(std::string(32, 'A'));
};
TEST_F(AuxContextActionsTest, AppliesExistingImeWriterExactlyOnce) {
  auto token = Prepare();
  ASSERT_FALSE(token.empty());
  EXPECT_EQ(Fill(token), Result::kApplied);
  EXPECT_EQ(To<HTMLTextAreaElement>(Node("editor"))->Value(),
            "Requested draft");
  EXPECT_EQ(Fill(token), Result::kRefused);
}
TEST_F(AuxContextActionsTest, WrongOwnerCannotConsumeForNewOwner) {
  auto token = Prepare();
  ASSERT_FALSE(token.empty());
  unsigned calls = 0;
  EXPECT_EQ(
      proofs_->Apply(GetDocument(), token, "other-owner",
                     base::BindLambdaForTesting(
                         [&](const mojom::blink::AuxContextActionParams&) {
                           ++calls;
                           return Result::kApplied;
                         })),
      Result::kRefused);
  EXPECT_EQ(calls, 0u);
  EXPECT_EQ(Fill(token), Result::kRefused);
}
TEST_F(AuxContextActionsTest, RefusesRecipientSwitchWithUnchangedFormValue) {
  auto token = Prepare();
  ASSERT_FALSE(token.empty());
  Node("recipient")
      ->setAttribute(html_names::kHrefAttr,
                     AtomicString("https://www.linkedin.com/in/other/"));
  EXPECT_EQ(Fill(token), Result::kRefused);
  EXPECT_EQ(To<HTMLTextAreaElement>(Node("editor"))->Value(), "Old draft");
}
TEST_F(AuxContextActionsTest, RefusesReplacedRootEvenWithIdenticalText) {
  auto token = Prepare();
  ASSERT_FALSE(token.empty());
  SetBodyInnerHTML(
      R"HTML(<section id="root"><a id="recipient" href="https://www.linkedin.com/in/alex/">Alex</a><textarea id="editor">Old draft</textarea><button>Send</button></section>)HTML");
  UpdateAllLifecyclePhasesForTest();
  EXPECT_EQ(Fill(token), Result::kRefused);
}
TEST_F(AuxContextActionsTest, RefusesHiddenOrOutsideEditor) {
  Node("editor")->setAttribute(html_names::kHiddenAttr, g_empty_atom);
  UpdateAllLifecyclePhasesForTest();
  EXPECT_TRUE(Prepare().empty());
  Node("editor")->removeAttribute(html_names::kHiddenAttr);
  auto params = Params();
  params->editor_node_id = DOMNodeIds::IdForNode(Node("other"));
  UpdateAllLifecyclePhasesForTest();
  EXPECT_TRUE(proofs_->Prepare(GetDocument(), std::move(params)).empty());
}
TEST_F(AuxContextActionsTest, RefusesProtectedEditor) {
  SetBodyInnerHTML(
      R"HTML(<section id="root"><a id="recipient" href="https://www.linkedin.com/in/alex/">Alex</a><input id="editor" type="password" value="Old draft"><button>Send</button></section>)HTML");
  UpdateAllLifecyclePhasesForTest();
  EXPECT_TRUE(Prepare().empty());
}
TEST_F(AuxContextActionsTest,
       BeforeInputRecipientChangeCannotInsertAfterDispatchedHandler) {
  auto token = Prepare();
  ASSERT_FALSE(token.empty());
  Node("editor")->addEventListener(
      event_type_names::kBeforeinput,
      MakeGarbageCollected<MutateOnInput>(base::BindLambdaForTesting([this] {
        Node("recipient")
            ->setAttribute(html_names::kHrefAttr,
                           AtomicString("https://www.linkedin.com/in/other/"));
      })),
      false);
  EXPECT_EQ(Fill(token), Result::kUncertain);
  EXPECT_EQ(To<HTMLTextAreaElement>(Node("editor"))->Value(), "Old draft");
}
TEST_F(AuxContextActionsTest,
       BeforeInputFocusChangeCannotWriteToAnotherEditor) {
  auto token = Prepare();
  ASSERT_FALSE(token.empty());
  Node("editor")->addEventListener(
      event_type_names::kBeforeinput,
      MakeGarbageCollected<MutateOnInput>(
          base::BindLambdaForTesting([this] { Node("other")->Focus(); })),
      false);
  EXPECT_EQ(Fill(token), Result::kUncertain);
  EXPECT_EQ(To<HTMLTextAreaElement>(Node("editor"))->Value(), "Old draft");
  EXPECT_TRUE(To<HTMLTextAreaElement>(Node("other"))->Value().empty());
}
TEST_F(AuxContextActionsTest,
       LegacyTextInputMutationIsCheckedBeforeTypingCommand) {
  auto token = Prepare();
  ASSERT_FALSE(token.empty());
  Node("editor")->addEventListener(
      AtomicString("textInput"),
      MakeGarbageCollected<MutateOnInput>(base::BindLambdaForTesting([this] {
        Node("recipient")
            ->setAttribute(html_names::kHrefAttr,
                           AtomicString("https://www.linkedin.com/in/other/"));
      })),
      false);
  EXPECT_EQ(Fill(token), Result::kUncertain);
  EXPECT_EQ(To<HTMLTextAreaElement>(Node("editor"))->Value(), "Old draft");
}
TEST_F(AuxContextActionsTest, MouseDownMutationRefusesReleaseAndCannotReenter) {
  auto token = Prepare(false);
  ASSERT_FALSE(token.empty());
  unsigned releases = 0;
  auto result = proofs_->Apply(
      GetDocument(), token, owner_,
      base::BindLambdaForTesting(
          [&](const mojom::blink::AuxContextActionParams&) {
            EXPECT_EQ(Fill(token), Result::kRefused);
            AuxContextActions::MarkActiveInputDispatched();
            Node("recipient")
                ->setAttribute(
                    html_names::kHrefAttr,
                    AtomicString("https://www.linkedin.com/in/other/"));
            if (!AuxContextActions::ValidateActiveContext(GetDocument(),
                                                          false)) {
              return Result::kUncertain;
            }
            ++releases;
            return Result::kApplied;
          }));
  EXPECT_EQ(result, Result::kUncertain);
  EXPECT_EQ(releases, 0u);
}
TEST_F(AuxContextActionsTest, MissingNativeRegionCannotPrepare) {
  auto params = Params();
  params->authority = base::ReadOnlySharedMemoryRegion();
  EXPECT_TRUE(proofs_->Prepare(GetDocument(), std::move(params)).empty());
}
TEST_F(AuxContextActionsTest, OriginalNativeDeadlineCannotBeRenewedByRenderer) {
  auto params = Params();
  params->authority_deadline = base::TimeTicks::Now() - base::Milliseconds(1);
  EXPECT_TRUE(proofs_->Prepare(GetDocument(), std::move(params)).empty());
}
TEST_F(AuxContextActionsTest, NativeRetirementBeforeInputHasZeroInvocations) {
  auto token = Prepare();
  ASSERT_FALSE(token.empty());
  unsigned inputs = 0;
  base::subtle::Release_Store(
      authority_.mapping.GetMemoryAs<base::subtle::Atomic32>(), 0);
  EXPECT_EQ(
      proofs_->Apply(GetDocument(), token, owner_,
                     base::BindLambdaForTesting(
                         [&](const mojom::blink::AuxContextActionParams&) {
                           ++inputs;
                           return Result::kApplied;
                         })),
      Result::kRefused);
  EXPECT_EQ(inputs, 0u);
}
TEST_F(AuxContextActionsTest,
       NativeRetirementInsideBeforeInputIsUncertainWithoutInsertion) {
  auto token = Prepare();
  ASSERT_FALSE(token.empty());
  unsigned before = 0, inserted = 0;
  Node("editor")->addEventListener(
      event_type_names::kBeforeinput,
      MakeGarbageCollected<MutateOnInput>(base::BindLambdaForTesting([&] {
        ++before;
        base::subtle::Release_Store(
            authority_.mapping.GetMemoryAs<base::subtle::Atomic32>(), 0);
      })),
      false);
  Node("editor")->addEventListener(
      event_type_names::kInput,
      MakeGarbageCollected<MutateOnInput>(
          base::BindLambdaForTesting([&] { ++inserted; })),
      false);
  EXPECT_EQ(Fill(token), Result::kUncertain);
  EXPECT_EQ(before, 1u);
  EXPECT_EQ(inserted, 0u);
  EXPECT_EQ(To<HTMLTextAreaElement>(Node("editor"))->Value(), "Old draft");
}
TEST_F(AuxContextActionsTest, WrongPointerTargetBeforeEventsIsRefused) {
  auto token = Prepare(false);
  ASSERT_FALSE(token.empty());
  unsigned events = 0;
  EXPECT_EQ(
      proofs_->Apply(GetDocument(), token, owner_,
                     base::BindLambdaForTesting(
                         [&](const mojom::blink::AuxContextActionParams&) {
                           if (!AuxContextActions::ValidateActivePointerTarget(
                                   Node("other"), true)) {
                             return Result::kRefused;
                           }
                           AuxContextActions::MarkActiveInputDispatched();
                           ++events;
                           return Result::kApplied;
                         })),
      Result::kRefused);
  EXPECT_EQ(events, 0u);
}
TEST_F(AuxContextActionsTest, PointerDownMutationCannotReachMouseDownOrClick) {
  auto token = Prepare(false);
  ASSERT_FALSE(token.empty());
  unsigned pointer_down = 0, mouse_down = 0, clicked = 0;
  Node("send")->addEventListener(
      event_type_names::kPointerdown,
      MakeGarbageCollected<MutateOnInput>(base::BindLambdaForTesting([&] {
        ++pointer_down;
        Node("recipient")
            ->setAttribute(html_names::kHrefAttr,
                           AtomicString("https://www.linkedin.com/in/other/"));
      })),
      false);
  Node("send")->addEventListener(
      event_type_names::kMousedown,
      MakeGarbageCollected<MutateOnInput>(
          base::BindLambdaForTesting([&] { ++mouse_down; })),
      false);
  Node("send")->addEventListener(
      event_type_names::kClick,
      MakeGarbageCollected<MutateOnInput>(
          base::BindLambdaForTesting([&] { ++clicked; })),
      false);
  EXPECT_EQ(
      proofs_->Apply(
          GetDocument(), token, owner_,
          base::BindLambdaForTesting(
              [&](const mojom::blink::AuxContextActionParams&) {
                auto* rect = Node("send")->GetBoundingClientRect();
                const gfx::PointF point(rect->x() + rect->width() / 2,
                                        rect->y() + rect->height() / 2);
                WebMouseEvent down(WebInputEvent::Type::kMouseDown, point,
                                   point, WebPointerProperties::Button::kLeft,
                                   1, WebInputEvent::kLeftButtonDown,
                                   WebInputEvent::GetStaticTimeStampForTests());
                GetFrame().GetEventHandler().HandleMousePressEvent(down);
                if (!AuxContextActions::ValidateActiveContext(GetDocument(),
                                                              false)) {
                  return Result::kUncertain;
                }
                WebMouseEvent up(WebInputEvent::Type::kMouseUp, point, point,
                                 WebPointerProperties::Button::kLeft, 1,
                                 WebInputEvent::kNoModifiers,
                                 WebInputEvent::GetStaticTimeStampForTests());
                GetFrame().GetEventHandler().HandleMouseReleaseEvent(up);
                return Result::kApplied;
              })),
      Result::kUncertain);
  EXPECT_EQ(pointer_down, 1u);
  EXPECT_EQ(mouse_down, 0u);
  EXPECT_EQ(clicked, 0u);
}
TEST_F(AuxContextActionsTest, SameDocumentNavigationCannotReplaceSource) {
  auto token = Prepare();
  ASSERT_FALSE(token.empty());
  GetDocument().SetURL(KURL("https://www.linkedin.com/in/other/"));
  EXPECT_EQ(Fill(token), Result::kRefused);
}
TEST_F(AuxContextActionsTest, ExplicitRetirementNeverReplays) {
  auto token = Prepare();
  ASSERT_FALSE(token.empty());
  proofs_->Retire(token, owner_);
  EXPECT_EQ(Fill(token), Result::kRefused);
}
TEST_F(AuxContextActionsTest, ClickWithoutIntentEventsCannotClaimApplied) {
  auto token = Prepare(false);
  ASSERT_FALSE(token.empty());
  EXPECT_EQ(proofs_->Apply(GetDocument(), token, owner_,
                           base::BindLambdaForTesting(
                               [](const mojom::blink::AuxContextActionParams&) {
                                 return Result::kApplied;
                               })),
            Result::kRefused);
}
TEST_F(AuxContextActionsTest, BoundaryEventsAloneAreUncertainNotApplied) {
  auto token = Prepare(false);
  ASSERT_FALSE(token.empty());
  EXPECT_EQ(proofs_->Apply(GetDocument(), token, owner_,
                           base::BindLambdaForTesting(
                               [](const mojom::blink::AuxContextActionParams&) {
                                 AuxContextActions::MarkActiveInputDispatched();
                                 return Result::kApplied;
                               })),
            Result::kUncertain);
}
TEST_F(AuxContextActionsTest, PressWithoutReleaseOrClickCannotClaimApplied) {
  auto token = Prepare(false);
  ASSERT_FALSE(token.empty());
  EXPECT_EQ(proofs_->Apply(GetDocument(), token, owner_,
                           base::BindLambdaForTesting(
                               [](const mojom::blink::AuxContextActionParams&) {
                                 AuxContextActions::MarkActiveInputDispatched(
                                     AuxContextActions::InputEvent::kPress);
                                 return Result::kApplied;
                               })),
            Result::kUncertain);
}
TEST_F(AuxContextActionsTest, PressAndReleaseWithoutClickCannotClaimApplied) {
  auto token = Prepare(false);
  ASSERT_FALSE(token.empty());
  EXPECT_EQ(proofs_->Apply(GetDocument(), token, owner_,
                           base::BindLambdaForTesting(
                               [](const mojom::blink::AuxContextActionParams&) {
                                 AuxContextActions::MarkActiveInputDispatched(
                                     AuxContextActions::InputEvent::kPress);
                                 AuxContextActions::MarkActiveInputDispatched(
                                     AuxContextActions::InputEvent::kRelease);
                                 return Result::kApplied;
                               })),
            Result::kUncertain);
}
TEST_F(AuxContextActionsTest,
       ExplicitUncertaintyCannotBecomeRefusalWithoutObservedDomEvents) {
  auto token = Prepare(false);
  ASSERT_FALSE(token.empty());
  EXPECT_EQ(proofs_->Apply(GetDocument(), token, owner_,
                           base::BindLambdaForTesting(
                               [](const mojom::blink::AuxContextActionParams&) {
                                 return Result::kUncertain;
                               })),
            Result::kUncertain);
}
class AuxContextWidgetTest : public SimTest {
 protected:
  using Result = mojom::blink::AuxContextActionResult;
  void SetUp() override {
    SimTest::SetUp();
    ResizeView(gfx::Size(800, 600));
    SimRequest request("https://www.linkedin.com/messaging/", "text/html");
    LoadURL("https://www.linkedin.com/messaging/");
    request.Complete(
        R"HTML(<section id="root"><a id="recipient" href="https://www.linkedin.com/in/alex/">Alex</a><textarea id="editor">Old draft</textarea><button id="send">Send</button></section>)HTML");
    Compositor().BeginFrame();
    GetWebFrameWidget().UpdateAllLifecyclePhases(DocumentUpdateReason::kTest);
    // Match the native InputHandler's real widget focus before editor input.
    GetWebFrameWidget().SetFocus(true);
    authority_ = base::ReadOnlySharedMemoryRegion::Create(
        sizeof(base::subtle::Atomic32));
    ASSERT_TRUE(authority_.IsValid());
    base::subtle::Release_Store(
        authority_.mapping.GetMemoryAs<base::subtle::Atomic32>(), 1);
    Node("send")->addEventListener(
        event_type_names::kMousedown,
        MakeGarbageCollected<MutateOnInput>(
            base::BindLambdaForTesting([this] { ++presses_; })),
        false);
    Node("send")->addEventListener(
        event_type_names::kMouseup,
        MakeGarbageCollected<MutateOnInput>(
            base::BindLambdaForTesting([this] { ++releases_; })),
        false);
    Node("send")->addEventListener(
        event_type_names::kClick,
        MakeGarbageCollected<MutateOnInput>(
            base::BindLambdaForTesting([this] { ++clicks_; })),
        false);
    CountEditorEvents(*Node("editor"));
  }
  void TearDown() override {
    SetIgnored(false);
    SimTest::TearDown();
  }
  Element* Node(const char* id) {
    return GetDocument().getElementById(AtomicString(id));
  }
  void CountEditorEvents(Element& editor) {
    editor.addEventListener(
        event_type_names::kFocus,
        MakeGarbageCollected<MutateOnInput>(
            base::BindLambdaForTesting([this] { ++focuses_; })),
        false);
    editor.addEventListener(
        event_type_names::kBeforeinput,
        MakeGarbageCollected<MutateOnInput>(
            base::BindLambdaForTesting([this] { ++before_inputs_; })),
        false);
    editor.addEventListener(
        event_type_names::kInput,
        MakeGarbageCollected<MutateOnInput>(
            base::BindLambdaForTesting([this] { ++inputs_; })),
        false);
  }
  HTMLInputElement* UseSingleLineEditor() {
    auto* input = To<HTMLInputElement>(
        GetDocument().CreateRawElement(html_names::kInputTag));
    input->setAttribute(html_names::kIdAttr, AtomicString("editor"));
    input->setAttribute(html_names::kValueAttr, AtomicString("Old draft"));
    Node("root")->ReplaceChild(input, Node("editor"));
    CountEditorEvents(*input);
    return input;
  }
  void SetIgnored(bool ignored) {
    const auto token = WebView().GetPage()->BrowsingContextGroupToken();
    if (WebFrameWidgetImpl::IgnoreInputEvents(token) != ignored) {
      WebFrameWidgetImpl::SetIgnoreInputEvents(token, ignored);
    }
  }
  String Prepare(bool fill = false, const String& text = "Requested draft") {
    auto params = mojom::blink::AuxContextActionParams::New();
    params->root_node_id = DOMNodeIds::IdForNode(Node("root"));
    params->recipient_node_id = DOMNodeIds::IdForNode(Node("recipient"));
    params->editor_node_id = DOMNodeIds::IdForNode(Node("editor"));
    params->action_node_id =
        DOMNodeIds::IdForNode(Node(fill ? "editor" : "send"));
    params->recipient_url = "https://www.linkedin.com/in/alex/";
    params->before_text = "Old draft";
    params->text = fill ? text : "Old draft";
    params->action_id = "original-action";
    params->source_digest = String::FromUtf8(std::string(64, 'a'));
    params->owner = owner_;
    params->input_scale = 1;
    params->authority = authority_.region.Duplicate();
    params->authority_deadline = base::TimeTicks::Now() + base::Seconds(2);
    params->invitation = false;
    params->operation = fill ? mojom::blink::AuxContextActionOperation::kFill
                             : mojom::blink::AuxContextActionOperation::kClick;
    return GetWebFrameWidget().PrepareAuxContextAction(std::move(params));
  }
  Result Apply(const String& token) {
    return GetWebFrameWidget().ApplyAuxContextAction(token, owner_, 1,
                                                     gfx::PointF());
  }
  void CoverEditor() {
    auto* overlay = GetDocument().CreateRawElement(html_names::kDivTag);
    overlay->setAttribute(
        html_names::kStyleAttr,
        AtomicString("position:fixed;inset:0;z-index:99999;background:black"));
    GetDocument().body()->AppendChild(overlay);
  }
  void ExpectNoFillEvents() {
    EXPECT_EQ(focuses_, 0u);
    EXPECT_EQ(before_inputs_, 0u);
    EXPECT_EQ(inputs_, 0u);
    EXPECT_EQ(presses_, 0u);
    EXPECT_EQ(releases_, 0u);
    EXPECT_EQ(clicks_, 0u);
    EXPECT_EQ(To<HTMLTextAreaElement>(Node("editor"))->Value(), "Old draft");
  }
  base::MappedReadOnlyRegion authority_;
  String owner_ = String::FromUtf8(std::string(32, 'A'));
  unsigned presses_ = 0, releases_ = 0, clicks_ = 0;
  unsigned focuses_ = 0, before_inputs_ = 0, inputs_ = 0;
};
TEST_F(AuxContextWidgetTest, ActualWidgetClickDispatchesIntentExactlyOnce) {
  auto token = Prepare();
  ASSERT_FALSE(token.empty());
  EXPECT_EQ(Apply(token), Result::kApplied);
  EXPECT_EQ(presses_, 1u);
  EXPECT_EQ(releases_, 1u);
  EXPECT_EQ(clicks_, 1u);
  EXPECT_EQ(Apply(token), Result::kRefused);
  EXPECT_EQ(clicks_, 1u);
}
TEST_F(AuxContextWidgetTest, IgnoredWidgetInputRefusesWithoutEvents) {
  auto token = Prepare();
  ASSERT_FALSE(token.empty());
  SetIgnored(true);
  EXPECT_EQ(Apply(token), Result::kRefused);
  EXPECT_EQ(presses_, 0u);
  EXPECT_EQ(releases_, 0u);
  EXPECT_EQ(clicks_, 0u);
}
TEST_F(AuxContextWidgetTest, DragSuppressionRefusesWithoutEvents) {
  auto token = Prepare();
  ASSERT_FALSE(token.empty());
  GetWebFrameWidget().StartDragging(MainFrame().GetFrame(), WebDragData(),
                                    kDragOperationCopy, SkBitmap(),
                                    gfx::Vector2d(), gfx::Rect());
  ASSERT_TRUE(GetWebFrameWidget().DoingDragAndDrop());
  EXPECT_EQ(Apply(token), Result::kRefused);
  EXPECT_EQ(presses_, 0u);
  EXPECT_EQ(releases_, 0u);
  EXPECT_EQ(clicks_, 0u);
}
TEST_F(AuxContextWidgetTest,
       SuppressionInsideMouseDownKeepsUncertaintyWithoutReleaseOrClick) {
  auto token = Prepare();
  ASSERT_FALSE(token.empty());
  Node("send")->addEventListener(
      event_type_names::kMousedown,
      MakeGarbageCollected<MutateOnInput>(
          base::BindLambdaForTesting([this] { SetIgnored(true); })),
      false);
  EXPECT_EQ(Apply(token), Result::kUncertain);
  EXPECT_EQ(presses_, 1u);
  EXPECT_EQ(releases_, 0u);
  EXPECT_EQ(clicks_, 0u);
}
TEST_F(AuxContextWidgetTest, ActualWidgetFillCompletesExistingTextCommand) {
  auto token = Prepare(true);
  ASSERT_FALSE(token.empty());
  EXPECT_EQ(Apply(token), Result::kApplied);
  EXPECT_EQ(To<HTMLTextAreaElement>(Node("editor"))->Value(),
            "Requested draft");
}
TEST_F(AuxContextWidgetTest,
       AncestorOpacityChangeBeforeFillRefusesWithoutEvents) {
  auto token = Prepare(true);
  ASSERT_FALSE(token.empty());
  // Leave layout dirty: application must not consult the old computed style.
  GetDocument().body()->setAttribute(html_names::kStyleAttr,
                                     AtomicString("opacity:0"));
  EXPECT_EQ(Apply(token), Result::kRefused);
  ExpectNoFillEvents();
  EXPECT_EQ(Apply(token), Result::kRefused);
}
TEST_F(AuxContextWidgetTest,
       AncestorOpacityChangeBeforeClickRefusesWithoutEvents) {
  auto token = Prepare();
  ASSERT_FALSE(token.empty());
  GetDocument().body()->setAttribute(html_names::kStyleAttr,
                                     AtomicString("opacity:0"));
  EXPECT_EQ(Apply(token), Result::kRefused);
  ExpectNoFillEvents();
}
TEST_F(AuxContextWidgetTest,
       OffscreenEditorBeforeFillRefusesWithoutFocusOrScroll) {
  auto token = Prepare(true);
  ASSERT_FALSE(token.empty());
  auto* scroller = GetDocument().ScrollingElementNoLayout();
  ASSERT_TRUE(scroller);
  const double original_x = scroller->scrollLeft(),
               original_y = scroller->scrollTop();
  Node("editor")->setAttribute(
      html_names::kStyleAttr,
      AtomicString("position:absolute;left:10000px;top:10000px"));
  EXPECT_EQ(Apply(token), Result::kRefused);
  ExpectNoFillEvents();
  EXPECT_EQ(scroller->scrollLeft(), original_x);
  EXPECT_EQ(scroller->scrollTop(), original_y);
}
TEST_F(AuxContextWidgetTest, CoveredEditorBeforeFillRefusesWithoutEvents) {
  auto token = Prepare(true);
  ASSERT_FALSE(token.empty());
  CoverEditor();
  EXPECT_EQ(Apply(token), Result::kRefused);
  ExpectNoFillEvents();
}
TEST_F(AuxContextWidgetTest, ClippedEditorBeforeFillRefusesWithoutEvents) {
  auto token = Prepare(true);
  ASSERT_FALSE(token.empty());
  Node("root")->setAttribute(html_names::kStyleAttr,
                             AtomicString("height:1px;overflow:hidden"));
  EXPECT_EQ(Apply(token), Result::kRefused);
  ExpectNoFillEvents();
}
TEST_F(AuxContextWidgetTest,
       ShadowHostOpacityChangeBeforeFillRefusesWithoutEvents) {
  auto token = Prepare(true);
  ASSERT_FALSE(token.empty());
  auto* editor = To<HTMLTextAreaElement>(Node("editor"));
  auto* root = Node("root");
  auto* host = GetDocument().CreateRawElement(html_names::kDivTag);
  GetDocument().body()->AppendChild(host);
  host->AttachShadowRootForTesting(ShadowRootMode::kOpen).AppendChild(root);
  host->setAttribute(html_names::kStyleAttr, AtomicString("opacity:0"));
  EXPECT_EQ(Apply(token), Result::kRefused);
  EXPECT_EQ(focuses_, 0u);
  EXPECT_EQ(before_inputs_, 0u);
  EXPECT_EQ(inputs_, 0u);
  EXPECT_EQ(editor->Value(), "Old draft");
}
TEST_F(AuxContextWidgetTest,
       OpacityChangeInsideFocusIsUncertainWithoutInsertion) {
  auto token = Prepare(true);
  ASSERT_FALSE(token.empty());
  Node("editor")->addEventListener(
      event_type_names::kFocus,
      MakeGarbageCollected<MutateOnInput>(base::BindLambdaForTesting([this] {
        Node("root")->setAttribute(html_names::kStyleAttr,
                                   AtomicString("opacity:0"));
      })),
      false);
  EXPECT_EQ(Apply(token), Result::kUncertain);
  EXPECT_EQ(focuses_, 1u);
  EXPECT_EQ(before_inputs_, 0u);
  EXPECT_EQ(inputs_, 0u);
  EXPECT_EQ(To<HTMLTextAreaElement>(Node("editor"))->Value(), "Old draft");
  EXPECT_EQ(Apply(token), Result::kRefused);
  EXPECT_EQ(focuses_, 1u);
}
TEST_F(AuxContextWidgetTest,
       CoverInsideBeforeInputIsUncertainWithoutInsertion) {
  auto token = Prepare(true);
  ASSERT_FALSE(token.empty());
  Node("editor")->addEventListener(
      event_type_names::kBeforeinput,
      MakeGarbageCollected<MutateOnInput>(
          base::BindLambdaForTesting([this] { CoverEditor(); })),
      false);
  EXPECT_EQ(Apply(token), Result::kUncertain);
  EXPECT_EQ(focuses_, 1u);
  EXPECT_EQ(before_inputs_, 1u);
  EXPECT_EQ(inputs_, 0u);
  EXPECT_EQ(To<HTMLTextAreaElement>(Node("editor"))->Value(), "Old draft");
  EXPECT_EQ(Apply(token), Result::kRefused);
  EXPECT_EQ(before_inputs_, 1u);
}
TEST_F(AuxContextWidgetTest,
       PartiallyTransparentAncestorKeepsActualVisibleFill) {
  GetDocument().body()->setAttribute(html_names::kStyleAttr,
                                     AtomicString("opacity:0.5"));
  auto token = Prepare(true);
  ASSERT_FALSE(token.empty());
  EXPECT_EQ(Apply(token), Result::kApplied);
  EXPECT_EQ(focuses_, 1u);
  EXPECT_EQ(before_inputs_, 1u);
  EXPECT_EQ(inputs_, 1u);
  EXPECT_EQ(To<HTMLTextAreaElement>(Node("editor"))->Value(),
            "Requested draft");
}
TEST_F(AuxContextWidgetTest,
       MaxlengthChangedBeforeApplyCannotInsertATruncatedDraft) {
  auto token = Prepare(true);
  ASSERT_FALSE(token.empty());
  Node("editor")->setAttribute(html_names::kMaxlengthAttr, AtomicString("5"));
  EXPECT_EQ(Apply(token), Result::kUncertain);
  EXPECT_EQ(focuses_, 1u);
  EXPECT_EQ(before_inputs_, 1u);
  EXPECT_EQ(inputs_, 0u);
  EXPECT_EQ(To<HTMLTextAreaElement>(Node("editor"))->Value(), "Old draft");
  EXPECT_EQ(Apply(token), Result::kRefused);
  EXPECT_EQ(before_inputs_, 1u);
}
TEST_F(AuxContextWidgetTest,
       MaxlengthReducedInBeforeInputCannotInsertATruncatedDraft) {
  auto token = Prepare(true);
  ASSERT_FALSE(token.empty());
  Node("editor")->addEventListener(
      event_type_names::kBeforeinput,
      MakeGarbageCollected<MutateOnInput>(base::BindLambdaForTesting([this] {
        Node("editor")->setAttribute(html_names::kMaxlengthAttr,
                                     AtomicString("5"));
      })),
      false);
  EXPECT_EQ(Apply(token), Result::kUncertain);
  EXPECT_EQ(focuses_, 1u);
  EXPECT_EQ(before_inputs_, 1u);
  EXPECT_EQ(inputs_, 0u);
  EXPECT_EQ(To<HTMLTextAreaElement>(Node("editor"))->Value(), "Old draft");
  EXPECT_EQ(Apply(token), Result::kRefused);
  EXPECT_EQ(before_inputs_, 1u);
}
TEST_F(AuxContextWidgetTest,
       SingleLineInputCannotRewriteApprovedNewlinesToSpaces) {
  auto* input = UseSingleLineEditor();
  auto token = Prepare(true, "First\nSecond");
  ASSERT_FALSE(token.empty());
  EXPECT_EQ(Apply(token), Result::kUncertain);
  EXPECT_EQ(focuses_, 1u);
  EXPECT_EQ(before_inputs_, 1u);
  EXPECT_EQ(inputs_, 0u);
  EXPECT_EQ(input->Value(), "Old draft");
}
TEST_F(AuxContextWidgetTest,
       CarriageReturnNormalizationCannotChangeApprovedContent) {
  ScopedNormalizeLineEndingsInInsertTextForTest normalization(true);
  auto token = Prepare(true, "First\r\nSecond");
  ASSERT_FALSE(token.empty());
  EXPECT_EQ(Apply(token), Result::kUncertain);
  EXPECT_EQ(focuses_, 1u);
  EXPECT_EQ(before_inputs_, 1u);
  EXPECT_EQ(inputs_, 0u);
  EXPECT_EQ(To<HTMLTextAreaElement>(Node("editor"))->Value(), "Old draft");
}
TEST_F(AuxContextWidgetTest,
       DisabledOrdinaryNormalizationDoesNotAdmitLiteralCarriageReturns) {
  ScopedNormalizeLineEndingsInInsertTextForTest normalization(false);
  auto token = Prepare(true, "First\rSecond");
  ASSERT_FALSE(token.empty());
  EXPECT_EQ(Apply(token), Result::kUncertain);
  EXPECT_EQ(focuses_, 1u);
  EXPECT_EQ(before_inputs_, 1u);
  EXPECT_EQ(inputs_, 0u);
  EXPECT_EQ(To<HTMLTextAreaElement>(Node("editor"))->Value(), "Old draft");
}
TEST_F(AuxContextWidgetTest, ExactMaxlengthFillStillUsesTheExistingWriter) {
  Node("editor")->setAttribute(html_names::kMaxlengthAttr, AtomicString("5"));
  auto token = Prepare(true, "Exact");
  ASSERT_FALSE(token.empty());
  EXPECT_EQ(Apply(token), Result::kApplied);
  EXPECT_EQ(focuses_, 1u);
  EXPECT_EQ(before_inputs_, 1u);
  EXPECT_EQ(inputs_, 1u);
  EXPECT_EQ(To<HTMLTextAreaElement>(Node("editor"))->Value(), "Exact");
}
TEST_F(AuxContextWidgetTest, ExactMultilineTextAreaFillIsStillApplied) {
  const String requested = "First\nSecond";
  auto token = Prepare(true, requested);
  ASSERT_FALSE(token.empty());
  EXPECT_EQ(Apply(token), Result::kApplied);
  EXPECT_EQ(focuses_, 1u);
  EXPECT_EQ(before_inputs_, 1u);
  EXPECT_GT(inputs_, 0u);
  EXPECT_EQ(To<HTMLTextAreaElement>(Node("editor"))->Value(), requested);
}
TEST_F(AuxContextWidgetTest,
       OrdinaryImeWithoutAuxProofRetainsItsExistingMaxlengthFilter) {
  auto* editor = To<HTMLTextAreaElement>(Node("editor"));
  editor->setAttribute(html_names::kMaxlengthAttr, AtomicString("5"));
  editor->Focus();
  editor->select();
  EXPECT_TRUE(GetDocument().GetFrame()->GetInputMethodController().CommitText(
      "Requested draft", {}, 0));
  EXPECT_EQ(editor->Value(), "Reque");
  EXPECT_GT(inputs_, 0u);
}
TEST_F(AuxContextWidgetTest, RecipientChangeInFinalClickRetainsUncertainty) {
  auto token = Prepare();
  ASSERT_FALSE(token.empty());
  Node("send")->addEventListener(
      event_type_names::kClick,
      MakeGarbageCollected<MutateOnInput>(base::BindLambdaForTesting([this] {
        Node("recipient")
            ->setAttribute(html_names::kHrefAttr,
                           AtomicString("https://www.linkedin.com/in/other/"));
      })),
      false);
  EXPECT_EQ(Apply(token), Result::kUncertain);
  EXPECT_EQ(presses_, 1u);
  EXPECT_EQ(releases_, 1u);
  EXPECT_EQ(clicks_, 1u);
  EXPECT_EQ(Apply(token), Result::kRefused);
  EXPECT_EQ(clicks_, 1u);
}
TEST_F(AuxContextWidgetTest, NativeRetirementInFinalClickRetainsUncertainty) {
  auto token = Prepare();
  ASSERT_FALSE(token.empty());
  Node("send")->addEventListener(
      event_type_names::kClick,
      MakeGarbageCollected<MutateOnInput>(base::BindLambdaForTesting([this] {
        base::subtle::Release_Store(
            authority_.mapping.GetMemoryAs<base::subtle::Atomic32>(), 0);
      })),
      false);
  EXPECT_EQ(Apply(token), Result::kUncertain);
  EXPECT_EQ(clicks_, 1u);
}
TEST_F(AuxContextWidgetTest,
       NativeRetirementInInputKeepsInsertedTextAndUncertainty) {
  auto token = Prepare(true);
  ASSERT_FALSE(token.empty());
  Node("editor")->addEventListener(
      event_type_names::kInput,
      MakeGarbageCollected<MutateOnInput>(base::BindLambdaForTesting([this] {
        base::subtle::Release_Store(
            authority_.mapping.GetMemoryAs<base::subtle::Atomic32>(), 0);
      })),
      false);
  EXPECT_EQ(Apply(token), Result::kUncertain);
  EXPECT_EQ(To<HTMLTextAreaElement>(Node("editor"))->Value(),
            "Requested draft");
}
TEST_F(AuxContextWidgetTest,
       CanceledSameTextFillCannotClaimCommitFromMatchingText) {
  auto token = Prepare(true, "Old draft");
  ASSERT_FALSE(token.empty());
  Node("editor")->addEventListener(event_type_names::kBeforeinput,
                                   MakeGarbageCollected<CancelOnInput>(),
                                   false);
  EXPECT_EQ(Apply(token), Result::kUncertain);
  EXPECT_EQ(To<HTMLTextAreaElement>(Node("editor"))->Value(), "Old draft");
}
}  // namespace
// The fixture drives Blink's actual widget and delayed HTML form navigation.
// It never grants browser authority or infers a result from a matching URL.
class AuxNavigationFrameHost final : public FakeLocalFrameHost {
 public:
  struct Completion { base::UnguessableToken token; DocumentToken document; bool requested; };
  void DidCompleteAuxInputNavigation(const base::UnguessableToken& token,
      const DocumentToken& document, bool requested) override {
    completions.push_back({token, document, requested});
  }
  std::vector<Completion> completions;
};
class AuxNavigationFrameClient final : public frame_test_helpers::TestWebFrameClient {
 public:
  AuxNavigationFrameClient() { host.Init(GetRemoteNavigationAssociatedInterfaces()); }
  void BeginNavigation(std::unique_ptr<WebNavigationInfo> info) override {
    if (!capture) { TestWebFrameClient::BeginNavigation(std::move(info)); return; }
    tokens.push_back(info->url_request.AuxInputContinuation());
    methods.push_back(info->url_request.HttpMethod().Utf8());
    during_input.push_back(AuxInputNavigationScope::CurrentToken().has_value());
  }
  bool capture = false;
  AuxNavigationFrameHost host;
  std::vector<std::optional<base::UnguessableToken>> tokens;
  std::vector<std::string> methods;
  std::vector<bool> during_input;
};
// Observe actual widget delivery without canceling or replacing default actions.
class AuxNavigationInputRecorder final : public NativeEventListener {
 public:
  void Invoke(ExecutionContext*, Event* event) override {
    if (event->type() == event_type_names::kMousedown) {
      ++mouse_down_count;
    } else if (event->type() == event_type_names::kMouseup) {
      ++mouse_up_count;
    } else if (event->type() == event_type_names::kClick) {
      ++click_count;
    }
    all_trusted &= event->isTrusted();
  }

  unsigned mouse_down_count = 0;
  unsigned mouse_up_count = 0;
  unsigned click_count = 0;
  bool all_trusted = true;
};
class AuxInputNavigationTest : public SimTest {
 protected:
  std::unique_ptr<frame_test_helpers::TestWebFrameClient> CreateWebFrameClientForMainFrame() override {
    auto client = std::make_unique<AuxNavigationFrameClient>();
    client_ = client.get();
    return client;
  }
  void SetUp() override {
    SimTest::SetUp();
    ResizeView(gfx::Size(800, 600));
    SimRequest page("https://continuation.test/start", "text/html");
    LoadURL("https://continuation.test/start");
    page.Complete(R"HTML(<style>body { font: 16px/24px sans-serif; }</style>
      <a id="link" href="/next">Record 15</a>
      <form action="/filter" method="get"><input name="status" value="approved"><button id="get">Apply filter</button></form>
      <form action="/save" method="post"><input name="status" value="approved"><button id="post">Save</button></form>
      <button id="plain">No navigation</button>)HTML");
    Compositor().BeginFrame();
    GetWebFrameWidget().UpdateAllLifecyclePhases(DocumentUpdateReason::kTest);
    GetWebFrameWidget().SetFocus(true);
    client_->capture = true;
  }
  void Click(const char* id, std::optional<base::UnguessableToken> token) {
    auto* node = GetDocument().getElementById(AtomicString(id));
    ASSERT_TRUE(node);
    auto* rect = node->GetBoundingClientRect();
    const auto* style = node->GetComputedStyle();
    ASSERT_TRUE(style);
    const gfx::PointF point(rect->x() + rect->width() / 2,
                            rect->y() + rect->height() / 2);
    SCOPED_TRACE(testing::Message()
                 << "target=" << id << " rect=(" << rect->x() << ","
                 << rect->y() << "," << rect->width() << "," << rect->height()
                 << ") center=(" << point.x() << "," << point.y()
                 << ") computed_font_size=" << style->FontSize());
    ASSERT_GT(rect->width(), 2);
    ASSERT_GT(rect->height(), 2);
    ASSERT_EQ(GetDocument().elementFromPoint(point.x(), point.y()), node);
    Persistent<AuxNavigationInputRecorder> delivered =
        MakeGarbageCollected<AuxNavigationInputRecorder>();
    node->addEventListener(event_type_names::kMousedown, delivered.Get(), false);
    node->addEventListener(event_type_names::kMouseup, delivered.Get(), false);
    node->addEventListener(event_type_names::kClick, delivered.Get(), false);
    for (auto type : {WebInputEvent::Type::kMouseDown, WebInputEvent::Type::kMouseUp}) {
      WebMouseEvent event(type, type == WebInputEvent::Type::kMouseDown ? WebInputEvent::kLeftButtonDown : WebInputEvent::kNoModifiers,
                          WebInputEvent::GetStaticTimeStampForTests());
      event.button = WebPointerProperties::Button::kLeft;
      event.click_count = 1;
      event.SetPositionInWidget(point);
      if (type == WebInputEvent::Type::kMouseUp) event.SetAuxInputContinuation(token);
      GetWebFrameWidget().HandleInputEvent(WebCoalescedInputEvent(event, ui::LatencyInfo()));
    }
    node->removeEventListener(event_type_names::kMousedown, delivered.Get(), false);
    node->removeEventListener(event_type_names::kMouseup, delivered.Get(), false);
    node->removeEventListener(event_type_names::kClick, delivered.Get(), false);
    EXPECT_EQ(delivered->mouse_down_count, 1u);
    EXPECT_EQ(delivered->mouse_up_count, 1u);
    EXPECT_EQ(delivered->click_count, 1u);
    EXPECT_TRUE(delivered->all_trusted);
  }
  raw_ptr<AuxNavigationFrameClient> client_ = nullptr;
};
TEST_F(AuxInputNavigationTest, RealLinkReleaseCarriesExactTicket) {
  const auto token = base::UnguessableToken::Create();
  const auto document = MainFrame().GetFrame()->GetDocumentToken();
  Click("link", token);
  base::RunLoop().RunUntilIdle();
  ASSERT_EQ(client_->tokens.size(), 1u);
  EXPECT_EQ(client_->tokens[0], token);
  EXPECT_EQ(client_->methods[0], "GET");
  ASSERT_EQ(client_->host.completions.size(), 1u);
  EXPECT_EQ(client_->host.completions[0].token, token);
  EXPECT_EQ(client_->host.completions[0].document, document);
  EXPECT_TRUE(client_->host.completions[0].requested);
  EXPECT_FALSE(AuxInputNavigationScope::CurrentToken());
}
TEST_F(AuxInputNavigationTest, DelayedGetFormRetainsOnlyOriginalInputTicket) {
  const auto token = base::UnguessableToken::Create();
  Click("get", token);
  EXPECT_FALSE(AuxInputNavigationScope::CurrentToken());
  base::RunLoop().RunUntilIdle();
  ASSERT_EQ(client_->tokens.size(), 1u);
  EXPECT_EQ(client_->tokens[0], token);
  EXPECT_EQ(client_->methods[0], "GET");
  EXPECT_FALSE(client_->during_input[0]);
  ASSERT_EQ(client_->host.completions.size(), 1u);
  EXPECT_TRUE(client_->host.completions[0].requested);
}
TEST_F(AuxInputNavigationTest, DelayedPostFormRetainsOnlyOriginalInputTicket) {
  const auto token = base::UnguessableToken::Create();
  Click("post", token);
  base::RunLoop().RunUntilIdle();
  ASSERT_EQ(client_->tokens.size(), 1u);
  EXPECT_EQ(client_->tokens[0], token);
  EXPECT_EQ(client_->methods[0], "POST");
  EXPECT_FALSE(client_->during_input[0]);
  ASSERT_EQ(client_->host.completions.size(), 1u);
  EXPECT_TRUE(client_->host.completions[0].requested);
}
TEST_F(AuxInputNavigationTest, UnchangedReleaseDoesNotTagLaterPersonNavigation) {
  const auto token = base::UnguessableToken::Create();
  Click("plain", token);
  base::RunLoop().RunUntilIdle();
  EXPECT_TRUE(client_->tokens.empty());
  ASSERT_EQ(client_->host.completions.size(), 1u);
  EXPECT_FALSE(client_->host.completions[0].requested);
  Click("link", std::nullopt);
  base::RunLoop().RunUntilIdle();
  ASSERT_EQ(client_->tokens.size(), 1u);
  EXPECT_FALSE(client_->tokens[0]);
  EXPECT_EQ(client_->host.completions.size(), 1u);
}
TEST_F(AuxInputNavigationTest, UntaggedNestedInputCannotBorrowOuterTicket) {
  const auto token = base::UnguessableToken::Create();
  AuxInputNavigationScope outer(*MainFrame().GetFrame(), token);
  {
    AuxInputNavigationScope untagged(*MainFrame().GetFrame(), std::nullopt);
    ResourceRequest resource(KURL("https://continuation.test/other"));
    FrameLoadRequest request(GetDocument().domWindow(), resource);
    EXPECT_FALSE(request.GetResourceRequest().AuxInputContinuation());
  }
  EXPECT_EQ(AuxInputNavigationScope::CurrentToken(), token);
}
TEST_F(AuxInputNavigationTest, ScheduledRequestCannotBorrowAReplacementInputTicket) {
  const auto original = base::UnguessableToken::Create();
  const auto unrelated = base::UnguessableToken::Create();
  ResourceRequest resource(KURL("https://continuation.test/save"));
  resource.SetAuxInputContinuation(original);
  AuxInputNavigationScope other_input(*MainFrame().GetFrame(), unrelated);
  FrameLoadRequest scheduled(GetDocument().domWindow(), resource);
  EXPECT_EQ(scheduled.GetResourceRequest().AuxInputContinuation(), original);
  EXPECT_EQ(AuxInputNavigationScope::CurrentToken(), unrelated);
}
}  // namespace blink
