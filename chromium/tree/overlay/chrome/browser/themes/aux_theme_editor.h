// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_THEMES_AUX_THEME_EDITOR_H_
#define CHROME_BROWSER_THEMES_AUX_THEME_EDITOR_H_

#include <cstdint>
#include <optional>
#include <string_view>
#include <vector>

#include "base/values.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/color/color_provider_key.h"

class PrefRegistrySimple;
class Profile;
namespace ui { class NativeTheme; class ColorProvider; }
namespace views { class Widget; }

namespace aux_theme {
inline constexpr char kThemeTokensPref[] = "aux.theme.tokens";
inline constexpr char kThemePresetsPref[] = "aux.theme.presets";
// Space ID -> tokens. A Space without an entry follows the profile theme.
inline constexpr char kSpaceThemesPref[] = "aux.theme.spaces";

// Browser-wide choices in local state: the Dock icon color (0 is the bundle's
// own, then one per built-in theme), the window style and the sidebar tint.
inline constexpr char kFrostedSidebarOpacityPref[] = "aux.frosted_sidebar_opacity";
inline constexpr int kDefaultFrostedSidebarOpacity = 60;
inline constexpr int kMaxFrostedSidebarOpacity = 100;
int GetFrostedSidebarOpacity();
inline constexpr char kAppIconPref[] = "aux.app_icon";
inline constexpr char kWindowStylePref[] = "aux.window_style";
void RegisterLocalStatePrefs(PrefRegistrySimple* registry);
// Frame depth and Capsule shapes are independent of each other and the color theme.
enum class WindowStyle { kStandard, kGlass, kStandardCapsule, kGlassCapsule };
// The persisted browser window style (never an uncommitted live preview).
WindowStyle GetWindowStyle();
// The style windows render right now: the live preview if active, else persisted.
WindowStyle EffectiveWindowStyle();
// Changes the in-memory preview style without writing Local State or leaking
// through GetWindowStyle(). Returns a preview token for ownership checks.
uint64_t PreviewWindowStyle(WindowStyle style);
// Clears an active style preview only if `token` still owns it.
bool ClearWindowStylePreview(uint64_t token);
uint64_t WindowStylePreviewToken();
// Changes the style windows use now and saves it as the browser's style.
void SetWindowStyle(WindowStyle style);
std::optional<WindowStyle> ParseWindowStyle(std::string_view name);
const char* WindowStyleName(WindowStyle style);
WindowStyle WindowStyleFor(bool glass, bool capsule);
// Revisions distinguish a later persisted choice that returns to the same value.
uint64_t WindowStyleRevision();
uint64_t WindowMaterialRevision();
// Persisted 0 opaque, 1 Liquid Glass, 2 Frosted (never an uncommitted preview).
int GetWindowMaterial();
// Effective 0 opaque, 1 Liquid Glass, 2 Frosted for live rendering.
int EffectiveWindowMaterial();
// Live in-memory material preview without writing CFPreferences; returns token.
uint64_t PreviewWindowMaterial(int material);
// Clears an active material preview only if `token` still owns it.
bool ClearWindowMaterialPreview(uint64_t token);
uint64_t WindowMaterialPreviewToken();
bool CapsuleStyle();
bool GlassMaterial();
// The corner of a field and what opens from it: the command bar's two shapes,
// and the mini popup, whose window is a compact composer's card. A tab's
// proportion (10 on its 32 row): 16 on the 52 field, 14 on the compact 44. In
// Capsule, as tabs are, a pill: 26 and 22. The pages draw the same corner
// (apps/agent-extension/src/tokens/tokens.css, --aux-field-corner).
int FieldCorner(bool compact = false);

// All entry points are UI-sequence only. The extension wrapper derives owner
// from the actual document + window and calls Cancel before that owner closes,
// navigates or switches profile. Never accept an owner supplied by JavaScript.
// No operation resolves an original profile or grants profile/write authority.
// Callers must first pass the existing Aux profile admission/write boundary.
base::DictValue GetState(Profile* profile);
base::DictValue Preview(Profile* profile, std::string_view owner,
                        std::string_view revision, const base::DictValue& tokens);
base::DictValue Apply(Profile* profile, std::string_view owner,
                      std::string_view revision, const base::DictValue& tokens);
base::DictValue Cancel(Profile* profile, std::string_view owner);
base::DictValue Reset(Profile* profile, std::string_view owner,
                      std::string_view revision);
// A user-saved custom theme preset persisted in `aux.theme.presets` and
// mirrored across all Spaces / synced across Macs.
inline constexpr size_t kMaxSavedPresets = 32;
struct SavedPreset {
  SavedPreset();
  SavedPreset(std::string id, std::string name, base::DictValue tokens);
  SavedPreset(SavedPreset&&);
  SavedPreset& operator=(SavedPreset&&);
  ~SavedPreset();

