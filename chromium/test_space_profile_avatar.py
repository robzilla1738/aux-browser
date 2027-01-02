"""Guard the avatar passed when an Aux Space needs a new Chromium profile."""
from pathlib import Path
import re
import unittest

BROWSER = Path(__file__).resolve().parent / "tree/overlay/chrome/browser"


class SpaceProfileAvatarTests(unittest.TestCase):
    def test_profile_creation_uses_chromiums_placeholder(self):
        # Chromium 160 retired the legacy desktop avatars, including index 0.
        # Match the avatar argument independently of the profile name and callback.
        call = re.compile(r"ProfileManager::CreateMultiProfileAsync\s*\(\s*[^,]+,\s*([^,]+),")
        for path in (
            "ui/views/frame/aux_space_create_view.cc",
            "ui/views/frame/aux_space_menu.cc",
            "extensions/api/aux_browser_import/import_service.cc",
            "extensions/api/aux_browser_preferences/aux_organization_sync_api.cc",
        ):
            with self.subTest(path=path):
                avatars = call.findall((BROWSER / path).read_text())
                self.assertTrue(avatars, "Expected a new-profile call")
                for avatar in avatars:
                    self.assertEqual(avatar.strip(), "profiles::GetPlaceholderAvatarIndex()")


if __name__ == "__main__":
    unittest.main()
