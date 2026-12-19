import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {chromiumTreeSource} from './chromium-tree-source.mjs';

const source = relative => process.env.AUX_THEME_DRAFT_SOURCE
  ? readFileSync(path.join(process.env.AUX_THEME_DRAFT_SOURCE, relative), 'utf8')
  : chromiumTreeSource(relative).toString('utf8');
// Compile the real preview, preference and rollback functions with small platform stand-ins.
function body(text, signature) {
  const start = text.indexOf(signature);
  assert.notEqual(start, -1, signature);
  let depth = 0;
  for (let i = text.indexOf('{', start); i < text.length; i++) {
    if (text[i] === '{') depth++;
    if (text[i] === '}' && --depth === 0) return text.slice(start, i + 1);
  }
  throw Error(`Unclosed function: ${signature}`);
}

test('theme drafts preview in memory and preserve later choices when cancelled', () => {
  const editor = source('chrome/browser/themes/aux_theme_editor.cc');
  const header = source('chrome/browser/themes/aux_theme_editor.h');
  const picker = source('chrome/browser/ui/views/frame/aux_theme_picker.cc');
  const functions = signatures => signatures.map(signature => body(editor, signature)).join('\n');
  const code = `
#include <algorithm>
#include <cassert>
#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
struct Profile {};
#define BUILDFLAG(flag) 1
namespace views {
std::optional<bool> vibrancy, frosted;
void SetWindowMaterialPreview(std::optional<bool> v, std::optional<bool> f) {
  vibrancy = v;
  frosted = f;
}
}
namespace base {
template<class T> struct WeakPtr {
  T* value; WeakPtr(T* p):value(p){} T* get() const { return value; }
  explicit operator bool() const { return value != nullptr; }
};
}
struct Prefs {
  std::string saved = "standard";
  const std::string& GetString(const char*) { return saved; }
  void SetString(const char*, const char* value) { saved = value; }
};
struct BrowserProcess { Prefs prefs; Prefs* local_state() { return &prefs; } } process;
auto* g_browser_process = &process;
namespace extensions {
bool transparent = false, frosted = false;
bool ReadAuxWindowVibrancyEnabled() { return transparent; }
bool ReadAuxWindowFrosted() { return frosted; }
bool WriteAuxWindowVibrancyEnabled(bool t, bool f) { transparent=t; frosted=t&&f; return true; }
}
namespace aux_theme {
${body(header, 'enum class WindowStyle')};
constexpr const char* kWindowStylePref = "style";
std::optional<WindowStyle> g_window_style, g_preview_window_style;
std::optional<int> g_preview_window_material;
std::optional<bool> g_window_material, g_window_frosted;
uint64_t g_window_style_revision = 0, g_window_material_revision = 0;
uint64_t g_window_style_preview_token = 0, g_window_material_preview_token = 0;
const char* WindowStyleName(WindowStyle);
${functions([
    'WindowStyle WindowStyleFor(', 'std::optional<WindowStyle> ParseWindowStyle(',
    'WindowStyle GetWindowStyle()', 'WindowStyle EffectiveWindowStyle()', 'uint64_t PreviewWindowStyle(',
    'bool ClearWindowStylePreview(', 'uint64_t WindowStylePreviewToken()', 'void SetWindowStyle(',
    'const char* WindowStyleName(WindowStyle style)', 'uint64_t WindowStyleRevision()',
    'int GetWindowMaterial()', 'int EffectiveWindowMaterial()', 'uint64_t PreviewWindowMaterial(',
    'bool ClearWindowMaterialPreview(', 'uint64_t WindowMaterialPreviewToken()',
    'void NoteWindowMaterial(', 'uint64_t WindowMaterialRevision()',
  ])}
void NotifyProfileThemeChanged(Profile*) {}
}
${body(picker, 'bool CommitWindowMaterial(')}
${body(picker, 'bool RestoreWindowAppearanceState(')}
${body(picker, 'void RestoreWindowAppearance(')}
constexpr int IDS_AUX_THEME_CHANGED_ELSEWHERE = 1;
struct Picker {
  Profile profile;
  base::WeakPtr<Profile> profile_ = &profile;
  std::optional<aux_theme::WindowStyle> previewed_style_;
  std::optional<int> previewed_material_;
  std::optional<uint64_t> style_preview_token_, material_preview_token_;
  uint64_t style_revision_ = aux_theme::WindowStyleRevision();
  uint64_t material_revision_ = aux_theme::WindowMaterialRevision();
  bool conflict = false;
  bool Unchanged() { return true; }
  void SyncWindowControls() {}
  void ShowError(int id) { conflict = id == IDS_AUX_THEME_CHANGED_ELSEWHERE; }
  ${body(picker, 'bool AppearanceUnchanged()')}
  ${body(picker, 'void PreviewStyle(')}
  ${body(picker, 'void PreviewMaterial(')}
  ${body(picker, 'bool FinishAppearanceCommit(')}
  ${body(picker, 'void RestoreAppearance()')}
};
using S = aux_theme::WindowStyle;
void reset() { aux_theme::SetWindowStyle(S::kStandard); CommitWindowMaterial(0); }
int main() {
  for (bool glass : {false, true}) {
    extensions::transparent = glass;
    process.prefs.saved = "capsule";
    aux_theme::g_window_style.reset();
    const auto expected = glass ? S::kGlassCapsule : S::kStandardCapsule;
    assert(aux_theme::GetWindowStyle() == expected);
    assert(process.prefs.saved == aux_theme::WindowStyleName(expected));
    extensions::transparent = !glass;
    aux_theme::g_window_style.reset();
    assert(aux_theme::GetWindowStyle() == expected);
  }
  reset();
  { Picker a; a.PreviewStyle(S::kGlass); a.PreviewMaterial(1);
    assert(aux_theme::EffectiveWindowStyle()==S::kGlass && aux_theme::EffectiveWindowMaterial()==1);
    assert(process.prefs.saved=="standard" && !extensions::transparent);
    assert(views::vibrancy==true && views::frosted==false);
    a.RestoreAppearance();
    assert(aux_theme::EffectiveWindowStyle()==S::kStandard && aux_theme::EffectiveWindowMaterial()==0);
    assert(!views::vibrancy && !views::frosted); }
  reset();
  { Picker a; a.PreviewStyle(S::kGlass); a.PreviewMaterial(1);
    aux_theme::SetWindowStyle(S::kGlassCapsule); aux_theme::SetWindowStyle(S::kGlass);
    CommitWindowMaterial(2); CommitWindowMaterial(1);
    a.PreviewStyle(S::kStandardCapsule); a.PreviewMaterial(2);
    assert(a.conflict);
    a.RestoreAppearance();
    assert(aux_theme::EffectiveWindowStyle()==S::kGlass && aux_theme::EffectiveWindowMaterial()==1); }
  reset();
  { Picker a; a.PreviewStyle(S::kGlass); a.PreviewMaterial(1);
    Picker b; b.PreviewStyle(S::kGlassCapsule); b.PreviewMaterial(2);
    a.RestoreAppearance();
    assert(aux_theme::EffectiveWindowStyle()==S::kGlassCapsule && aux_theme::EffectiveWindowMaterial()==2);
    b.RestoreAppearance();
    assert(aux_theme::EffectiveWindowStyle()==S::kStandard && aux_theme::EffectiveWindowMaterial()==0); }
  reset();
  { Picker a; a.PreviewStyle(S::kGlass); a.PreviewMaterial(2);
    assert(a.AppearanceUnchanged());
    assert(a.FinishAppearanceCommit(CommitWindowMaterial(2)));
    a.RestoreAppearance();
    assert(process.prefs.saved=="glass" && extensions::transparent && extensions::frosted);
    assert(aux_theme::EffectiveWindowStyle()==S::kGlass && aux_theme::EffectiveWindowMaterial()==2); }
}
`;
  const folder = mkdtempSync(path.join(tmpdir(), 'aux-theme-draft-'));
  try {
    writeFileSync(path.join(folder, 'test.cc'), code);
    execFileSync('xcrun', ['clang++', '-std=c++20', path.join(folder, 'test.cc'), '-o', path.join(folder, 'test')]);
    execFileSync(path.join(folder, 'test'));
  } finally { rmSync(folder, {recursive: true, force: true}); }
});
