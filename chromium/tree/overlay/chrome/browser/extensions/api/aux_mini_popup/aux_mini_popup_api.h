// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_EXTENSIONS_API_AUX_MINI_POPUP_AUX_MINI_POPUP_API_H_
#define CHROME_BROWSER_EXTENSIONS_API_AUX_MINI_POPUP_AUX_MINI_POPUP_API_H_
#include <optional>
#include <string>

#include "chrome/browser/extensions/api/aux_common/aux_api.h"
#include "ui/shell_dialogs/select_file_dialog.h"
class PrefRegistrySimple;
class Profile;
namespace ui {
class Accelerator;
}
namespace aux {
// Implemented beside the native shortcut table and menu conflict queries.
bool IsAuxScreenShortcutReserved(const ui::Accelerator& key);
}
namespace extensions {
void RefreshAuxScreenShortcut();
void InitializeAuxMiniPopup(Profile* profile);
void ShutdownAuxMiniPopup();
// Shares the real atomic registration/persistence path with Settings.
std::optional<std::string> SetAuxMiniPopupShortcut(Profile* profile,
                                                  const std::string& shortcut);
void RegisterAuxPopupLocalStatePrefs(PrefRegistrySimple* registry);
class AuxMiniPopupFunction : public AuxFunction,
                             public ui::SelectFileDialog::Listener {
 public:
  AuxMiniPopupFunction();

 protected:
  ~AuxMiniPopupFunction() override;
  ResponseAction RunAux() override;

 private:
  void FileSelected(const ui::SelectedFileInfo& file, int index) override;
  void FileSelectionCanceled() override;
  void CompleteDirectory(std::optional<std::string> path);
  scoped_refptr<ui::SelectFileDialog> dialog_;
  scoped_refptr<AuxMiniPopupFunction> picker_hold_;
};
class AuxMiniPopupHideFunction final : public AuxMiniPopupFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxMiniPopup.hide", AUXMINIPOPUP_HIDE)
 protected:
  ~AuxMiniPopupHideFunction() override = default;
};
class AuxMiniPopupGetEnabledFunction final : public AuxMiniPopupFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxMiniPopup.getEnabled", AUXMINIPOPUP_GETENABLED)
 protected:
  ~AuxMiniPopupGetEnabledFunction() override = default;
};
class AuxMiniPopupSetEnabledFunction final : public AuxMiniPopupFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxMiniPopup.setEnabled", AUXMINIPOPUP_SETENABLED)
 protected:
  ~AuxMiniPopupSetEnabledFunction() override = default;
};
class AuxMiniPopupGetShortcutFunction final : public AuxMiniPopupFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxMiniPopup.getShortcut",
                             AUXMINIPOPUP_GETSHORTCUT)
 protected:
  ~AuxMiniPopupGetShortcutFunction() override = default;
};
class AuxMiniPopupSetShortcutFunction final : public AuxMiniPopupFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxMiniPopup.setShortcut",
                             AUXMINIPOPUP_SETSHORTCUT)
 protected:
  ~AuxMiniPopupSetShortcutFunction() override = default;
};
class AuxMiniPopupSetStateFunction final : public AuxMiniPopupFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxMiniPopup.setState", AUXMINIPOPUP_SETSTATE)
 protected:
  ~AuxMiniPopupSetStateFunction() override = default;
};
class AuxMiniPopupSetSizeFunction final : public AuxMiniPopupFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxMiniPopup.setSize", AUXMINIPOPUP_SETSIZE)
 protected:
  ~AuxMiniPopupSetSizeFunction() override = default;
};
class AuxMiniPopupSetOptionWindowSizeFunction final
    : public AuxMiniPopupFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxMiniPopup.setOptionWindowSize",
                             AUXMINIPOPUP_SETOPTIONWINDOWSIZE)
 protected:
  ~AuxMiniPopupSetOptionWindowSizeFunction() override = default;
};
class AuxMiniPopupPickDirectoryFunction final : public AuxMiniPopupFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxMiniPopup.pickDirectory",
                             AUXMINIPOPUP_PICKDIRECTORY)
 protected:
  ~AuxMiniPopupPickDirectoryFunction() override = default;
};
class AuxMiniPopupSwitchProfileFunction final : public AuxMiniPopupFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxMiniPopup.switchProfile",
                             AUXMINIPOPUP_SWITCHPROFILE)
 protected:
  ~AuxMiniPopupSwitchProfileFunction() override = default;
};
class AuxMiniPopupCaptureScreenFunction final : public AuxMiniPopupFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxMiniPopup.captureScreen",
                             AUXMINIPOPUP_CAPTURESCREEN)
 protected:
  ~AuxMiniPopupCaptureScreenFunction() override = default;
};
class AuxMiniPopupTakeScreenSelectionFunction final : public AuxMiniPopupFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxMiniPopup.takeScreenSelection",
                             AUXMINIPOPUP_TAKESCREENSELECTION)
 protected:
  ~AuxMiniPopupTakeScreenSelectionFunction() override = default;
};
class AuxMiniPopupFinishScreenSelectionFunction final : public AuxMiniPopupFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxMiniPopup.finishScreenSelection",
                             AUXMINIPOPUP_FINISHSCREENSELECTION)
 protected:
  ~AuxMiniPopupFinishScreenSelectionFunction() override = default;
};
class AuxMiniPopupGetScreenShortcutFunction final : public AuxMiniPopupFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxMiniPopup.getScreenShortcut",
                             AUXMINIPOPUP_GETSCREENSHORTCUT)
 protected:
  ~AuxMiniPopupGetScreenShortcutFunction() override = default;
};
class AuxMiniPopupSetScreenShortcutFunction final : public AuxMiniPopupFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxMiniPopup.setScreenShortcut",
                             AUXMINIPOPUP_SETSCREENSHORTCUT)
 protected:
  ~AuxMiniPopupSetScreenShortcutFunction() override = default;
};
class AuxMiniPopupGetSlipstreamEnabledFunction final : public AuxMiniPopupFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxMiniPopup.getSlipstreamEnabled",
                             AUXMINIPOPUP_GETSLIPSTREAMENABLED)
 protected:
  ~AuxMiniPopupGetSlipstreamEnabledFunction() override = default;
};
class AuxMiniPopupSetSlipstreamEnabledFunction final : public AuxMiniPopupFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxMiniPopup.setSlipstreamEnabled",
                             AUXMINIPOPUP_SETSLIPSTREAMENABLED)
 protected:
  ~AuxMiniPopupSetSlipstreamEnabledFunction() override = default;
};
class AuxMiniPopupGetSlipstreamShortcutFunction final : public AuxMiniPopupFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxMiniPopup.getSlipstreamShortcut",
                             AUXMINIPOPUP_GETSLIPSTREAMSHORTCUT)
 protected:
  ~AuxMiniPopupGetSlipstreamShortcutFunction() override = default;
};
class AuxMiniPopupSetSlipstreamShortcutFunction final : public AuxMiniPopupFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxMiniPopup.setSlipstreamShortcut",
                             AUXMINIPOPUP_SETSLIPSTREAMSHORTCUT)
 protected:
  ~AuxMiniPopupSetSlipstreamShortcutFunction() override = default;
};
class AuxMiniPopupTakeSlipstreamRequestFunction final : public AuxMiniPopupFunction {
 public:
  DECLARE_EXTENSION_FUNCTION("auxMiniPopup.takeSlipstreamRequest",
                             AUXMINIPOPUP_TAKESLIPSTREAMREQUEST)
 protected:
  ~AuxMiniPopupTakeSlipstreamRequestFunction() override = default;
};
}  // namespace extensions
#endif