  std::string id;
  std::string name;
  base::DictValue tokens;
};

base::DictValue SavePreset(Profile* profile, std::string_view owner,
                           std::string_view revision, std::string_view name,
                           const base::DictValue& tokens,
                           std::optional<std::string_view> replace_id = std::nullopt,
                           std::optional<size_t> insert_index = std::nullopt);
base::DictValue DeletePreset(Profile* profile, std::string_view owner,
                             std::string_view revision, std::string_view id);
// Import uses Preview/SavePreset with the parsed export envelope's tokens.
// The wrapper bounds JSON to 4 KiB and validates envelope format/version first.
base::DictValue ExportPreset(Profile* profile, const base::DictValue& tokens);

// Native-picker and Organization Sync entry points for saved custom themes.
std::vector<SavedPreset> GetSavedPresets(Profile* profile);
// Creates a new saved custom theme, or updates an existing one in place when
// `replace_id` matches an existing preset ID. Returns the preset ID on success.
std::optional<std::string> SaveNativePreset(
    Profile* profile, std::string_view name, const base::DictValue& tokens,
    std::optional<std::string_view> replace_id = std::nullopt);
bool RenameNativePreset(Profile* profile, std::string_view id,
                        std::string_view name);
bool DeleteNativePreset(Profile* profile, std::string_view id);
// Replaces the profile's saved custom themes from a validated sync batch.
bool ReplaceSyncedPresets(Profile* profile, const base::ListValue& presets);

// Native theme picker. These are trusted browser UI entry points: the picker
// is drawn by the browser, so there is no owner/revision handshake. An empty
// `space_id` is the profile theme, which Spaces without their own follow.
bool IsAvailable(Profile* profile);
// The saved tokens of this scope: the Space's own, else the profile's. A
// preview is never part of them.
base::DictValue GetTokens(Profile* profile, std::string_view space_id);
// Whether the Space has a saved theme of its own (a preview is not one).
bool HasSpaceTheme(Profile* profile, std::string_view space_id);
// Shows `tokens` wherever `space_id` is read until EndPreview: a window passes
// its own preview scope. Returns false when the tokens are invalid.
bool PreviewTokens(Profile* profile, std::string_view space_id,
                   const base::DictValue& tokens);
void EndPreview(Profile* profile);
// Settings' editor showing a Space's theme while it is dragged: PreviewTokens
// owned by `owner`, its document (as for Preview), so Cancel(owner) ends
// exactly this preview whichever Space the window shows by then, and the
// document's close or navigation ends it too.
bool PreviewSpaceTokens(Profile* profile, std::string_view owner,
                        std::string_view space_id, const base::DictValue& tokens);
// Ends the native preview only while it is the one shown in `scope`. Saving
// ends no preview of another scope, so whatever previewed a draft ends its own
// preview once the draft is saved or dropped.
void EndPreview(Profile* profile, std::string_view scope);
// For a view's destructor: the window may be mid-teardown, and a theme change
// reaching its half-destroyed views crashes, so the repaint comes afterwards.
void EndPreviewLater(Profile* profile);
bool IsPreviewing(Profile* profile, std::string_view scope);
// Validates whether SaveTokens would accept these tokens without writing.
bool CanSaveTokens(Profile* profile,
                   const std::optional<base::DictValue>& tokens);
// Saves the scope's tokens. For a Space, nullopt removes its own theme so it
// follows the profile again; for the profile, nullopt resets to the default.
bool SaveTokens(Profile* profile, std::string_view space_id,
                std::optional<base::DictValue> tokens);
// The first color a Space shows (its own, else the profile's), for its icon.
std::optional<SkColor> SpaceColor(Profile* profile, std::string_view space_id);

// How an Aura theme's light rises (the `aura` token): how high up the window
// it reaches and how far across, its strength, the corner it rises from, and
// the rim of light along the top.
inline constexpr double kAuraMinHeight = 0.15;
inline constexpr double kAuraMinSpread = 0.2;
struct Aura {
  enum class Origin { kLeading, kCenter, kTrailing };
  double height = 0.65;
  double spread = 0.6;
  double glow = 1;
  Origin origin = Origin::kLeading;
  bool rim = true;
};
// An Aura theme's light, or grain, the flat frame color cannot express.
// Colors are the ground, then the halo and core, already held to their text.
struct Backdrop {
  std::vector<SkColor> colors;
  float grain = 0;
  Aura aura;
};
std::optional<Backdrop> GetBackdrop(Profile* profile, std::string_view space_id,
                                    bool dark);

// The one shade a themed window shows everywhere (frame, toolbar, bubbles,
// menus, Aux's pages) in the window's mode, held to 7:1 against that mode's
// text. nullopt: the scope has no theme color.
std::optional<SkColor> GetThemeColor(Profile* profile, std::string_view space_id,
                                     bool dark);

// The accent Aux's own pages take; nullopt keeps their own (an older saved theme).
std::optional<SkColor> GetPageAccent(Profile* profile, std::string_view space_id,
                                     bool dark);
// The mode the person chose for Aux, for a page or window with no browser.
bool ChosenDark(Profile* profile);
// Whether a Space shows dark: its own mode, else the one chosen for Aux.
bool SpaceDark(Profile* profile, std::string_view space_id);
// The ink fills are drawn in on `surface`: light on a dark surface, dark on a
// light one, in the surface's own hue so a field or a selected row carries the
// theme instead of going grey. Neutral surfaces get a neutral ink.
SkColor TintedInk(SkColor surface);
// Whether `color` at `intensity` carries enough saturation to tint accents and
// text selection highlights instead of staying neutral.
bool HasStrongAccent(SkColor color, double intensity = 1.0);
// Opaque text-selection fill over `shade` (Space-tinted when `accent` has
// strong saturation and moves in the mode's contrast direction, otherwise
// neutral `TintedInk(shade)`), keeping `IsDark(shade) ? SK_ColorWHITE :
// SK_ColorBLACK` selection text at >= 7:1 contrast and >= 1.45 separation
// across resting, hovered, and active field states.
SkColor SelectionHighlight(SkColor shade,
                           std::optional<SkColor> accent = std::nullopt);
enum class ChromeControlState { kQuiet, kEmphasized, kActive };
SkColor ChromeControlFill(SkColor ink, ChromeControlState state);
// The window shade a Space shows in the current style: its theme's, or the
// default's, deepened for Glass and Capsule. `profile` may be null.
SkColor FrameShade(Profile* profile, std::string_view space_id, bool dark);
// The shade Aux's own pages take inside the page panel: the window's in
// Standard; in Glass and Capsule the deeper frame's, so page and frame read
// as one surface.
SkColor PagePanelShade(Profile* profile, std::string_view space_id, bool dark);
// The one edge every raised or floating surface takes on `surface` (fields,
// selected rows, popups, the command bar): a quiet hairline in the surface's
// own hue, never a bright outline.
SkColor GlassHairline(SkColor surface);
// Aux's neutral under a theme that names no color of its own.
SkColor DefaultShade(bool dark);
// Aux's dedicated dark obsidian palette for Incognito windows: unmistakably
// Aux and unmistakably private, never inheriting a Space's colors.
SkColor IncognitoShade();
base::DictValue IncognitoTokens();
// The default theme uses a near-black ground with a
// soft blue Aura light rising from the bottom centre, a rim of light along the
// top and a fine grain. A profile with no theme color of its own and no
// installed Chromium theme shows it; "Use default theme" returns to it.
base::DictValue DefaultTokens();
// Whether `tokens` shows the default theme's colors (the mode, grain and light
// are the person's own).
bool IsDefaultColors(const base::DictValue& tokens);
// What `tokens` shows in a mode: its window shade, or a gradient's stops, and
// its accent, for previews.
std::vector<SkColor> WindowShades(const base::DictValue& tokens, bool dark);
// The shades the window paints: the ground alone for a flat theme.
std::vector<SkColor> ShownShades(const base::DictValue& tokens, bool dark);
bool IsFlat(const base::DictValue& tokens);
// What a page needs to draw a theme as the window shows it: `light` and
// `dark` lists of #RRGGBB, the ground first, then the halo and core.
base::DictValue ShadesOf(const base::DictValue& tokens);
// The theme's `aura`, with Aux's own for anything it leaves out.
Aura AuraOf(const base::DictValue& tokens);
SkColor AccentColor(const base::DictValue& tokens, bool dark);
// The default's one-shade surfaces, for a window with no installed theme.
void AddDefaultColorMixers(ui::ColorProvider* provider, const ui::ColorProviderKey& key);

// Actual native consumers. An unconfigured profile returns the original key,
// opacity and blur radius exactly. Private/policy/accessibility modes win.
// A window passes its active Space; other callers get the profile theme.
ui::ColorProviderKey DecorateColorProviderKey(
    const Profile* profile, ui::ColorProviderKey key,
    std::string_view space_id = {});
float MaterialOpacity(Profile* profile, const ui::NativeTheme* native_theme,
                      float original);
float MaterialBlurRadius(Profile* profile, const ui::NativeTheme* native_theme,
                         float original);
bool HasBackgroundOverride(Profile* profile, std::string_view space_id = {});
// How much of the window shade tints the Liquid Glass behind it.
float GlassVeilOpacity();
// The shade a window of its own keeps over glass (the setup window), bare
// (Frosted) or not.
float GlassPanelOpacity();
// The expanded sidebar uses a lighter shade in a frosted window.
float GlassPopupOpacity();

// Resolve the common popup material for menus, hover cards and downloads.
bool GlassPopups();
// How much of the shade the veil keeps over the material: 1 when popups are
// solid.
float PopupVeilOpacity();
// A popup's fill on a window of `shade`: the shade at the veil's opacity.
SkColor PopupFill(SkColor shade);
// A hovered or focused row on a popup, and a pressed or selected one: the
// surface's own ink, faint, as a field's fill is.
SkColor PopupRowFill(SkColor shade, bool pressed = false);
// The sidebar and the gutter around the page are one surface, at this opacity.
float GlassSurfaceOpacity();
// The same one surface in a window with its tabs in the sidebar, where
// Appearance > Sidebar opacity sets it: the sidebar, the gutter around the
// page and a panel's surround all take this, so the frame is the sidebar's
// shade all the way round.
float GlassSidebarSurfaceOpacity();
// True while windows show Liquid Glass: the Tinted style, Reduce Transparency
// and Increase Contrast all give the opaque shade instead.
bool GlassWindow();
// True while windows show the Frosted material instead of Liquid Glass:
// Appearance › Transparency › Frosted, under the same system settings.
bool FrostedWindow();
// The same for one window: a window in full screen, or on its way into or out
// of it, has nothing behind it to show (views::InFullscreenSpace), so it is
// opaque whatever the choice, and its surface, sidebar and pages paint the
// Space's shade and Aura light at full strength, as an opaque window's do.
// `window` is the browser window's widget; null means the choice alone.
bool GlassWindow(const views::Widget* window);
bool FrostedWindow(const views::Widget* window);
// Appearance changed the window's transparency.
void NoteWindowMaterial(bool transparent, bool frosted);
// Opt-in companion for the sidebar's themed colors. Without Aux's color
// supplier the given foreground is returned unchanged, including its alpha.
SkColor SidebarForeground(const ui::ColorProviderKey& key,
                          const ui::ColorProvider* provider, SkColor original);
void NotifyProfileThemeChanged(Profile* profile);
}  // namespace aux_theme
#endif  // CHROME_BROWSER_THEMES_AUX_THEME_EDITOR_H_
