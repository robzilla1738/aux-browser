// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.
#include "chrome/browser/ui/aux_preview/aux_peek_motion.h"

#include <algorithm>
#include <cmath>

namespace aux::preview {
namespace {
// Land exactly on the live window. Reversing even a few pixels under the
// fading page makes the two sets of rounded corners visibly separate.
constexpr double kOpenOmega = 29, kOpenZeta = 1;
constexpr double kCloseOmega = 26;
constexpr double kExpandOmega = 24;
// The page fades in once the panel is this far, over this long, and the
// panel then fades from under it.
constexpr double kSheetAt = 0.97;
constexpr double kSheetIn = 0.12;
constexpr double kPanelOut = 0.065;
// A seed appears over its first few frames, not at once.
constexpr double kPanelIn = 0.06;
constexpr double kScrimIn = 0.2;
// On a close the page dissolves first, then the dim lifts.
constexpr double kSheetOut = 0.09;
constexpr double kScrimOut = 0.22;
constexpr double kExpandScrimOut = 0.18;

double Smooth(double x) {
  x = std::clamp(x, 0.0, 1.0);
  return x * x * (3 - 2 * x);
}

PanelSpring SpringFor(PeekFlight::Kind kind) {
  PanelSpring spring;
  spring.target = 1;
  switch (kind) {
    case PeekFlight::Kind::kOpen:
      spring.omega = kOpenOmega;
      spring.zeta = kOpenZeta;
      break;
    case PeekFlight::Kind::kClose:
      spring.omega = kCloseOmega;
      break;
    case PeekFlight::Kind::kExpand:
      spring.omega = kExpandOmega;
      break;
  }
  return spring;
}

float Lerp(float from, float to, double t) {
  return static_cast<float>(from + (to - from) * t);
}

float Place(float start, float size, float lower, float upper) {
  if (upper - lower <= size) return lower + (upper - lower - size) / 2;
  return std::clamp(start, lower, upper - size);
}
}  // namespace

ClickPeek ClickPeekFor(bool shift, bool option, bool other_keys, const PeekSettings& settings) {
  if (other_keys) return ClickPeek::kNone;
  if (shift && option) return settings.ghost ? ClickPeek::kGhost : ClickPeek::kNone;
  if (shift) return settings.shift_click ? ClickPeek::kShiftClick : ClickPeek::kNone;
  if (option) return ClickPeek::kNone;
  if (settings.every_link) return ClickPeek::kEveryLink;
  return settings.other_sites ? ClickPeek::kOtherSite : ClickPeek::kNone;
}

gfx::RectF PeekSeedRect(const gfx::RectF& sheet, const gfx::PointF& press, const gfx::RectF& card) {
  const float width = sheet.width() * kSeedScale;
  const float height = sheet.height() * kSeedScale;
  return gfx::RectF(Place(press.x() - width / 2, width, card.x(), card.right()),
                    Place(press.y() - height / 2, height, card.y(), card.bottom()), width, height);
}

gfx::RectF PeekBetween(const gfx::RectF& from, const gfx::RectF& to, double progress) {
  return gfx::RectF(Lerp(from.x(), to.x(), progress), Lerp(from.y(), to.y(), progress),
                    std::max(0.f, Lerp(from.width(), to.width(), progress)),
                    std::max(0.f, Lerp(from.height(), to.height(), progress)));
}

PeekFlight::PeekFlight(Kind kind, float sheet, float scrim, float panel)
    : kind_(kind),
      sheet_from_(std::clamp(sheet, 0.f, 1.f)),
      scrim_from_(std::clamp(scrim, 0.f, 1.f)),
      panel_from_(std::clamp(panel, 0.f, 1.f)),
      spring_(SpringFor(kind)) {}

void PeekFlight::Step(double seconds) {
  const double t = std::isfinite(seconds) ? std::clamp(seconds, 0.0, 0.1) : 0;
  elapsed_ += t;
  spring_.Step(t);
  if (kind_ != Kind::kOpen) return;
  if (!sheet_start_ && spring_.value >= kSheetAt) sheet_start_ = elapsed_;
  if (sheet_start_ && !sheet_full_ && elapsed_ - *sheet_start_ >= kSheetIn) sheet_full_ = elapsed_;
}

float PeekFlight::scrim() const {
  switch (kind_) {
    case Kind::kOpen:
      return Lerp(scrim_from_, 1, Smooth(elapsed_ / kScrimIn));
    case Kind::kClose:
      return Lerp(scrim_from_, 0, Smooth(elapsed_ / kScrimOut));
    case Kind::kExpand:
      return Lerp(scrim_from_, 0, Smooth(elapsed_ / kExpandScrimOut));
  }
}

float PeekFlight::panel() const {
  const double p = progress();
  switch (kind_) {
    case Kind::kOpen:
      if (sheet_full_) return 1 - static_cast<float>(Smooth((elapsed_ - *sheet_full_) / kPanelOut));
      return static_cast<float>(Smooth(elapsed_ / kPanelIn));
    case Kind::kClose:
      return Lerp(panel_from_, 1, Smooth(elapsed_ / kSheetOut)) *
             (1 - static_cast<float>(Smooth((p - 0.37) / 0.55)));
    case Kind::kExpand:
      // The promoted page is already live in the destination. Carry only
      // a translucent trace of the sheet over it, never a blank page.
      return Lerp(panel_from_, 0, Smooth(p / 0.95));
  }
}

float PeekFlight::sheet() const {
  switch (kind_) {
    case Kind::kOpen:
      return sheet_start_ ? static_cast<float>(Smooth((elapsed_ - *sheet_start_) / kSheetIn)) : 0;
    case Kind::kClose:
      return Lerp(sheet_from_, 0, Smooth(elapsed_ / kSheetOut));
    case Kind::kExpand:
      return 0;
  }
}

bool PeekFlight::landed() const {
  if (elapsed_ >= kLongest) return true;
  if (kind_ == Kind::kOpen) {
    return spring_.Resting() && sheet_full_ && elapsed_ - *sheet_full_ >= kPanelOut &&
        elapsed_ >= kScrimIn;
  }
  const double scrim_out = kind_ == Kind::kClose ? kScrimOut : kExpandScrimOut;
  return panel() <= 0 && elapsed_ >= std::max(scrim_out, kSheetOut);
}

}  // namespace aux::preview
