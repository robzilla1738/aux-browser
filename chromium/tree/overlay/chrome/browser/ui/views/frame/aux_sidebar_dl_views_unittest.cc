// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdlib>
#include <functional>
#include <memory>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "base/callback_list.h"
#include "base/files/file_path.h"
#include "base/files/file_util.h"
#include "base/functional/callback_helpers.h"
#include "base/i18n/rtl.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/stringprintf.h"
#include "base/strings/utf_string_conversions.h"
#include "base/test/bind.h"
#include "base/test/icu_test_util.h"
#include "base/time/time.h"
#include "cc/paint/paint_flags.h"
#include "chrome/browser/aux/organization/organization_model.h"
#include "chrome/browser/aux/organization/organization_profile_service.h"
#include "chrome/browser/aux/organization/organization_service.h"
#include "chrome/browser/bookmarks/bookmark_model_factory.h"
#include "chrome/browser/themes/aux_theme_editor.h"
#include "chrome/browser/themes/aux_theme_presets.h"
#include "chrome/browser/ui/browser_window/public/browser_window_features.h"
#include "chrome/browser/ui/browser_window/test/mock_browser_window_interface.h"
#include "chrome/browser/ui/color/chrome_color_id.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/tabs/test_tab_strip_model_delegate.h"
#include "chrome/browser/ui/views/frame/aux_cross_section_drag_preview.h"
#include "chrome/browser/ui/views/frame/aux_downloads_shelf.h"
#include "chrome/browser/ui/views/frame/aux_folder_box.h"
#include "chrome/browser/ui/views/frame/aux_sidebar_contents_view.h"
#include "chrome/browser/ui/views/frame/aux_frame_metrics.h"
#include "chrome/browser/ui/views/frame/aux_organization_tree_view.h"
#include "chrome/browser/ui/views/frame/aux_organization_window_delegate.h"
#include "chrome/browser/ui/views/frame/aux_pins_section.h"
#include "chrome/browser/ui/views/frame/aux_popup_surface.h"
#include "chrome/browser/ui/views/frame/aux_section_view.h"
#include "chrome/browser/ui/views/frame/aux_vertical_bookmark_row_view.h"
#include "chrome/browser/ui/views/frame/aux_vertical_tab_bookmark_expansion.h"
#include "chrome/browser/ui/views/frame/aux_vertical_tab_bookmarks_view.h"
#include "chrome/grit/generated_resources.h"
#include "chrome/test/base/testing_profile.h"
#include "chrome/test/views/chrome_views_test_base.h"
#include "components/bookmarks/browser/bookmark_model.h"
#include "components/bookmarks/browser/bookmark_node.h"
#include "components/bookmarks/test/bookmark_test_helpers.h"
#include "components/download/public/common/mock_download_item.h"
#include "components/prefs/pref_service.h"
#include "content/public/test/mock_download_manager.h"
#include "testing/gmock/include/gmock/gmock.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "third_party/skia/include/core/SkBitmap.h"
#include "third_party/skia/include/core/SkCanvas.h"
#include "third_party/skia/include/core/SkColor.h"
#include "third_party/skia/include/core/SkRRect.h"
#include "ui/accessibility/ax_enums.mojom.h"
#include "ui/accessibility/ax_node_data.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/models/image_model.h"
#include "ui/color/color_id.h"
#include "ui/color/color_provider.h"
#include "ui/color/color_provider_key.h"
#include "ui/compositor/canvas_painter.h"
#include "ui/compositor/layer.h"
#include "ui/compositor/layer_animator.h"
#include "ui/events/event.h"
#include "ui/events/keycodes/keyboard_codes.h"
#include "ui/events/types/event_type.h"
#include "ui/gfx/animation/animation_test_api.h"
#include "ui/gfx/scoped_animation_duration_scale_mode.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/codec/png_codec.h"
#include "ui/gfx/font_list.h"
#include "ui/gfx/geometry/point.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/geometry/rounded_corners_f.h"
#include "ui/gfx/geometry/size.h"
#include "ui/gfx/geometry/skia_conversions.h"
#include "ui/gfx/geometry/vector2d.h"
#include "ui/gfx/image/image_skia.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/controls/label.h"
#include "ui/views/controls/scroll_view.h"
#include "ui/views/layout/box_layout.h"
#include "ui/views/paint_info.h"
#include "ui/views/test/views_test_utils.h"
#include "ui/views/view.h"
#include "ui/views/view_observer.h"
#include "ui/views/view_utils.h"
#include "ui/views/widget/widget.h"
#include "url/gurl.h"

namespace aux {
namespace {

using ::testing::_;
using ::testing::NiceMock;
using ::testing::Return;
using ::testing::ReturnRef;

constexpr char kTestSpaceId[] = "00000000-0000-4000-8000-000000000001";
constexpr char kTestFolderId[] = "00000000-0000-4000-8000-000000000101";

class AuxThemedTestWidget final : public views::Widget {
 public:
  void ApplyProvider(std::unique_ptr<ui::ColorProvider> provider,
                     ui::ColorProviderKey::ColorMode mode) {
    provider_ = std::move(provider);
    SetColorModeOverride(mode);
    ThemeChanged();
  }

  const ui::ColorProvider* GetColorProvider() const override {
    return provider_ ? provider_.get() : views::Widget::GetColorProvider();
  }

