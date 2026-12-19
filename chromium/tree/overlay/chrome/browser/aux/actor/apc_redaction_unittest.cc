// Copyright 2026 The Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/aux/actor/apc_redaction.h"

#include <string>

#include "components/optimization_guide/proto/features/common_quality_data.pb.h"
#include "testing/gtest/include/gtest/gtest.h"

namespace aux::actor {
namespace {

namespace proto = optimization_guide::proto;

constexpr char kCard[] = "4242424242424242";

proto::ContentNode* AddControl(proto::ContentNode& parent,
                               int id,
                               proto::FormControlType type,
                               const std::string& value) {
  proto::ContentNode* node = parent.add_children_nodes();
  proto::ContentAttributes* attributes = node->mutable_content_attributes();
  attributes->set_common_ancestor_dom_node_id(id);
  attributes->set_attribute_type(proto::CONTENT_ATTRIBUTE_FORM_CONTROL);
  proto::FormControlData* data = attributes->mutable_form_control_data();
  data->set_form_control_type(type);
  data->set_field_value(value);
  // The control's internal editor, which repeats the value.
  proto::ContentNode* editor = node->add_children_nodes();
  editor->mutable_content_attributes()->set_common_ancestor_dom_node_id(id + 100);
  editor->mutable_content_attributes()->mutable_text_data()->set_text_content(
      value);
  return node;
}

proto::FormControlData& Data(proto::ContentNode* node) {
  return *node->mutable_content_attributes()->mutable_form_control_data();
}

// A checkout page: a name field, a password, a card number, a card-expiry
// select, a submit button with a label, and a payment iframe.
proto::AnnotatedPageContent Checkout() {
  proto::AnnotatedPageContent apc;
  apc.mutable_main_frame_data()
      ->mutable_document_identifier()
      ->set_serialized_token("D1");
  apc.mutable_main_frame_data()
      ->mutable_frame_interaction_info()
      ->mutable_selection()
      ->set_selected_text(kCard);
  proto::ContentNode& root = *apc.mutable_root_node();
  root.mutable_content_attributes()->set_common_ancestor_dom_node_id(1);

  AddControl(root, 5, proto::FORM_CONTROL_TYPE_INPUT_TEXT, "Ada");
  proto::ContentNode* password =
      AddControl(root, 6, proto::FORM_CONTROL_TYPE_INPUT_PASSWORD, "");
  Data(password).set_redaction_decision(
      proto::REDACTION_DECISION_REDACTED_HAS_BEEN_PASSWORD);
  proto::ContentNode* card =
      AddControl(root, 7, proto::FORM_CONTROL_TYPE_INPUT_TEXT, kCard);
  Data(card).add_coarse_autofill_field_type(
      proto::COARSE_AUTOFILL_FIELD_TYPE_CREDIT_CARD);
  proto::ContentNode* expiry =
      AddControl(root, 8, proto::FORM_CONTROL_TYPE_SELECT_ONE, "12");
  Data(expiry).add_coarse_autofill_field_type(
      proto::COARSE_AUTOFILL_FIELD_TYPE_CREDIT_CARD);
  proto::SelectOption* option = Data(expiry).add_select_options();
  option->set_value("12");
  option->set_is_selected(true);
  proto::ContentNode* agree =
      AddControl(root, 9, proto::FORM_CONTROL_TYPE_INPUT_CHECKBOX, "on");
  Data(agree).set_is_checked(true);
  AddControl(root, 10, proto::FORM_CONTROL_TYPE_BUTTON_SUBMIT, "Pay now");

  proto::ContentNode* iframe = root.add_children_nodes();
  iframe->mutable_content_attributes()->set_common_ancestor_dom_node_id(11);
  iframe->mutable_content_attributes()->set_attribute_type(
      proto::CONTENT_ATTRIBUTE_IFRAME);
  proto::FrameData* frame = iframe->mutable_content_attributes()
                                ->mutable_iframe_data()
                                ->mutable_frame_data();
  frame->mutable_document_identifier()->set_serialized_token("D2");
  frame->mutable_frame_interaction_info()->mutable_selection()->set_selected_text(
      kCard);
  proto::ContentNode* framed_card =
      AddControl(*iframe, 3, proto::FORM_CONTROL_TYPE_INPUT_TELEPHONE, kCard);
  Data(framed_card)
      .set_redaction_decision(
          proto::REDACTION_DECISION_REDACTED_IS_SENSITIVE_PAYMENT_FIELD);
  return apc;
}

TEST(AuxActorRefTest, RoundTrips) {
  EXPECT_EQ(MakeRef("D1", 42), "D1:42");
  std::optional<Ref> ref = ParseRef("D1:42");
  ASSERT_TRUE(ref);
  EXPECT_EQ(ref->document_identifier, "D1");
  EXPECT_EQ(ref->dom_node_id, 42);
}

TEST(AuxActorRefTest, RejectsMalformed) {
  for (const char* bad : {"", "42", ":42", "D1:", "D1:x", "D1:-1", "D1:4 2"}) {
    EXPECT_FALSE(ParseRef(bad)) << bad;
  }
}

TEST(AuxActorRedactionTest, BlanksOnlyThePasswordAndListsIt) {
  proto::AnnotatedPageContent apc = Checkout();
  const std::vector<Redaction> redactions = Redact(apc);

  ASSERT_EQ(redactions.size(), 1u);
  EXPECT_EQ(redactions[0].ref, "D1:6");
  EXPECT_EQ(redactions[0].reason, "password");
}

// The agent acts for the owner, whose card it is.
TEST(AuxActorRedactionTest, CardNumbersAreReadAsThePageShowsThem) {
  proto::AnnotatedPageContent apc = Checkout();
  Redact(apc);
  EXPECT_EQ(ReadControl(apc, Ref{"D1", 7})->value, kCard);
  EXPECT_FALSE(ReadControl(apc, Ref{"D1", 7})->redacted);
  EXPECT_EQ(ReadControl(apc, Ref{"D1", 8})->value, "12");
  EXPECT_EQ(apc.root_node()
                .children_nodes(6)
                .content_attributes()
                .iframe_data()
                .frame_data()
                .frame_interaction_info()
                .selection()
                .selected_text(),
            kCard);
}

TEST(AuxActorRedactionTest, DropsValueChildrenButKeepsButtonLabels) {
  proto::AnnotatedPageContent apc = Checkout();
  Redact(apc);
  const proto::ContentNode& root = apc.root_node();
  // Text input: value kept, editor dropped.
  EXPECT_EQ(root.children_nodes(0).content_attributes().form_control_data()
                .field_value(),
            "Ada");
  EXPECT_EQ(root.children_nodes(0).children_nodes_size(), 0);
  // Submit button: its label stays.
  EXPECT_EQ(root.children_nodes(5).children_nodes_size(), 1);
  // The expiry select keeps its selection and loses its children.
  EXPECT_TRUE(root.children_nodes(3)
                  .content_attributes()
                  .form_control_data()
                  .select_options(0)
                  .is_selected());
  EXPECT_EQ(root.children_nodes(3).children_nodes_size(), 0);
}

TEST(AuxActorRedactionTest, ClearsSelectionOnlyWhereSomethingWasBlanked) {
  proto::AnnotatedPageContent apc = Checkout();
  Redact(apc);
  EXPECT_TRUE(apc.main_frame_data()
                  .frame_interaction_info()
                  .selection()
                  .selected_text()
                  .empty());

  proto::AnnotatedPageContent plain;
  plain.mutable_main_frame_data()->mutable_document_identifier()->set_serialized_token("D1");
  plain.mutable_main_frame_data()
      ->mutable_frame_interaction_info()
      ->mutable_selection()
      ->set_selected_text("hello");
  AddControl(*plain.mutable_root_node(), 5, proto::FORM_CONTROL_TYPE_INPUT_TEXT,
             "Ada");
  EXPECT_TRUE(Redact(plain).empty());
  EXPECT_EQ(plain.main_frame_data().frame_interaction_info().selection().selected_text(),
            "hello");
}

TEST(AuxActorRedactionTest, ReadsControlsBackFromTheRedactedCopy) {
  proto::AnnotatedPageContent apc = Checkout();
  Redact(apc);

  std::optional<ControlState> name = ReadControl(apc, Ref{"D1", 5});
  ASSERT_TRUE(name);
  EXPECT_EQ(name->value, "Ada");
  EXPECT_FALSE(name->redacted);
  EXPECT_FALSE(name->checked);

  std::optional<ControlState> password = ReadControl(apc, Ref{"D1", 6});
  ASSERT_TRUE(password);
  EXPECT_EQ(password->value, "");
  EXPECT_TRUE(password->redacted);

  std::optional<ControlState> agree = ReadControl(apc, Ref{"D1", 9});
  ASSERT_TRUE(agree);
  EXPECT_EQ(agree->checked, true);

  // Inside the iframe, by its own document.
  std::optional<ControlState> framed = ReadControl(apc, Ref{"D2", 3});
  ASSERT_TRUE(framed);
  EXPECT_EQ(framed->value, kCard);
  // The same node id in the wrong document is not found.
  EXPECT_FALSE(ReadControl(apc, Ref{"D1", 3}));
  // Not a control.
  EXPECT_FALSE(ReadControl(apc, Ref{"D1", 1}));
}

proto::AnnotatedPageContent PlainPage() {
  proto::AnnotatedPageContent apc;
  apc.mutable_main_frame_data()->mutable_document_identifier()->set_serialized_token(
      "D1");
  apc.mutable_root_node()->mutable_content_attributes()->set_common_ancestor_dom_node_id(1);
  return apc;
}

proto::ContentNode* AddText(proto::ContentNode& parent, int id,
                            const std::string& text) {
  proto::ContentNode* node = parent.add_children_nodes();
  node->mutable_content_attributes()->set_common_ancestor_dom_node_id(id);
  node->mutable_content_attributes()->mutable_text_data()->set_text_content(text);
  return node;
}

TEST(AuxActorRedactionTest, ReadsTheExactSelectedValueFromThisDocument) {
  proto::AnnotatedPageContent apc = PlainPage();
  auto& data = Data(AddControl(*apc.mutable_root_node(), 5,
                               proto::FORM_CONTROL_TYPE_SELECT_ONE, ""));
  auto* empty = data.add_select_options();
  empty->set_text("Choose a language");
  empty->set_value("");
  auto* german = data.add_select_options();
  german->set_text("Deutsch");
  german->set_value("de");
  german->set_is_selected(true);
  Redact(apc);
  const Ref ref{"D1", 5};
  ASSERT_TRUE(ReadControl(apc, ref));
  EXPECT_EQ(ReadControl(apc, ref)->value, "de");
  EXPECT_FALSE(ReadControl(apc, Ref{"different-document", 5}));

  german->set_is_selected(false);
  EXPECT_FALSE(ReadControl(apc, ref));
  empty->set_is_selected(true);
  ASSERT_TRUE(ReadControl(apc, ref));
  EXPECT_EQ(ReadControl(apc, ref)->value, "");
  data.set_form_control_type(proto::FORM_CONTROL_TYPE_SELECT_MULTIPLE);
  german->set_is_selected(true);
  EXPECT_FALSE(ReadControl(apc, ref));
}

TEST(AuxActorRedactionTest, ReadsCardNumbersInFieldsOptionsTextAndSelection) {
  proto::AnnotatedPageContent apc = PlainPage();
  auto& data = Data(AddControl(*apc.mutable_root_node(), 5,
                               proto::FORM_CONTROL_TYPE_SELECT_ONE, ""));
  auto* option = data.add_select_options();
  option->set_value(kCard);
  option->set_text("My payment card");
  option->set_is_selected(true);
  AddControl(*apc.mutable_root_node(), 6, proto::FORM_CONTROL_TYPE_INPUT_TEXT,
             "4111 1111 1111 1111");
  const std::string text =
      "Paying with 5500-0000-0000-0004 or 4111111111111111 today";
  AddText(*apc.mutable_root_node(), 7, text);
  apc.mutable_main_frame_data()
      ->mutable_frame_interaction_info()
      ->mutable_selection()
      ->set_selected_text("card 4111 1111 1111 1111 exp");
  EXPECT_TRUE(Redact(apc).empty());
  EXPECT_EQ(ReadControl(apc, Ref{"D1", 5})->value, kCard);
  EXPECT_EQ(ReadControl(apc, Ref{"D1", 6})->value, "4111 1111 1111 1111");
  EXPECT_EQ(apc.root_node().children_nodes(2).content_attributes().text_data()
                .text_content(),
            text);
  EXPECT_EQ(apc.main_frame_data().frame_interaction_info().selection().selected_text(),
            "card 4111 1111 1111 1111 exp");
}

TEST(AuxActorRedactionTest, BlanksAPasswordFieldAPCDidNotMark) {
  proto::AnnotatedPageContent apc = PlainPage();
  AddControl(*apc.mutable_root_node(), 5, proto::FORM_CONTROL_TYPE_INPUT_PASSWORD,
             "hunter2");
  const std::vector<Redaction> redactions = Redact(apc);
  ASSERT_EQ(redactions.size(), 1u);
  EXPECT_EQ(redactions[0].reason, "password");
  EXPECT_EQ(apc.SerializeAsString().find("hunter2"), std::string::npos);
  EXPECT_TRUE(ReadControl(apc, Ref{"D1", 5})->redacted);
}

// A field at (100, 50) DIPs, 200 x 20, is (200, 100) 400 x 40 in a retina
// page's APC; on the viewport's picture (DIP-sized) it is back where it shows.
TEST(AuxActorRedactionTest, PlacesRetinaBoxesOnTheViewportPicture) {
  const gfx::Size viewport(1000, 800);
  EXPECT_EQ(BoxOnPicture(gfx::Rect(200, 100, 400, 40), viewport, 2.0f, viewport)
                .ToString(),
            gfx::Rect(100, 50, 200, 20).ToString());
  EXPECT_EQ(BoxOnPicture(gfx::Rect(100, 50, 200, 20), viewport, 1.0f, viewport)
                .ToString(),
            gfx::Rect(100, 50, 200, 20).ToString());
  // Outward: an odd device-pixel edge still covers the whole field.
  EXPECT_EQ(
      BoxOnPicture(gfx::Rect(201, 101, 3, 3), viewport, 2.0f, viewport)
          .ToString(),
      gfx::Rect(100, 50, 2, 2).ToString());
  EXPECT_TRUE(BoxOnPicture(gfx::Rect(0, 0, 10, 10), gfx::Size(), 2.0f, viewport)
                  .IsEmpty());
}

// The daemon's role and name, so a ref can be checked at the time of use.
TEST(AuxActorTargetsTest, DescribesControlsAsTheDaemonRendersThem) {
  proto::AnnotatedPageContent apc = Checkout();
  Redact(apc);
  // A label for the name field, and an ARIA switch on a button.
  proto::ContentNode* label = apc.mutable_root_node()->add_children_nodes();
  label->mutable_content_attributes()->set_common_ancestor_dom_node_id(20);
  label->mutable_content_attributes()->set_label_for_dom_node_id(5);
  label->add_children_nodes()
      ->mutable_content_attributes()
      ->mutable_text_data()
      ->set_text_content("  Full   name ");
  proto::ContentNode* toggle =
      AddControl(*apc.mutable_root_node(), 21,
                 proto::FORM_CONTROL_TYPE_BUTTON_BUTTON, "Dark mode");
  toggle->mutable_content_attributes()->set_aria_role(proto::AX_ROLE_SWITCH);

  const auto targets = DescribeTargets(apc);
  EXPECT_EQ(targets.at("D1:5").role, "textbox");
  EXPECT_EQ(targets.at("D1:5").name, "Full name");
  EXPECT_EQ(targets.at("D1:10").role, "button");
  EXPECT_EQ(targets.at("D1:10").name, "Pay now");
  EXPECT_EQ(targets.at("D1:9").role, "checkbox");
  EXPECT_EQ(targets.at("D1:21").role, "switch");
  EXPECT_EQ(targets.at("D2:3").role, "textbox");

  EXPECT_TRUE(Matches(targets.at("D1:10"), "Button", "pay  NOW"));
  EXPECT_FALSE(Matches(targets.at("D1:10"), "link", "Pay now"));
  EXPECT_EQ(FindUnique(targets, "D1", "button", "Pay now"), "D1:10");
  EXPECT_EQ(FindUnique(targets, "D2", "button", "Pay now"), std::nullopt);
  const std::map<std::string, TargetInfo> moved = {
      {"D1:4", {"textbox", "Address"}}, {"D1:5", {"textbox", "Address"}},
      {"D2:2", {"textbox", "Address"}}, {"D2:3", {"textbox", "Other"}}};
  EXPECT_EQ(FindUnique(moved, "D1", "textbox", "Address"), std::nullopt);
  EXPECT_EQ(FindUnique(moved, "D2", "textbox", "Address"), "D2:2");
  EXPECT_EQ(FindUnique(moved, "D3", "textbox", "Address"), std::nullopt);
}

TEST(AuxActorTargetsTest, ScopesMatchAndDisambiguateControlsByRow) {
  proto::AnnotatedPageContent apc = PlainPage();
  auto add_row = [&](int row_id, const std::string& label, int button_id) {
    proto::ContentNode* row = apc.mutable_root_node()->add_children_nodes();
    row->mutable_content_attributes()->set_common_ancestor_dom_node_id(row_id);
    row->mutable_content_attributes()->set_attribute_type(
        proto::CONTENT_ATTRIBUTE_TABLE_ROW);
    AddText(*row, row_id + 1, label);
    AddControl(*row, button_id, proto::FORM_CONTROL_TYPE_BUTTON_BUTTON,
               "Delete");
  };
  add_row(10, "Order #41 Ada", 12);
  add_row(20, "Order #42 Grace", 22);

  const auto targets = DescribeTargets(apc);
  ASSERT_TRUE(targets.contains("D1:12"));
  ASSERT_TRUE(targets.contains("D1:22"));
  EXPECT_EQ(FindUnique(targets, "D1", "button", "Delete"), std::nullopt);
  EXPECT_EQ(FindUnique(targets, "D1", "button", "Delete", "row", "Order #42"),
            "D1:22");
  EXPECT_EQ(FindUnique(targets, "D1", "button", "Delete", "row", "order #41"),
            "D1:12");
  EXPECT_FALSE(
      Matches(targets.at("D1:12"), "button", "Delete", "row", "Order #42"));
  EXPECT_TRUE(
      Matches(targets.at("D1:22"), "button", "Delete", "row", "Order #42"));
  EXPECT_EQ(FindUnique(targets, "D1", "button", "Delete", "row", "Order #99"),
            std::nullopt);
  EXPECT_EQ(
      FindUnique(targets, "D1", "button", "Delete", "dialog", "Order #42"),
      std::nullopt);
}

TEST(AuxActorTargetsTest, ReadsAnEditorBackAsItsText) {
  proto::AnnotatedPageContent apc;
  apc.mutable_main_frame_data()->mutable_document_identifier()->set_serialized_token("D1");
  proto::ContentNode* editor = apc.mutable_root_node()->add_children_nodes();
  editor->mutable_content_attributes()->set_common_ancestor_dom_node_id(4);
  editor->mutable_content_attributes()
      ->mutable_interaction_info()
      ->add_clickability_reasons(proto::CLICKABILITY_REASON_EDITABLE);
  editor->add_children_nodes()->mutable_content_attributes()->mutable_text_data()->set_text_content("Hello ");
  editor->add_children_nodes()->mutable_content_attributes()->mutable_text_data()->set_text_content("world");
  Redact(apc);
  const auto state = ReadControl(apc, Ref{"D1", 4});
  ASSERT_TRUE(state);
  EXPECT_EQ(state->value, "Hello world");
  EXPECT_FALSE(state->checked);
}

TEST(AuxActorTargetsTest, KeepsOnlyWhatIsOnScreen) {
  proto::AnnotatedPageContent apc;
  proto::ContentNode& root = *apc.mutable_root_node();
  auto add = [](proto::ContentNode& parent, int id, int height) {
    proto::ContentNode* node = parent.add_children_nodes();
    node->mutable_content_attributes()->set_common_ancestor_dom_node_id(id);
    auto* box = node->mutable_content_attributes()
                    ->mutable_geometry()
                    ->mutable_visible_bounding_box();
    box->set_width(100);
    box->set_height(height);
    return node;
  };
  proto::ContentNode* shown = add(root, 2, 20);
  shown->add_children_nodes()->mutable_content_attributes()->mutable_text_data()->set_text_content("seen");
  proto::ContentNode* hidden = add(root, 3, 0);
  hidden->add_children_nodes()->mutable_content_attributes()->mutable_text_data()->set_text_content("unseen");
  proto::ContentNode* wrapper = add(root, 4, 0);
  add(*wrapper, 5, 10);
  KeepViewport(apc);
  ASSERT_EQ(root.children_nodes_size(), 2);
  EXPECT_EQ(root.children_nodes(0).content_attributes().common_ancestor_dom_node_id(), 2);
  EXPECT_EQ(root.children_nodes(0).children_nodes_size(), 1);
  EXPECT_EQ(root.children_nodes(1).content_attributes().common_ancestor_dom_node_id(), 4);
  EXPECT_EQ(root.children_nodes(1).children_nodes_size(), 1);
}

TEST(AuxActorTargetsTest, ContentHashDetectsChangesAndIgnoresOffscreenInViewportScope) {
  auto make_page = [](const char* visible_text, const char* offscreen_text) {
    proto::AnnotatedPageContent apc;
    proto::ContentNode& root = *apc.mutable_root_node();
    auto add = [&](int id, int height, const char* text) {
      proto::ContentNode* node = root.add_children_nodes();
      node->mutable_content_attributes()->set_common_ancestor_dom_node_id(id);
      auto* box = node->mutable_content_attributes()
                      ->mutable_geometry()
                      ->mutable_visible_bounding_box();
      box->set_width(100);
      box->set_height(height);
      node->add_children_nodes()
          ->mutable_content_attributes()
          ->mutable_text_data()
          ->set_text_content(text);
    };
    add(2, 20, visible_text);
    add(3, 0, offscreen_text);
    return apc;
  };

  proto::AnnotatedPageContent a = make_page("hello", "offscreen-1");
  proto::AnnotatedPageContent b = make_page("hello", "offscreen-2");
  proto::AnnotatedPageContent c = make_page("world", "offscreen-1");

  const std::string full_a = ContentHashHex(a.SerializeAsString());
  const std::string full_b = ContentHashHex(b.SerializeAsString());
  EXPECT_EQ(full_a.size(), 64u);
  EXPECT_EQ(full_a, ContentHashHex(a.SerializeAsString()));
  EXPECT_NE(full_a, full_b);

  KeepViewport(a);
  KeepViewport(b);
  KeepViewport(c);
  const std::string view_a = ContentHashHex(a.SerializeAsString());
  const std::string view_b = ContentHashHex(b.SerializeAsString());
  const std::string view_c = ContentHashHex(c.SerializeAsString());
  EXPECT_EQ(view_a, view_b);
  EXPECT_NE(view_a, view_c);
}

}  // namespace
}  // namespace aux::actor
