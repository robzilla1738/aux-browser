// Copyright 2026 The Aux Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.
#include "chrome/browser/ui/views/profiles/aux_profile_indicator_icon.h"

#include <string_view>

#include "base/memory/raw_ptr_exclusion.h"

#include "chrome/browser/profiles/profile_attributes_entry.h"
#include "chrome/grit/generated_resources.h"
#include "ui/gfx/vector_icon_types.h"

namespace aux {
namespace {
#include "chrome/browser/ui/views/profiles/aux_profile_indicator_icons.inc"
const ProfileIndicatorIconDescriptor kIcons[] = {
    {"sun", IDS_AUX_PROFILE_ICON_SUN, &kSunIcon},
    {"moon", IDS_AUX_PROFILE_ICON_MOON, &kMoonIcon},
    {"cloud", IDS_AUX_PROFILE_ICON_CLOUD, &kCloudIcon},
    {"zap", IDS_AUX_PROFILE_ICON_ZAP, &kZapIcon},
    {"heart", IDS_AUX_PROFILE_ICON_HEART, &kHeartIcon},
    {"flame", IDS_AUX_PROFILE_ICON_FLAME, &kFlameIcon},
    {"star", IDS_AUX_PROFILE_ICON_STAR, &kStarIcon},
    {"magic_wand", IDS_AUX_PROFILE_ICON_MAGIC_WAND, &kMagicWandIcon},
    {"thumbs_up", IDS_AUX_PROFILE_ICON_THUMBS_UP, &kThumbsUpIcon},
    {"diamond", IDS_AUX_PROFILE_ICON_DIAMOND, &kDiamondIcon},
    {"book", IDS_AUX_PROFILE_ICON_BOOK, &kBookIcon},
    {"magic_book", IDS_AUX_PROFILE_ICON_MAGIC_BOOK, &kMagicBookIcon},
    {"hourglass", IDS_AUX_PROFILE_ICON_HOURGLASS, &kHourglassIcon},
    {"clock", IDS_AUX_PROFILE_ICON_CLOCK, &kClockIcon},
    {"smile", IDS_AUX_PROFILE_ICON_SMILE, &kSmileIcon},
    {"slime", IDS_AUX_PROFILE_ICON_SLIME, &kSlimeIcon},
    {"lock", IDS_AUX_PROFILE_ICON_LOCK, &kLockIcon},
    {"map_pin", IDS_AUX_PROFILE_ICON_MAP_PIN, &kMapPinIcon},
    {"pin", IDS_AUX_PROFILE_ICON_PIN, &kPinIcon},
    {"tag", IDS_AUX_PROFILE_ICON_TAG, &kTagIcon},
    {"flag", IDS_AUX_PROFILE_ICON_FLAG, &kFlagIcon},
    {"shopping_bag", IDS_AUX_PROFILE_ICON_SHOPPING_BAG, &kShoppingBagIcon},
    {"suitcase", IDS_AUX_PROFILE_ICON_SUITCASE, &kSuitcaseIcon},
    {"banknote", IDS_AUX_PROFILE_ICON_BANKNOTE, &kBanknoteIcon},
    {"telescope", IDS_AUX_PROFILE_ICON_TELESCOPE, &kTelescopeIcon},
    {"trophy", IDS_AUX_PROFILE_ICON_TROPHY, &kTrophyIcon},
    {"rocket", IDS_AUX_PROFILE_ICON_ROCKET, &kRocketIcon},
    {"ticket", IDS_AUX_PROFILE_ICON_TICKET, &kTicketIcon},
    {"camera", IDS_AUX_PROFILE_ICON_CAMERA, &kCameraIcon},
    {"folder", IDS_AUX_PROFILE_ICON_FOLDER, &kFolderIcon},
    {"bookmark", IDS_AUX_PROFILE_ICON_BOOKMARK, &kBookmarkIcon},
    {"pencil", IDS_AUX_PROFILE_ICON_PENCIL, &kPencilIcon},
    {"write", IDS_AUX_PROFILE_ICON_WRITE, &kWriteIcon},
    {"brush", IDS_AUX_PROFILE_ICON_BRUSH, &kBrushIcon},
    {"palette", IDS_AUX_PROFILE_ICON_PALETTE, &kPaletteIcon},
    {"half_circle", IDS_AUX_PROFILE_ICON_HALF_CIRCLE, &kHalfCircleIcon},
    {"atom", IDS_AUX_PROFILE_ICON_ATOM, &kAtomIcon},
    {"headphones", IDS_AUX_PROFILE_ICON_HEADPHONES, &kHeadphonesIcon},
    {"bell", IDS_AUX_PROFILE_ICON_BELL, &kBellIcon},
    {"email", IDS_AUX_PROFILE_ICON_EMAIL, &kEmailIcon},
    {"chart", IDS_AUX_PROFILE_ICON_CHART, &kChartIcon},
    {"form_circle", IDS_AUX_PROFILE_ICON_CIRCLE, &kFormCircleIcon},
    {"form_square", IDS_AUX_PROFILE_ICON_SQUARE, &kFormSquareIcon},
    {"form_diamond", IDS_AUX_PROFILE_ICON_DIAMOND, &kFormDiamondIcon},
    {"form_flower", IDS_AUX_PROFILE_ICON_FLOWER, &kFormFlowerIcon},
    {"cursor", IDS_AUX_PROFILE_ICON_CURSOR, &kCursorIcon},
    {"console", IDS_AUX_PROFILE_ICON_CONSOLE, &kConsoleIcon},
    {"bubble", IDS_AUX_PROFILE_ICON_BUBBLE, &kBubbleIcon},
};
}  // namespace

base::span<const ProfileIndicatorIconDescriptor> ProfileIndicatorIcons() {
  return kIcons;
}

const gfx::VectorIcon* ProfileIndicatorIcon(
    const ProfileAttributesEntry* entry) {
  if (!entry) {
    return nullptr;
  }
  const std::string name = entry->GetAuxProfileIndicatorIconName();
  for (const auto& candidate : kIcons) {
    if (candidate.name == name) {
      return candidate.icon;
    }
  }
  return nullptr;
}
}  // namespace aux