 private:
  std::unique_ptr<ui::ColorProvider> provider_;
};

std::unique_ptr<ui::ColorProvider> BuildAuxProvider(Profile* profile,
                                                    std::string_view space_id,
                                                    bool dark) {
  auto provider = std::make_unique<ui::ColorProvider>();
  ui::ColorProviderKey key;
  key.color_mode = dark ? ui::ColorProviderKey::ColorMode::kDark
                        : ui::ColorProviderKey::ColorMode::kLight;
  if (profile && !space_id.empty()) {
    key = aux_theme::DecorateColorProviderKey(profile, std::move(key), space_id);
  }
  aux_theme::AddDefaultColorMixers(provider.get(), key);
  if (key.custom_theme) {
    key.custom_theme->AddColorMixers(provider.get(), key);
  }
  provider->GenerateColorMapForTesting();
  return provider;
}

// Composites a Views subtree at 2x Retina scale, including layer-backed child
// views (which views::View::Paint intentionally skips) with their layer
// opacity, transform, clip, and rounded corners.
void PaintLayerRoot(views::View* view, SkCanvas* out, float scale) {
  if (!view || !view->GetVisible() || view->size().IsEmpty()) {
    return;
  }
  const ui::Layer* layer = view->layer();
  const float opacity = layer ? layer->opacity() : 1.f;
  if (opacity <= 0.001f) {
    return;
  }

  out->save();
  if (layer) {
    const gfx::Transform& t = layer->transform();
    if (!t.IsIdentity()) {
      out->concat(gfx::TransformToFlattenedSkMatrix(t));
    }
    const gfx::RoundedCornersF r = layer->rounded_corner_radii();
    if (!r.IsEmpty()) {
      SkRRect rr;
      const std::array<SkVector, 4> radii = {{
          {r.upper_left(), r.upper_left()},
          {r.upper_right(), r.upper_right()},
          {r.lower_right(), r.lower_right()},
          {r.lower_left(), r.lower_left()},
      }};
      rr.setRectRadii(
          SkRect::MakeWH(static_cast<float>(view->width()),
                         static_cast<float>(view->height())),
          radii.data());
      out->clipRRect(rr, true);
    } else if (layer->GetMasksToBounds()) {
      out->clipRect(SkRect::MakeWH(static_cast<float>(view->width()),
                                   static_cast<float>(view->height())));
    }
    const gfx::PointF scroll_offset = layer->CurrentScrollOffset();
    if (!scroll_offset.IsOrigin()) {
      out->translate(-scroll_offset.x(), -scroll_offset.y());
    }
    if (opacity < 0.999f) {
      out->saveLayerAlpha(nullptr,
                          static_cast<U8CPU>(std::clamp(opacity, 0.f, 1.f) *
                                             255.f));
    }
  }

  {
    SkBitmap self_bmp;
    {
      ui::CanvasPainter painter(&self_bmp, view->size(), scale,
                                SK_ColorTRANSPARENT, /*is_pixel_canvas=*/true);
      view->Paint(views::PaintInfo::CreateRootPaintInfo(painter.context(),
                                                        view->size()));
    }
    out->save();
    out->scale(1.f / scale, 1.f / scale);
    out->drawImage(self_bmp.asImage(), 0, 0);
    out->restore();
  }

  // Recurse into descendants: any descendant with its own layer was skipped by
  // view->Paint above, so paint it now at its accumulated offset.
  std::function<void(views::View*, gfx::Vector2d)> visit =
      [&](views::View* parent, gfx::Vector2d offset) {
        for (views::View* child : parent->children()) {
          if (!child->GetVisible()) {
            continue;
          }
          const gfx::Vector2d next = offset + child->bounds().OffsetFromOrigin();
          if (child->layer()) {
            out->save();
            out->translate(static_cast<float>(next.x()),
                           static_cast<float>(next.y()));
            PaintLayerRoot(child, out, scale);
            out->restore();
          } else {
            visit(child, next);
          }
        }
      };
  visit(view, gfx::Vector2d());

  if (layer && opacity < 0.999f) {
    out->restore();
  }
  out->restore();
}

SkBitmap RenderWithLayers2x(views::View* root, SkColor backdrop) {
  constexpr float kScale = 2.0f;
  SkBitmap bmp;
  bmp.allocN32Pixels(static_cast<int>(root->width() * kScale),
                     static_cast<int>(root->height() * kScale));
  SkCanvas canvas(bmp);
  canvas.clear(backdrop);
  canvas.scale(kScale, kScale);
  PaintLayerRoot(root, &canvas, kScale);
  return bmp;
}

struct SheetPanel {
  std::u16string title;
  SkBitmap image_2x;
};

void MaybeSaveSheet(std::string_view filename,
                    const std::vector<SheetPanel>& panels,
                    int columns,
                    SkColor bg,
                    SkColor text_color) {
  const char* dir = std::getenv("AUX_SIDEBAR_DL_RENDER_DIR");
  if (!dir || !*dir || panels.empty()) {
    return;
  }
  const int cols = std::max(1, columns);
  const int rows = (static_cast<int>(panels.size()) + cols - 1) / cols;
  int max_w = 0;
  int max_h = 0;
  for (const auto& p : panels) {
    max_w = std::max(max_w, p.image_2x.width());
    max_h = std::max(max_h, p.image_2x.height());
  }
  constexpr int kPad = 24;
  constexpr int kLabelH = 44;
  const int cell_w = max_w + kPad;
  const int cell_h = max_h + kLabelH + kPad;
  const int total_w = cols * cell_w + kPad;
  const int total_h = rows * cell_h + kPad;

  SkBitmap sheet;
  sheet.allocN32Pixels(total_w, total_h);
  SkCanvas sk_canvas(sheet);
  sk_canvas.clear(bg);

  gfx::Canvas gfx_canvas(gfx::Size(total_w, total_h), 1.0f, /*is_opaque=*/true);
  gfx_canvas.DrawColor(bg);
  const gfx::FontList label_font =
      gfx::FontList().Derive(12, gfx::Font::NORMAL, gfx::Font::Weight::MEDIUM);

  for (size_t i = 0; i < panels.size(); ++i) {
    const int col = static_cast<int>(i) % cols;
    const int row = static_cast<int>(i) / cols;
    const int x = kPad + col * cell_w;
    const int y = kPad + row * cell_h;
    gfx_canvas.DrawStringRectWithFlags(
        panels[i].title, label_font, text_color,
        gfx::Rect(x, y + 6, max_w, kLabelH - 8),
        gfx::Canvas::TEXT_ALIGN_LEFT | gfx::Canvas::NO_SUBPIXEL_RENDERING);
    gfx_canvas.DrawImageInt(
        gfx::ImageSkia::CreateFrom1xBitmap(panels[i].image_2x), x, y + kLabelH);
  }

  const SkBitmap final_bmp = gfx_canvas.GetBitmap();
  auto encoded = gfx::PNGCodec::EncodeBGRASkBitmap(final_bmp, false);
  ASSERT_TRUE(encoded.has_value());
  const base::FilePath out_dir = base::FilePath::FromUTF8Unsafe(dir);
  ASSERT_TRUE(base::CreateDirectory(out_dir));
  ASSERT_TRUE(base::WriteFile(out_dir.AppendASCII(filename), *encoded));
}

bool HasVisibleLabelDescendant(const views::View* view) {
  if (!view || !view->GetVisible()) {
    return false;
  }
  if (const auto* label = views::AsViewClass<views::Label>(view)) {
    if (!label->GetText().empty()) {
      return true;
    }
  }
  for (const views::View* child : view->children()) {
    if (HasVisibleLabelDescendant(child)) {
      return true;
    }
  }
  return false;
}

class InMemoryOrgStorage final : public organization::OrganizationStorage {
 public:
  bool IsCurrentOwner(std::string_view, std::string_view) const override {
    return true;
  }
  void Commit(std::unique_ptr<organization::Snapshot> snapshot,
              std::string profile_id,
              std::string owner_generation,
              uint64_t expected_revision,
              uint64_t new_revision,
              base::OnceCallback<void(organization::WriteReceipt)> done)
      override {
    organization::WriteReceipt receipt;
    receipt.outcome = organization::WriteOutcome::kCommitted;
    receipt.profile_id = std::move(profile_id);
    receipt.owner_generation = std::move(owner_generation);
    receipt.revision = new_revision;
    receipt.committed = std::move(snapshot);
    std::move(done).Run(std::move(receipt));
  }
};

class FakeOrganizationWindowDelegate final : public OrganizationWindowDelegate {
 public:
  explicit FakeOrganizationWindowDelegate(std::string space_id)
      : space_id_(std::move(space_id)) {}
  ~FakeOrganizationWindowDelegate() override = default;

  bool IsProjectionReady() const override { return true; }
  bool ShouldDisplayLogicalEntry(const std::string&) const override {
    return true;
  }
  std::string ActiveSpaceId() const override { return space_id_; }
  std::string SelectedLogicalTabId() const override { return {}; }
  bool SelectSpace(const std::string& id) override {
    space_id_ = id;
    return true;
  }
  void OpenLogicalTab(const std::string&,
                      base::OnceCallback<void(bool)> reply) override {
    std::move(reply).Run(true);
  }
  void UnloadLogicalTab(const std::string&,
                        base::OnceCallback<void(bool)> reply) override {
    std::move(reply).Run(true);
  }
  void ArchiveLogicalEntry(const std::string&,
                           base::OnceCallback<void(bool)> reply) override {
    std::move(reply).Run(true);
  }
  void SplitLogicalTabs(const std::string&,
                        const std::string&,
                        bool,
                        bool,
                        base::OnceCallback<void(bool)> reply) override {
    std::move(reply).Run(true);
  }
  base::CallbackListSubscription ObserveWindowState(
      base::RepeatingClosure callback) override {
    return window_state_.Add(std::move(callback));
  }
  base::CallbackListSubscription ObserveSelectionChanged(
      SelectionCallback callback) override {
    return selection_.Add(std::move(callback));
  }
  base::CallbackListSubscription ObservePageChanged(
      PageCallback callback) override {
    return page_.Add(std::move(callback));
  }
  base::CallbackListSubscription ObserveStatus(
      StatusCallback callback) override {
    return status_.Add(std::move(callback));
  }

 private:
  std::string space_id_;
  base::RepeatingClosureList window_state_;
  base::RepeatingCallbackList<void(bool, bool)> selection_;
  base::RepeatingCallbackList<void(const std::string&)> page_;
  base::RepeatingCallbackList<void(const std::u16string&, const std::string&)>
      status_;
};

class TestBrowserWindow final : public NiceMock<MockBrowserWindowInterface> {
 public:
  explicit TestBrowserWindow(Profile* profile) {
    ON_CALL(*this, GetProfile()).WillByDefault(Return(profile));
    ON_CALL(testing::Const(*this), GetProfile()).WillByDefault(Return(profile));
    ON_CALL(*this, GetWeakPtr()).WillByDefault([this]() {
      return weak_.GetWeakPtr();
    });
    ON_CALL(*this, GetFeatures()).WillByDefault(ReturnRef(features_));
    ON_CALL(testing::Const(*this), GetFeatures())
        .WillByDefault(ReturnRef(features_));
  }
  ~TestBrowserWindow() override = default;

