// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef UI_VIEWS_CONTROLS_LABEL_LAYER_POLICY_H_
#define UI_VIEWS_CONTROLS_LABEL_LAYER_POLICY_H_

#include "ui/base/class_property.h"
#include "ui/views/views_export.h"

namespace views {
// Widget property for windows whose views can move between opaque and
// translucent layers. Only the latter need grayscale text antialiasing.
VIEWS_EXPORT extern const ui::ClassProperty<bool>* const
    kAdaptLabelAntialiasingToLayer;
}  // namespace views

#endif  // UI_VIEWS_CONTROLS_LABEL_LAYER_POLICY_H_