 private:
  BrowserWindowFeatures features_;
  base::WeakPtrFactory<BrowserWindowInterface> weak_{this};
};

struct MockDownloadRecord {
  std::unique_ptr<NiceMock<download::MockDownloadItem>> item;
  std::string guid;
  base::FilePath target;
  GURL url;
  std::vector<GURL> url_chain;
  std::string suggested;
  std::string empty_str;
  base::Time start;
  base::Time end;
};

std::unique_ptr<MockDownloadRecord> MakeMockDownload(
    std::string guid,
    download::DownloadItem::DownloadState state,
    std::string target_path,
    std::string url_str,
    base::Time start_time,
    base::Time end_time,
    int64_t received_bytes,
    int64_t total_bytes) {
  auto rec = std::make_unique<MockDownloadRecord>();
  rec->item = std::make_unique<NiceMock<download::MockDownloadItem>>();
  rec->guid = std::move(guid);
  rec->target = base::FilePath::FromUTF8Unsafe(target_path);
  rec->url = GURL(url_str);
  rec->url_chain = {rec->url};
  rec->start = start_time;
  rec->end = end_time;

  auto* p = rec->item.get();
  ON_CALL(*p, GetGuid()).WillByDefault(ReturnRef(rec->guid));
  ON_CALL(*p, GetState()).WillByDefault(Return(state));
  ON_CALL(*p, IsTemporary()).WillByDefault(Return(false));
  ON_CALL(*p, IsTransient()).WillByDefault(Return(false));
  ON_CALL(*p, GetFileExternallyRemoved()).WillByDefault(Return(false));
  ON_CALL(*p, GetTargetFilePath()).WillByDefault(ReturnRef(rec->target));
  ON_CALL(*p, GetFullPath()).WillByDefault(ReturnRef(rec->target));
  ON_CALL(*p, GetForcedFilePath()).WillByDefault(ReturnRef(rec->target));
  ON_CALL(*p, GetFileNameToReportUser())
      .WillByDefault(Return(rec->target.BaseName()));
  ON_CALL(*p, GetSuggestedFilename()).WillByDefault(Return(std::string()));
  ON_CALL(*p, GetURL()).WillByDefault(ReturnRef(rec->url));
  ON_CALL(*p, GetOriginalUrl()).WillByDefault(ReturnRef(rec->url));
  ON_CALL(*p, GetReferrerUrl()).WillByDefault(ReturnRef(rec->url));
  ON_CALL(*p, GetTabUrl()).WillByDefault(ReturnRef(rec->url));
  ON_CALL(*p, GetTabReferrerUrl()).WillByDefault(ReturnRef(rec->url));
  ON_CALL(*p, GetUrlChain()).WillByDefault(ReturnRef(rec->url_chain));
  ON_CALL(*p, GetMimeType()).WillByDefault(Return(std::string()));
  ON_CALL(*p, GetOriginalMimeType()).WillByDefault(Return(std::string()));
  ON_CALL(*p, GetHash()).WillByDefault(ReturnRef(rec->empty_str));
  ON_CALL(*p, GetETag()).WillByDefault(ReturnRef(rec->empty_str));
  ON_CALL(*p, GetLastModifiedTime()).WillByDefault(ReturnRef(rec->empty_str));
  ON_CALL(*p, GetStartTime()).WillByDefault(Return(rec->start));
  ON_CALL(*p, GetEndTime()).WillByDefault(Return(rec->end));
  ON_CALL(*p, GetReceivedBytes()).WillByDefault(Return(received_bytes));
  ON_CALL(*p, GetTotalBytes()).WillByDefault(Return(total_bytes));
  ON_CALL(*p, IsPaused()).WillByDefault(Return(false));
  ON_CALL(*p, IsDangerous()).WillByDefault(Return(false));
  ON_CALL(*p, IsInsecure()).WillByDefault(Return(false));
  ON_CALL(*p, GetDangerType())
      .WillByDefault(Return(download::DOWNLOAD_DANGER_TYPE_NOT_DANGEROUS));
  ON_CALL(*p, GetLastReason())
      .WillByDefault(Return(download::DOWNLOAD_INTERRUPT_REASON_NONE));
  ON_CALL(*p, CanShowInFolder()).WillByDefault(Return(true));
  return rec;
}

class AuxSidebarDlViewsTest : public ChromeViewsTestBase {
 public:
  AuxSidebarDlViewsTest() = default;

  void SetUp() override {
    ChromeViewsTestBase::SetUp();
    TestingProfile::Builder builder;
    builder.AddTestingFactory(BookmarkModelFactory::GetInstance(),
                              BookmarkModelFactory::GetDefaultFactory());
    profile_ = builder.Build();
    profile_->GetPrefs()->SetString("aux.profile_id", "test-profile");
    bookmarks::test::WaitForBookmarkModelToLoad(
        BookmarkModelFactory::GetForBrowserContext(profile_.get()));
  }

  void TearDown() override {
    profile_.reset();
    ChromeViewsTestBase::TearDown();
  }

  std::unique_ptr<AuxThemedTestWidget> CreateThemedWidget(
      const gfx::Rect& bounds,
      std::unique_ptr<ui::ColorProvider> provider,
      bool dark) {
    auto widget = std::make_unique<AuxThemedTestWidget>();
    views::Widget::InitParams params =
        CreateParams(views::Widget::InitParams::CLIENT_OWNS_WIDGET,
                     views::Widget::InitParams::TYPE_WINDOW_FRAMELESS);
    params.bounds = bounds;
    widget->Init(std::move(params));
    widget->ApplyProvider(std::move(provider),
                          dark ? ui::ColorProviderKey::ColorMode::kDark
                               : ui::ColorProviderKey::ColorMode::kLight);
    widget->Show();
    return widget;
  }

  organization::Snapshot BuildSampleOrgSnapshot(size_t tab_count) {
    organization::Snapshot s;
    s.profile_id = "test-profile";
    organization::Space sp;
    sp.id = kTestSpaceId;
    sp.name = "Work";
    sp.order = 0;
    s.spaces.emplace(sp.id, std::move(sp));

    // Collapsed folder at index 1 so both slot and into-folder targets exist.
    for (size_t i = 0; i < tab_count; ++i) {
      if (i == 1) {
        organization::Entry folder;
        folder.id = kTestFolderId;
        folder.kind = organization::EntryKind::kFolder;
        folder.space_id = kTestSpaceId;
        folder.title = "Dev";
        folder.order = 1;
        folder.collapsed = true;
        s.entries.emplace(folder.id, std::move(folder));

        organization::Entry child;
        child.id = "00000000-0000-4000-8000-000000000201";
        child.kind = organization::EntryKind::kTab;
        child.space_id = kTestSpaceId;
        child.parent_id = kTestFolderId;
        child.title = "Docs";
        child.launch_url = "https://docs.example.test/";
        child.current_url = child.launch_url;
        child.order = 0;
        s.entries.emplace(child.id, std::move(child));
        continue;
      }
      organization::Entry tab;
      tab.id = base::StringPrintf("00000000-0000-4000-8000-%012zu", i + 10);
      tab.kind = organization::EntryKind::kTab;
      tab.space_id = kTestSpaceId;
      tab.title = "Tab " + base::NumberToString(i + 1);
      tab.launch_url = "https://tab" + base::NumberToString(i + 1) + ".test/";
      tab.current_url = tab.launch_url;
      tab.order = i;
      s.entries.emplace(tab.id, std::move(tab));
    }
    return s;
  }

 protected:
  std::unique_ptr<TestingProfile> profile_;
};

TEST_F(AuxSidebarDlViewsTest, DownloadsPlaceholderVsEmptyAcrossThemesStylesAndRtl) {
  auto disable_anim = gfx::AnimationTestApi::SetRichAnimationRenderMode(
      gfx::Animation::RichAnimationRenderMode::FORCE_DISABLED);

  auto dm_ptr = std::make_unique<NiceMock<content::MockDownloadManager>>();
  NiceMock<content::MockDownloadManager>* dm = dm_ptr.get();
  ON_CALL(*dm, IsManagerInitialized()).WillByDefault(Return(false));
  ON_CALL(*dm, GetAllDownloads(_))
      .WillByDefault([](content::DownloadManager::DownloadVector* out) {
        out->clear();
      });
  profile_->SetDownloadManagerForTesting(std::move(dm_ptr));

  // Prepare a vivid chromatic Space theme preset (Tide blue, presets[2]).
  const auto& presets = aux_theme::Presets();
  ASSERT_GE(presets.size(), 3u);
  auto space_tok = aux_theme::PresetTokens(presets[2]);
  space_tok.Set("scheme", "dark");
  aux_theme::SaveTokens(profile_.get(), "dl-space-theme", std::move(space_tok));

  struct Variant {
    std::u16string name;
    bool dark;
    bool space_theme;
    bool capsule;
    bool rtl;
  };
  const std::vector<Variant> variants = {
      {u"Light · Standard", false, false, false, false},
      {u"Dark · Standard", true, false, false, false},
      {u"Space Theme · Dark", true, true, false, false},
      {u"Dark · Capsule", true, false, true, false},
      {u"Light · Capsule", false, false, true, false},
      {u"RTL (Arabic) · Standard", true, false, false, true},
  };

  std::vector<SheetPanel> panels;
  for (const auto& v : variants) {
    base::test::ScopedRestoreICUDefaultLocale locale(v.rtl ? "ar" : "en");

    const uint64_t style_token = aux_theme::PreviewWindowStyle(
        v.capsule ? aux_theme::WindowStyle::kStandardCapsule
                  : aux_theme::WindowStyle::kStandard);

    auto provider =
        v.space_theme
            ? BuildAuxProvider(profile_.get(), "dl-space-theme", v.dark)
            : BuildAuxProvider(nullptr, {}, v.dark);
    const SkColor backdrop =
        provider->GetColor(ui::kColorFrameActive);
    auto widget =
        CreateThemedWidget(gfx::Rect(0, 0, 280, 170), std::move(provider), v.dark);
    views::View* root = widget->SetContentsView(std::make_unique<views::View>());
    root->SetBounds(0, 0, 280, 170);

    // Footer anchor at bottom of sidebar region.
    views::View* footer = root->AddChildView(std::make_unique<views::View>());
    footer->SetBounds(6, 134, 268, 30);

    auto* shelf = root->AddChildView(
        AuxDownloadsShelf::CreateForTesting(profile_.get(), *footer));
    shelf->SetHistoryPendingForTesting(true);
    shelf->Peek();
    // Complete the 160ms layer fade/slide so the resting popover paints at 1.0.
    shelf->layer()->GetAnimator()->StopAnimating();
    shelf->layer()->SetTransform(gfx::Transform());
    shelf->layer()->SetOpacity(1.f);
    views::test::RunScheduledLayout(root);

    ASSERT_TRUE(shelf->showing_placeholder_for_testing());
    const int placeholder_card_height = shelf->card_for_testing()->height();
    ASSERT_GE(shelf->card_for_testing()->children().size(), 2u);
    views::View* placeholder_row = shelf->card_for_testing()->children()[1];
    EXPECT_FALSE(HasVisibleLabelDescendant(placeholder_row));
    ui::AXNodeData ax_data;
    placeholder_row->GetViewAccessibility().GetAccessibleNodeData(&ax_data);
    EXPECT_EQ(ax_data.role, ax::mojom::Role::kProgressIndicator);
    EXPECT_EQ(ax_data.GetString16Attribute(ax::mojom::StringAttribute::kName),
              l10n_util::GetStringUTF16(IDS_AUX_DOWNLOADS_STARTING));

    panels.push_back({v.name + u" — Placeholder",
                      RenderWithLayers2x(root, backdrop)});

    // History finishes with 0 downloads -> transitions to EmptyRow of identical height.
    shelf->SetHistoryPendingForTesting(false);
    shelf->OnManagerInitialized(dm);
    views::test::RunScheduledLayout(root);
    ASSERT_FALSE(shelf->showing_placeholder_for_testing());
    EXPECT_EQ(shelf->card_for_testing()->height(), placeholder_card_height);
    views::View* empty_row = shelf->card_for_testing()->children()[1];
    EXPECT_TRUE(HasVisibleLabelDescendant(empty_row));

    panels.push_back(
        {v.name + u" — Empty", RenderWithLayers2x(root, backdrop)});

    widget->CloseNow();
    aux_theme::ClearWindowStylePreview(style_token);
  }

  MaybeSaveSheet("01-downloads-placeholder-vs-empty-matrix.png", panels,
                 /*columns=*/2, SkColorSetRGB(24, 24, 28), SK_ColorWHITE);
}

TEST_F(AuxSidebarDlViewsTest, DownloadsRelistColdOpenTransitionAndReducedMotion) {
  auto enable_anim = gfx::AnimationTestApi::SetRichAnimationRenderMode(
      gfx::Animation::RichAnimationRenderMode::FORCE_ENABLED);

  auto dm_ptr = std::make_unique<NiceMock<content::MockDownloadManager>>();
  NiceMock<content::MockDownloadManager>* dm = dm_ptr.get();
  bool initialized = false;
  std::vector<download::DownloadItem*> active_items;
  ON_CALL(*dm, IsManagerInitialized()).WillByDefault([&] {
    return initialized;
  });
  ON_CALL(*dm, GetAllDownloads(_))
      .WillByDefault([&](content::DownloadManager::DownloadVector* out) {
        out->clear();
        for (download::DownloadItem* item : active_items) {
          out->push_back(item);
        }
      });
  profile_->SetDownloadManagerForTesting(std::move(dm_ptr));

  const base::Time now = base::Time::Now();
  auto d1 = MakeMockDownload(
      "guid-active", download::DownloadItem::IN_PROGRESS,
      "/Users/fixture/Downloads/Aux-780.dmg", "https://cdn.aux.build/Aux-780.dmg",
      now - base::Seconds(20), base::Time(), 18 * 1024 * 1024,
      30 * 1024 * 1024);
  auto d2 = MakeMockDownload(
      "guid-pdf", download::DownloadItem::COMPLETE,
      "/Users/fixture/Downloads/Q4-Report.pdf", "https://docs.example.com/Q4.pdf",
      now - base::Minutes(5), now - base::Minutes(4), 2400000, 2400000);
  auto d3 = MakeMockDownload(
      "guid-img", download::DownloadItem::COMPLETE,
      "/Users/fixture/Downloads/design-spec.png",
      "https://figma.example.com/design-spec.png", now - base::Hours(1),
      now - base::Minutes(59), 940000, 940000);

  auto provider = BuildAuxProvider(nullptr, {}, /*dark=*/true);
  const SkColor backdrop = provider->GetColor(ui::kColorFrameActive);
  auto widget =
      CreateThemedWidget(gfx::Rect(0, 0, 280, 310), std::move(provider), true);
  views::View* root = widget->SetContentsView(std::make_unique<views::View>());
  root->SetBounds(0, 0, 280, 310);
  views::View* footer = root->AddChildView(std::make_unique<views::View>());
  footer->SetBounds(6, 274, 268, 30);

  auto* shelf = root->AddChildView(
      AuxDownloadsShelf::CreateForTesting(profile_.get(), *footer));
  shelf->SetHistoryPendingForTesting(true);
  shelf->Peek();
  // Settle initial open slide so we isolate Relist's height glide cleanly.
  shelf->layer()->GetAnimator()->StopAnimating();
  shelf->layer()->SetTransform(gfx::Transform());
  shelf->layer()->SetOpacity(1.f);
  views::test::RunScheduledLayout(root);

  const int pinned_bottom = shelf->bounds().bottom();
  const int placeholder_height = shelf->card_for_testing()->height();
  std::vector<SheetPanel> panels;
  panels.push_back(
      {u"1. Cold Open (Placeholder)", RenderWithLayers2x(root, backdrop)});

  // Deferred history arrives with 3 downloads.
  active_items = {d1->item.get(), d2->item.get(), d3->item.get()};
  initialized = true;
  shelf->SetHistoryPendingForTesting(false);
  shelf->OnManagerInitialized(dm);

  ASSERT_TRUE(shelf->height_animating_for_testing());
  // Heading (child 0) must stay untouched at full opacity (no fade blink).
  views::View* heading = shelf->card_for_testing()->children()[0];
  EXPECT_TRUE(!heading->layer() || heading->layer()->opacity() == 1.f);

  // Mid-glide (t = 0.5): bottom edge stays PIXEL-IDENTICAL; top edge grows up.
  shelf->SetHeightProgressForTesting(0.5);
  views::test::RunScheduledLayout(root);
  EXPECT_EQ(shelf->bounds().bottom(), pinned_bottom);
  EXPECT_GT(shelf->card_for_testing()->height(), placeholder_height);
  // Set rows to ~0.65 opacity for the mid-transition visual frame.
  for (size_t i = 1; i < shelf->card_for_testing()->children().size(); ++i) {
    if (auto* l = shelf->card_for_testing()->children()[i]->layer()) {
      l->GetAnimator()->StopAnimating();
      l->SetOpacity(0.65f);
    }
  }
  panels.push_back({u"2. Relist Glide Mid (Bottom Pinned)",
                    RenderWithLayers2x(root, backdrop)});

  // Settled (t = 1.0): bottom still pinned, all rows opaque.
  shelf->FinishHeightAnimationForTesting();
  for (size_t i = 1; i < shelf->card_for_testing()->children().size(); ++i) {
    if (auto* l = shelf->card_for_testing()->children()[i]->layer()) {
      l->GetAnimator()->StopAnimating();
      l->SetOpacity(1.f);
    }
  }
  views::test::RunScheduledLayout(root);
  EXPECT_EQ(shelf->bounds().bottom(), pinned_bottom);
  panels.push_back(
      {u"3. Relist Settled (3 Rows)", RenderWithLayers2x(root, backdrop)});

  // Listed -> listed growth (1 active row -> +2 history rows): height glides too.
  shelf->HideForTesting();
  task_environment()->FastForwardBy(base::Milliseconds(250));
  active_items = {d1->item.get()};
  initialized = false;
  shelf->SetHistoryPendingForTesting(true);
  shelf->Peek();
  shelf->layer()->GetAnimator()->StopAnimating();
  shelf->layer()->SetTransform(gfx::Transform());
  shelf->layer()->SetOpacity(1.f);
  views::test::RunScheduledLayout(root);
  const int one_row_bottom = shelf->bounds().bottom();
  const int one_row_height = shelf->card_for_testing()->height();
  active_items = {d1->item.get(), d2->item.get(), d3->item.get()};
  initialized = true;
  shelf->SetHistoryPendingForTesting(false);
  shelf->OnManagerInitialized(dm);
  ASSERT_TRUE(shelf->height_animating_for_testing());
  shelf->SetHeightProgressForTesting(0.5);
  views::test::RunScheduledLayout(root);
  EXPECT_EQ(shelf->bounds().bottom(), one_row_bottom);
  EXPECT_GT(shelf->card_for_testing()->height(), one_row_height);
  panels.push_back({u"4. Listed->Listed Growth Mid",
                    RenderWithLayers2x(root, backdrop)});

  // Reduced Motion: instant swap, zero height animation, full opacity.
  shelf->HideForTesting();
  task_environment()->FastForwardBy(base::Milliseconds(250));
  {
    auto reduced =
        gfx::AnimationTestApi::SetPrefersReducedMotionForTesting(true);
    active_items.clear();
    initialized = false;
    shelf->SetHistoryPendingForTesting(true);
    shelf->Peek();
    shelf->layer()->GetAnimator()->StopAnimating();
    shelf->layer()->SetTransform(gfx::Transform());
    shelf->layer()->SetOpacity(1.f);
    views::test::RunScheduledLayout(root);
    active_items = {d1->item.get(), d2->item.get(), d3->item.get()};
    initialized = true;
    shelf->SetHistoryPendingForTesting(false);
    shelf->OnManagerInitialized(dm);
    views::test::RunScheduledLayout(root);
    EXPECT_FALSE(shelf->height_animating_for_testing());
    EXPECT_EQ(shelf->bounds().bottom(), pinned_bottom);
    for (views::View* child : shelf->card_for_testing()->children()) {
      EXPECT_TRUE(!child->layer() || child->layer()->opacity() == 1.f);
    }
    panels.push_back({u"5. Reduced Motion (Instant)",
                      RenderWithLayers2x(root, backdrop)});
  }

  MaybeSaveSheet("02-downloads-relist-transition.png", panels, /*columns=*/3,
                 SkColorSetRGB(24, 24, 28), SK_ColorWHITE);
  widget->CloseNow();
}

TEST_F(AuxSidebarDlViewsTest, TabsExternalSlotPositionsAndScrolledBottomLeave) {
  auto enable_anim = gfx::AnimationTestApi::SetRichAnimationRenderMode(
      gfx::Animation::RichAnimationRenderMode::FORCE_ENABLED);

  auto* org_owner =
      organization::OrganizationProfileServiceFactory::GetForProfile(
          profile_.get());
  ASSERT_TRUE(org_owner);
  org_owner->InstallModelForTesting(
      std::make_unique<organization::OrganizationService>(
          BuildSampleOrgSnapshot(/*tab_count=*/12), "test-gen",
          std::make_unique<InMemoryOrgStorage>()));

  TestBrowserWindow browser(profile_.get());
  FakeOrganizationWindowDelegate delegate(kTestSpaceId);

  auto provider = BuildAuxProvider(nullptr, {}, /*dark=*/true);
  const SkColor backdrop = provider->GetColor(ui::kColorFrameActive);
  auto widget =
      CreateThemedWidget(gfx::Rect(0, 0, 260, 260), std::move(provider), true);
  views::View* root = widget->SetContentsView(std::make_unique<views::View>());
  root->SetBounds(0, 0, 260, 260);

  auto* scroll = root->AddChildView(std::make_unique<views::ScrollView>());
  scroll->SetBounds(6, 6, 248, 248);
  scroll->ClipHeightTo(248, 248);
  scroll->SetDrawOverflowIndicator(false);
  auto tree_uptr = std::make_unique<AuxOrganizationTreeView>(
      browser, delegate, AuxOrganizationTreeView::Scope::kActiveSpace);
  auto* tree = scroll->SetContents(std::move(tree_uptr));
  tree->Refresh();
  views::test::RunScheduledLayout(root);
  ASSERT_TRUE(tree->ready());
  const int rest_height = tree->rows_view_for_testing()->height();
  ASSERT_GT(rest_height, 248);

  auto snap_row_shifts = [&]() {
    for (views::View* child : tree->rows_view_for_testing()->children()) {
      if (auto* l = child->layer()) {
        l->GetAnimator()->StopAnimating();
      }
    }
  };

  std::vector<SheetPanel> panels;

  // 1. Index 0 external drop slot.
  const gfx::Rect rows_screen =
      tree->rows_view_for_testing()->GetBoundsInScreen();
  auto top_target =
      tree->UpdateExternalDrop(gfx::Point(rows_screen.CenterPoint().x(),
                                          rows_screen.y() + 4));
  ASSERT_TRUE(top_target.has_value());
  EXPECT_FALSE(top_target->into_folder);
  EXPECT_EQ(top_target->index, 0u);
  const int expanded_height = tree->rows_view_for_testing()->height();
  EXPECT_GT(expanded_height, rest_height);
  snap_row_shifts();
  task_environment()->FastForwardBy(base::Milliseconds(160));
  views::test::RunScheduledLayout(root);
  panels.push_back(
      {u"A. External Slot (Index 0)", RenderWithLayers2x(root, backdrop)});

  // 2. Mid-list external drop slot (below row 2).
  auto mid_target =
      tree->UpdateExternalDrop(gfx::Point(rows_screen.CenterPoint().x(),
                                          rows_screen.y() + 104));
  ASSERT_TRUE(mid_target.has_value());
  EXPECT_FALSE(mid_target->into_folder);
  EXPECT_GE(mid_target->index, 2u);
  snap_row_shifts();
  task_environment()->FastForwardBy(base::Milliseconds(160));
  views::test::RunScheduledLayout(root);
  panels.push_back(
      {u"B. External Slot (Mid-list)", RenderWithLayers2x(root, backdrop)});

  // 3. Append slot at scrolled bottom: trailing slot is NOT clipped.
  scroll->ScrollToOffset(
      gfx::PointF(0, static_cast<float>(expanded_height - 248)));
  views::test::RunScheduledLayout(root);
  const gfx::Rect scrolled_rows_screen =
      tree->rows_view_for_testing()->GetBoundsInScreen();
  auto append_target = tree->UpdateExternalDrop(
      gfx::Point(scrolled_rows_screen.CenterPoint().x(),
                 scrolled_rows_screen.bottom() - 4));
  ASSERT_TRUE(append_target.has_value());
  EXPECT_FALSE(append_target->into_folder);
  EXPECT_LE(append_target->slot_screen.bottom(),
            tree->rows_view_for_testing()->GetBoundsInScreen().bottom());
  snap_row_shifts();
  task_environment()->FastForwardBy(base::Milliseconds(160));
  views::test::RunScheduledLayout(root);
  panels.push_back(
      {u"C. Append Slot (+1 Stride, Bottom)", RenderWithLayers2x(root, backdrop)});

  // 4. Scrolled-bottom leave: extra stride glides smoothly down over 160ms
  // (SlideAnimation) in lockstep with rows sliding back, avoiding a snap jump.
  gfx::ScopedAnimationDurationScaleMode normal_duration(
      gfx::ScopedAnimationDurationScaleMode::NORMAL_DURATION);
  const float scroll_before_leave = scroll->CurrentOffset().y();
  tree->ClearExternalDrop(/*animate=*/true);
  EXPECT_TRUE(tree->external_slot_animating_for_testing());
  task_environment()->FastForwardBy(base::Milliseconds(50));
  views::test::RunScheduledLayout(root);
  const int mid_height = tree->rows_view_for_testing()->height();
  EXPECT_GT(mid_height, rest_height);
  EXPECT_LT(mid_height, expanded_height);
  EXPECT_LE(scroll->CurrentOffset().y(), scroll_before_leave);
  panels.push_back({u"D. Scrolled-Bottom Leave (Mid-Glide)",
                    RenderWithLayers2x(root, backdrop)});

  task_environment()->FastForwardBy(base::Milliseconds(160));
  views::test::RunScheduledLayout(root);
  EXPECT_FALSE(tree->external_slot_animating_for_testing());
  EXPECT_EQ(tree->rows_view_for_testing()->height(), rest_height);

  MaybeSaveSheet("03-tabs-external-slot-states.png", panels, /*columns=*/2,
                 SkColorSetRGB(24, 24, 28), SK_ColorWHITE);
  widget->CloseNow();
}

TEST_F(AuxSidebarDlViewsTest, TabsIntoFolderTargetAndDimmedCardSettle) {
  auto enable_anim = gfx::AnimationTestApi::SetRichAnimationRenderMode(
      gfx::Animation::RichAnimationRenderMode::FORCE_ENABLED);

  auto* org_owner =
      organization::OrganizationProfileServiceFactory::GetForProfile(
          profile_.get());
  ASSERT_TRUE(org_owner);
  org_owner->InstallModelForTesting(
      std::make_unique<organization::OrganizationService>(
          BuildSampleOrgSnapshot(/*tab_count=*/6), "test-gen",
          std::make_unique<InMemoryOrgStorage>()));

  TestBrowserWindow browser(profile_.get());
  FakeOrganizationWindowDelegate delegate(kTestSpaceId);

  auto provider = BuildAuxProvider(nullptr, {}, /*dark=*/true);
  const SkColor backdrop = provider->GetColor(ui::kColorFrameActive);
  auto widget =
      CreateThemedWidget(gfx::Rect(0, 0, 260, 240), std::move(provider), true);
  views::View* root = widget->SetContentsView(std::make_unique<views::View>());
  root->SetBounds(0, 0, 260, 240);

  auto* tree = root->AddChildView(std::make_unique<AuxOrganizationTreeView>(
      browser, delegate, AuxOrganizationTreeView::Scope::kActiveSpace));
  tree->SetBounds(6, 6, 248, 228);
  tree->Refresh();
  views::test::RunScheduledLayout(root);
  ASSERT_TRUE(tree->ready());

  auto* preview =
      root->AddChildView(std::make_unique<CrossSectionDragPreview>());

  // Row 1 is the collapsed "Dev" folder; hit its center third.
  const gfx::Rect rows_screen =
      tree->rows_view_for_testing()->GetBoundsInScreen();
  const int folder_center_y = rows_screen.y() + 34 + 16;
  const gfx::Point pointer(rows_screen.CenterPoint().x(), folder_center_y);
  auto folder_target = tree->UpdateExternalDrop(pointer);
  ASSERT_TRUE(folder_target.has_value());
  EXPECT_TRUE(folder_target->into_folder);
  EXPECT_EQ(folder_target->parent_id, kTestFolderId);
  // Target folder stays collapsed on drop.
  EXPECT_TRUE(org_owner->model()->snapshot().entries.at(kTestFolderId).collapsed);

  std::vector<SheetPanel> panels;
  panels.push_back(
      {u"A. Lit Target Folder (No Slot)", RenderWithLayers2x(root, backdrop)});

  // Dim carried preview card to 0.55f over the lit folder row.
  const gfx::Rect source_rect(rows_screen.x(), rows_screen.y(), 248, 32);
  preview->Carry(u"Design Docs", ui::ImageModel(), source_rect,
                 CrossSectionDragPreview::Shape::kRow, pointer,
                 CrossSectionDragPreview::Shape::kRow,
                 folder_target->slot_screen.size());
  preview->SetShown(0.55f);
  preview->Settle(folder_target->slot_screen,
                  CrossSectionDragPreview::Shape::kRow);
  if (auto* l = preview->layer()) {
    l->GetAnimator()->StopAnimating();
    l->SetOpacity(0.55f);
  }
  views::test::RunScheduledLayout(root);
  panels.push_back({u"B. Into-Folder Settle (0.55 Dim Card)",
                    RenderWithLayers2x(root, backdrop)});

  MaybeSaveSheet("04-tabs-into-folder-settle.png", panels, /*columns=*/2,
                 SkColorSetRGB(24, 24, 28), SK_ColorWHITE);
  widget->CloseNow();
}

TEST_F(AuxSidebarDlViewsTest, BookmarkFolderCollapseTracksRowsAndReverses) {
  gfx::ScopedAnimationDurationScaleMode normal_duration(
      gfx::ScopedAnimationDurationScaleMode::NORMAL_DURATION);
  auto rich = gfx::AnimationTestApi::SetRichAnimationRenderMode(
      gfx::Animation::RichAnimationRenderMode::FORCE_ENABLED);
  auto motion =
      gfx::AnimationTestApi::SetPrefersReducedMotionForTesting(false);
  auto* model = BookmarkModelFactory::GetForBrowserContext(profile_.get());
  const auto* bar = model->bookmark_bar_node();
  const auto* folder = model->AddFolder(bar, 0, u"Dev");
  const auto* nested = model->AddFolder(folder, 0, u"Services");
  model->AddFolder(nested, 0, u"Local");
  model->AddFolder(bar, 1, u"Reading");
  base::ListValue expanded;
  expanded.Append(base::NumberToString(folder->id()));
  expanded.Append(base::NumberToString(nested->id()));
  profile_->GetPrefs()->SetList(kExpandedBookmarkFolderIdsPref,
                                std::move(expanded));

  TestBrowserWindow browser(profile_.get());
  TestTabStripModelDelegate delegate;
  TabStripModel tabs(&delegate, profile_.get());
  ON_CALL(browser, GetTabStripModel()).WillByDefault(Return(&tabs));
  // Without a widget both animators use the fixture's mock clock, and
  // system cursor position cannot override the hover established below.
  VerticalTabBookmarksView view(&browser, &tabs, nullptr, nullptr);
  view.SetBounds(0, 0, 248, 208);
  views::test::RunScheduledLayout(&view);
  auto* box = views::AsViewClass<AuxFolderBox>(view.contents());
  ASSERT_TRUE(box);
  ASSERT_EQ(box->children().size(), 4u);
  auto* header =
      views::AsViewClass<VerticalBookmarkRowView>(box->children()[0]);
  ASSERT_TRUE(header);
  views::View* first = box->children()[1];
  auto* last = views::AsViewClass<VerticalBookmarkRowView>(box->children()[2]);
  ASSERT_TRUE(last);
  views::View* next = box->children()[3];
  const auto expanded_last = last->bounds();
  const auto expanded_next = next->bounds();
  const ui::KeyEvent toggle(ui::EventType::kKeyPressed, ui::VKEY_RETURN,
                            ui::EF_NONE);
  header->SetHovered(true);
  ASSERT_TRUE(header->OnKeyPressed(toggle));
  // Reparenting can send an exit before the stationary cursor re-enters.
  header->SetHovered(false);
  // Advance to the first partially clipped frame. The 90 ms frame can
  // already expose only the gap between two rows.
  for (int frame = 0; frame < 12 && last->ShownBounds() == expanded_last;
       ++frame) {
    task_environment()->FastForwardBy(base::Milliseconds(10));
  }
  views::test::RunScheduledLayout(&view);
  ASSERT_EQ(box->children().size(), 4u);
  const auto closing_last = last->ShownBounds();
  EXPECT_EQ(last->bounds(), expanded_last);
  EXPECT_EQ(last->layer()->clip_rect().height(), closing_last.height());
  const auto closing_next = next->bounds();
  EXPECT_GT(closing_last.height(), 0);
  EXPECT_LT(closing_last.height(), expanded_last.height());
  EXPECT_LE(first->bounds().bottom(), closing_last.y());
  EXPECT_LE(closing_last.bottom(), closing_next.y());
  EXPECT_LT(closing_next.y(), expanded_next.y());
  EXPECT_FALSE(last->GetCanProcessEventsWithinSubtree());
  EXPECT_TRUE(last->GetViewAccessibility().GetIsIgnored());
  for (views::View* child : last->children())
    EXPECT_FALSE(child->GetCanProcessEventsWithinSubtree());
  const auto surface = box->SurfaceUnder(*header, {});
  ASSERT_TRUE(surface);
  // The group follows the next sibling, including the shrinking inset.
  const int group_bottom = closing_next.y() - kSidebarRowGap;
  EXPECT_EQ(surface->rect.bottom(), group_bottom - header->y());
  EXPECT_GE(group_bottom, closing_last.bottom());
  EXPECT_LE(group_bottom - closing_last.bottom(), kFolderTabInset);

  ASSERT_TRUE(header->OnKeyPressed(toggle));
  views::test::RunScheduledLayout(&view);
  ASSERT_EQ(box->children().size(), 4u);
  ASSERT_EQ(box->children()[2], last);
  EXPECT_EQ(last->ShownBounds(), closing_last);
  EXPECT_EQ(last->bounds(), expanded_last);
  EXPECT_EQ(next->bounds(), closing_next);
  // An opening row remains non-interactive while it is clipped.
  EXPECT_FALSE(last->GetCanProcessEventsWithinSubtree());
  EXPECT_FALSE(last->GetViewAccessibility().GetIsIgnored());
  task_environment()->FastForwardBy(base::Milliseconds(250));
  views::test::RunScheduledLayout(&view);
  EXPECT_EQ(last->bounds(), expanded_last);
  EXPECT_EQ(last->ShownBounds(), expanded_last);
  EXPECT_TRUE(last->layer()->clip_rect().IsEmpty());
  EXPECT_TRUE(last->GetCanProcessEventsWithinSubtree());
  EXPECT_EQ(next->bounds(), expanded_next);

  ASSERT_TRUE(header->OnKeyPressed(toggle));
  task_environment()->FastForwardBy(base::Milliseconds(250));
  views::test::RunScheduledLayout(&view);
  ASSERT_EQ(box->children().size(), 2u);
  EXPECT_LT(next->y(), expanded_next.y());

  // Changing the preference during motion must finish without a ghost row.
  ASSERT_TRUE(header->OnKeyPressed(toggle));
  task_environment()->FastForwardBy(base::Milliseconds(50));
  auto reduced =
      gfx::AnimationTestApi::SetPrefersReducedMotionForTesting(true);
  ASSERT_TRUE(header->OnKeyPressed(toggle));
  ASSERT_EQ(box->children().size(), 2u);
  EXPECT_LT(next->y(), expanded_next.y());
  ASSERT_TRUE(header->OnKeyPressed(toggle));
  ASSERT_EQ(box->children().size(), 4u);
  EXPECT_EQ(box->children()[2]->height(), expanded_last.height());
  EXPECT_EQ(next->y(), expanded_next.y());
}

TEST_F(AuxSidebarDlViewsTest, FinalBookmarkFolderOwnsVisibleListHeight) {
  gfx::ScopedAnimationDurationScaleMode duration(
      gfx::ScopedAnimationDurationScaleMode::NORMAL_DURATION);
  auto rich = gfx::AnimationTestApi::SetRichAnimationRenderMode(
      gfx::Animation::RichAnimationRenderMode::FORCE_ENABLED);
  auto motion = gfx::AnimationTestApi::SetPrefersReducedMotionForTesting(false);
  auto* model = BookmarkModelFactory::GetForBrowserContext(profile_.get());
  const auto* folder = model->AddFolder(model->bookmark_bar_node(), 0, u"Services");
  for (int i = 0; i < 4; ++i)
    model->AddFolder(folder, i, base::NumberToString16(i));

  TestBrowserWindow browser(profile_.get());
  TestTabStripModelDelegate delegate;
  TabStripModel tabs(&delegate, profile_.get());
  ON_CALL(browser, GetTabStripModel()).WillByDefault(Return(&tabs));
  VerticalTabBookmarksView view(&browser, &tabs, nullptr, nullptr);
  view.SetBounds(0, 0, 248, 208);
  views::test::RunScheduledLayout(&view);
  auto* box = views::AsViewClass<AuxFolderBox>(view.contents());
  ASSERT_TRUE(box);
  ASSERT_EQ(box->children().size(), 1u);
  auto* header = views::AsViewClass<VerticalBookmarkRowView>(box->children()[0]);
  ASSERT_TRUE(header);
  const int closed = box->GetPreferredSize().height();
  const ui::KeyEvent toggle(ui::EventType::kKeyPressed, ui::VKEY_RETURN, ui::EF_NONE);
  ASSERT_TRUE(header->OnKeyPressed(toggle));
  ASSERT_EQ(box->children().size(), 5u);
  auto* last = views::AsViewClass<VerticalBookmarkRowView>(box->children()[4]);
  ASSERT_TRUE(last);
  const int open = last->bounds().bottom() + kFolderTabInset;
  EXPECT_EQ(box->GetPreferredSize().height(), closed);
  auto check_edge = [&] {
    views::test::RunScheduledLayout(&view);
    auto surface = box->SurfaceUnder(*header, {});
    ASSERT_TRUE(surface);
    EXPECT_EQ(surface->rect.bottom() + header->y(), box->GetPreferredSize().height());
  };
  check_edge();
  task_environment()->FastForwardBy(base::Milliseconds(60));
  check_edge();
  const int partial = box->GetPreferredSize().height();
  EXPECT_GT(partial, closed);
  EXPECT_LT(partial, open);
  EXPECT_FALSE(last->GetCanProcessEventsWithinSubtree());

  ASSERT_TRUE(header->OnKeyPressed(toggle));
  check_edge();
  EXPECT_EQ(box->GetPreferredSize().height(), partial);
  task_environment()->FastForwardBy(base::Milliseconds(60));
  check_edge();
  const int reversed = box->GetPreferredSize().height();
  EXPECT_GT(reversed, closed);
  EXPECT_LT(reversed, partial);
  ASSERT_TRUE(header->OnKeyPressed(toggle));
  check_edge();
  EXPECT_EQ(box->GetPreferredSize().height(), reversed);
  task_environment()->FastForwardBy(base::Milliseconds(250));
  check_edge();
  EXPECT_EQ(box->GetPreferredSize().height(), open);
  EXPECT_TRUE(last->GetCanProcessEventsWithinSubtree());
  ASSERT_TRUE(header->OnKeyPressed(toggle));
  EXPECT_EQ(box->GetPreferredSize().height(), open);
  task_environment()->FastForwardBy(base::Milliseconds(250));
  views::test::RunScheduledLayout(&view);
  EXPECT_EQ(box->GetPreferredSize().height(), closed);
  EXPECT_EQ(box->children().size(), 1u);
}

TEST_F(AuxSidebarDlViewsTest, BookmarksFoldAtLiftCancelUnfoldAndReducedMotion) {
  auto* bm = BookmarkModelFactory::GetForBrowserContext(profile_.get());
  ASSERT_TRUE(bm && bm->loaded());
  const bookmarks::BookmarkNode* bar = bm->bookmark_bar_node();
  const bookmarks::BookmarkNode* dev = bm->AddFolder(bar, 0, u"Dev");
  bm->AddURL(dev, 0, u"Docs", GURL("https://docs.example.test/"));
  bm->AddURL(dev, 1, u"API", GURL("https://api.example.test/"));
  bm->AddURL(dev, 2, u"Localhost", GURL("http://localhost:3000/"));
  bm->AddFolder(bar, 1, u"Reading");

  // Mark "Dev" expanded via the real expansion pref.
  base::ListValue expanded;
  expanded.Append(base::NumberToString(dev->id()));
  profile_->GetPrefs()->SetList(kExpandedBookmarkFolderIdsPref,
                                std::move(expanded));

  TestBrowserWindow browser(profile_.get());
  TestTabStripModelDelegate tab_delegate;
  TabStripModel tab_strip_model(&tab_delegate, profile_.get());
  ON_CALL(browser, GetTabStripModel()).WillByDefault(Return(&tab_strip_model));

  std::vector<SheetPanel> panels;

  for (bool reduced_motion : {false, true}) {
    auto anim_mode = gfx::AnimationTestApi::SetRichAnimationRenderMode(
        reduced_motion
            ? gfx::Animation::RichAnimationRenderMode::FORCE_DISABLED
            : gfx::Animation::RichAnimationRenderMode::FORCE_ENABLED);
    auto rm_mode =
        gfx::AnimationTestApi::SetPrefersReducedMotionForTesting(reduced_motion);

    auto provider = BuildAuxProvider(nullptr, {}, /*dark=*/true);
    const SkColor backdrop = provider->GetColor(ui::kColorFrameActive);
    auto widget = CreateThemedWidget(gfx::Rect(0, 0, 260, 220),
                                     std::move(provider), true);
    views::View* root =
        widget->SetContentsView(std::make_unique<views::View>());
    root->SetBounds(0, 0, 260, 220);

    auto* view = root->AddChildView(std::make_unique<VerticalTabBookmarksView>(
        &browser, &tab_strip_model, /*hover=*/nullptr, /*state=*/nullptr));
    view->SetBounds(6, 6, 248, 208);

    base::OnceClosure pending_land;
    view->SetDragCallbacks(
        base::BindLambdaForTesting([](const bookmarks::BookmarkNode*,
                                      const ui::ImageModel&, const gfx::Rect&,
                                      const gfx::Point&) {
          return BookmarkDragRoute::kList;
        }),
        base::DoNothing(), base::DoNothing(),
        base::BindLambdaForTesting(
            [&](const gfx::Rect&, bool, base::OnceClosure landed) {
              pending_land = std::move(landed);
            }));

    views::test::RunScheduledLayout(root);
    views::View* contents = view->contents();
    ASSERT_TRUE(contents);
    ASSERT_EQ(contents->children().size(), 5u);
    const int reading_y_before = contents->children()[4]->y();
    if (!reduced_motion) {
      panels.push_back({u"A. Expanded Folder Baseline",
                        RenderWithLayers2x(root, backdrop)});
    }

    // Press and drag the "Dev" folder row past threshold to trigger lift-time fold.
    views::View* dev_row = contents->children()[0];
    const gfx::Point press_pt = dev_row->GetLocalBounds().CenterPoint();
    ui::MouseEvent press(ui::EventType::kMousePressed, press_pt, press_pt,
                         base::TimeTicks::Now(), ui::EF_LEFT_MOUSE_BUTTON,
                         ui::EF_LEFT_MOUSE_BUTTON);
    dev_row->OnMousePressed(press);
    const gfx::Point drag_pt(press_pt.x(), press_pt.y() + 14);
    ui::MouseEvent drag(ui::EventType::kMouseDragged, drag_pt, drag_pt,
                        base::TimeTicks::Now(), ui::EF_LEFT_MOUSE_BUTTON, 0);
    dev_row->OnMouseDragged(drag);
    task_environment()->FastForwardBy(base::Milliseconds(200));
    views::test::RunScheduledLayout(root);

    // At lift: descendants folded to 0 height & "Reading" shifted up.
    EXPECT_EQ(contents->children()[1]->height(), 0);
    EXPECT_LT(contents->children()[4]->y(), reading_y_before);
    if (!reduced_motion) {
      panels.push_back({u"B. Folded to 1 Row at Lift",
                        RenderWithLayers2x(root, backdrop)});
    }

    // Cancel drag via Escape/CancelDrag -> card flies back -> ShowRow unfolds!
    view->CancelDrag();
    ASSERT_FALSE(pending_land.is_null());
    std::move(pending_land).Run();
    task_environment()->FastForwardBy(base::Milliseconds(250));
    views::test::RunScheduledLayout(root);

    // Every folded descendant must be visible (opacity 1.0, non-zero height)
    // and "Reading" returned to baseline Y (regression for #137 bug #1).
    ASSERT_EQ(contents->children().size(), 5u);
    for (size_t i = 0; i < 5; ++i) {
      views::View* row = contents->children()[i];
      EXPECT_GT(row->height(), 0) << "row " << i;
      EXPECT_TRUE(!row->layer() || row->layer()->opacity() == 1.f)
          << "row " << i << " left invisible after cancel unfold";
    }
    EXPECT_EQ(contents->children()[4]->y(), reading_y_before);

    panels.push_back({reduced_motion ? u"D. Reduced Motion Cancel Unfold"
                                     : u"C. After Cancel Land & Unfold",
                      RenderWithLayers2x(root, backdrop)});

    // Regression for #175 #1: pressing a row during the 200ms card return must
    // unfold in place WITHOUT destroying/recreating row views so mouse capture
    // survives and a second drag starts cleanly.
    if (!reduced_motion) {
      views::View* dev_again = contents->children()[0];
      const gfx::Point pt = dev_again->GetLocalBounds().CenterPoint();
      ui::MouseEvent p1(ui::EventType::kMousePressed, pt, pt,
                        base::TimeTicks::Now(), ui::EF_LEFT_MOUSE_BUTTON,
                        ui::EF_LEFT_MOUSE_BUTTON);
      dev_again->OnMousePressed(p1);
      ui::MouseEvent d1(ui::EventType::kMouseDragged,
                        gfx::Point(pt.x(), pt.y() + 14),
                        gfx::Point(pt.x(), pt.y() + 14),
                        base::TimeTicks::Now(), ui::EF_LEFT_MOUSE_BUTTON, 0);
      dev_again->OnMouseDragged(d1);
      task_environment()->FastForwardBy(base::Milliseconds(200));
      view->CancelDrag();
      // Do NOT run pending_land yet (card is mid-return!): press Reading now.
      views::View* reading_row = contents->children()[4];
      const gfx::Point rpt = reading_row->GetLocalBounds().CenterPoint();
      ui::MouseEvent p2(ui::EventType::kMousePressed, rpt, rpt,
                        base::TimeTicks::Now(), ui::EF_LEFT_MOUSE_BUTTON,
                        ui::EF_LEFT_MOUSE_BUTTON);
      reading_row->OnMousePressed(p2);
      // Same row instance must stay mounted (not removed by Rebuild!) and
      // folded descendants must already be unfolded at full height.
      EXPECT_EQ(contents->children()[4], reading_row);
      EXPECT_GT(contents->children()[1]->height(), 0);
      // A second drag from that press starts immediately without losing capture.
      ui::MouseEvent d2(ui::EventType::kMouseDragged,
                        gfx::Point(rpt.x(), rpt.y() - 14),
                        gfx::Point(rpt.x(), rpt.y() - 14),
                        base::TimeTicks::Now(), ui::EF_LEFT_MOUSE_BUTTON, 0);
      EXPECT_TRUE(reading_row->OnMouseDragged(d2));
      view->CancelDrag();
    }

    view->RetireForProfileChange();
    widget->CloseNow();
  }

  MaybeSaveSheet("05-bookmarks-fold-unfold-cancel.png", panels, /*columns=*/2,
                 SkColorSetRGB(24, 24, 28), SK_ColorWHITE);
}


// Owners fill a section after building it: its rows stack full width, and
// each row that arrives, resizes, or hides changes the section's size.
TEST_F(AuxSidebarDlViewsTest, SectionStacksLaterRowsAndReportsTheirChanges) {
  struct SizeChanges : views::ViewObserver {
    void OnViewPreferredSizeChanged(views::View*) override { ++count; }
    int count = 0;
  } changes;

  auto widget = CreateThemedWidget(gfx::Rect(0, 0, 240, 400),
                                   BuildAuxProvider(nullptr, {}, true), true);
  views::View* root = widget->SetContentsView(std::make_unique<views::View>());
  root->SetLayoutManager(std::make_unique<views::BoxLayout>(
                             views::BoxLayout::Orientation::kVertical))
      ->set_cross_axis_alignment(
          views::BoxLayout::CrossAxisAlignment::kStretch);
  root->SetBounds(0, 0, 240, 400);
  auto* section = root->AddChildView(std::make_unique<AuxSectionView>(
      u"Tabs", /*disclosure=*/false, base::DoNothing(), gfx::Insets()));
  views::test::RunScheduledLayout(root);
  const int empty_height = section->height();
  section->AddObserver(&changes);

  views::View* const contents = section->contents();
  auto* first = contents->AddChildView(std::make_unique<views::View>());
  EXPECT_EQ(changes.count, 1);
  first->SetPreferredSize(gfx::Size(10, 30));
  auto* second = contents->AddChildView(std::make_unique<views::View>());
  second->SetPreferredSize(gfx::Size(10, 20));
  EXPECT_GE(changes.count, 4);
  views::test::RunScheduledLayout(root);
  EXPECT_EQ(section->height(), empty_height + 50);
  EXPECT_EQ(first->bounds(), gfx::Rect(0, 0, contents->width(), 30));
  EXPECT_EQ(second->bounds(), gfx::Rect(0, 30, contents->width(), 20));
  EXPECT_EQ(contents->width(), section->width());

  int before = changes.count;
  second->SetPreferredSize(gfx::Size(10, 40));
  EXPECT_GT(changes.count, before);
  views::test::RunScheduledLayout(root);
  EXPECT_EQ(section->height(), empty_height + 70);

  before = changes.count;
  first->SetVisible(false);
  EXPECT_GT(changes.count, before);
  views::test::RunScheduledLayout(root);
  EXPECT_EQ(section->height(), empty_height + 40);
  EXPECT_EQ(second->y(), 0);
  section->RemoveObserver(&changes);
}

// The Pins section shows itself once a pin arrives in its contents, and
// hides again while suppressed or when the last one goes.
TEST_F(AuxSidebarDlViewsTest, PinsSectionShowsOnceAPinArrives) {
  // Stands in for the region's pins content: the tile grid in a column that
  // reports its rows' size changes.
  struct PinsContent : views::View {
    PinsContent() {
      SetLayoutManager(std::make_unique<views::BoxLayout>(
          views::BoxLayout::Orientation::kVertical));
    }
    void ChildPreferredSizeChanged(views::View*) override {
      PreferredSizeChanged();
    }
  };
  TestBrowserWindow browser(profile_.get());
  auto content = std::make_unique<PinsContent>();
  auto* tiles = content->AddChildView(std::make_unique<views::View>());
  tiles->SetPreferredSize(gfx::Size(200, 0));
  AuxPinsSection section(browser, std::move(content));
  EXPECT_FALSE(section.GetVisible());

  tiles->SetPreferredSize(gfx::Size(200, 40));
  EXPECT_TRUE(section.GetVisible());

  section.SetSuppressed(true);
  EXPECT_FALSE(section.GetVisible());
  section.SetSuppressed(false);
  EXPECT_TRUE(section.GetVisible());

  tiles->SetPreferredSize(gfx::Size(200, 0));
  EXPECT_FALSE(section.GetVisible());
}

}  // namespace
}  // namespace aux
