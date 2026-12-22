// Copyright 2026 Aux Authors. BSD-style license: see //LICENSE.

#import <AppKit/AppKit.h>
#import <Security/AuthSession.h>

#include <fcntl.h>
#include <pwd.h>
#include <sys/stat.h>
#include <unistd.h>

#include <cstdlib>
#include <string>
#include <string_view>

#include "base/command_line.h"
#include "base/files/file_path.h"
#include "base/files/scoped_file.h"
#include "base/process/launch.h"
#include "base/strings/sys_string_conversions.h"
#include "chrome/browser/aux/aux_development_build.h"

namespace aux::peer {

namespace {

bool HasGraphicSessionAccess() {
  SessionAttributeBits attributes;
  return SessionGetInfo(callerSecuritySession, nullptr, &attributes) ==
             errSecSuccess &&
         (attributes & sessionHasGraphicAccess);
}

std::string SanitizeDiagnosticLine(std::string_view raw) {
  std::string out;
  out.reserve(raw.size());
  for (unsigned char ch : raw) {
    if (ch >= 0x20 && ch <= 0x7e) {
      out.push_back(static_cast<char>(ch));
    }
  }
  return out;
}

// Reads the latest diagnostic line from ~/Library/Logs/Aux/startup-refusal.log
// (strictly non-secret stage/reason/detail lines written by Aux). When
// `prefer_daemon_line` is true (a paired daemon refusal), prefers the daemon
// refusal line ONLY if it immediately precedes the browser's latest line,
// avoiding stale daemon lines from earlier launches.
std::string ReadLatestRefusalDiagnosticLine(bool prefer_daemon_line) {
  const auto home = development::StateHome();
  if (!home) {
    return {};
  }
  const std::string path = *home + "/Library/Logs/Aux/startup-refusal.log";
  base::ScopedFD fd(open(path.c_str(), O_RDONLY | O_NOFOLLOW | O_CLOEXEC));
  if (!fd.is_valid()) {
    return {};
  }
  struct stat st{};
  if (fstat(fd.get(), &st) != 0 || !S_ISREG(st.st_mode) ||
      st.st_uid != geteuid() || st.st_size <= 0) {
    return {};
  }
  constexpr off_t kMaxTail = 2048;
  const off_t offset = st.st_size > kMaxTail ? st.st_size - kMaxTail : 0;
  const size_t to_read = static_cast<size_t>(st.st_size - offset);
  std::string buffer(to_read, '\0');
  const ssize_t n = pread(fd.get(), buffer.data(), to_read, offset);
  if (n <= 0) {
    return {};
  }
  buffer.resize(static_cast<size_t>(n));
  std::string previous_line;
  std::string last_line;
  size_t pos = 0;
  while (pos < buffer.size()) {
    const size_t end = buffer.find('\n', pos);
    const std::string line =
        end == std::string::npos ? buffer.substr(pos) : buffer.substr(pos, end - pos);
    if (!line.empty()) {
      previous_line = std::move(last_line);
      last_line = line;
    }
    if (end == std::string::npos) {
      break;
    }
    pos = end + 1;
  }
  if (prefer_daemon_line &&
      previous_line.starts_with("Aux daemon startup refused:")) {
    return SanitizeDiagnosticLine(previous_line);
  }
  return SanitizeDiagnosticLine(last_line);
}

}  // namespace

void ShowPolicyDowngradeAlert() {
  if (![NSThread isMainThread] || !HasGraphicSessionAccess()) {
    return;
  }

  // There is no browser window or Chromium resource bundle at this point.
  @autoreleasepool {
    [NSApplication.sharedApplication activate];
    NSURL* download = [NSURL URLWithString:@"https://withaux.com/download"];
    NSAlert* alert = [[NSAlert alloc] init];
    alert.messageText = @"This copy of Aux is out of date";
    alert.informativeText =
        @"Your Aux data was used by a newer version. Get the latest Aux to continue.";
    [alert addButtonWithTitle:@"Get Latest"];
    [alert addButtonWithTitle:@"Quit"].keyEquivalent = @"\033";
    if ([alert runModal] != NSAlertFirstButtonReturn) {
      return;
    }

    NSWorkspace* workspace = NSWorkspace.sharedWorkspace;
    NSURL* browser = [workspace URLForApplicationToOpenURL:download];
    // A newer copy may have the same bundle identifier. Sending HTTPS back
    // through the default handler can reopen this stale copy instead.
    if (!browser || [[NSBundle bundleWithURL:browser].bundleIdentifier
                        isEqualToString:NSBundle.mainBundle.bundleIdentifier]) {
      browser = [workspace URLForApplicationWithBundleIdentifier:@"com.apple.Safari"];
    }
    if (browser) {
      base::CommandLine open(base::FilePath("/usr/bin/open"));
      open.AppendArg("-a");
      open.AppendArgPath(base::FilePath(base::SysNSStringToUTF8(browser.path)));
      open.AppendArg(base::SysNSStringToUTF8(download.absoluteString));
      std::string output;
      if (base::GetAppOutput(open, &output)) {
        return;
      }
    }

    NSAlert* link = [[NSAlert alloc] init];
    link.messageText = @"Download the latest Aux";
    link.informativeText = download.absoluteString;
    [link addButtonWithTitle:@"Copy Download Link"];
    [link addButtonWithTitle:@"Quit"].keyEquivalent = @"\033";
    if ([link runModal] == NSAlertFirstButtonReturn) {
      NSPasteboard* pasteboard = NSPasteboard.generalPasteboard;
      [pasteboard clearContents];
      [pasteboard setString:download.absoluteString forType:NSPasteboardTypeString];
    }
  }
}

void ShowStartupRefusalAlert(const char* stage, const char* detail) {
  if (![NSThread isMainThread] || !HasGraphicSessionAccess()) {
    return;
  }

  // There is no browser window or Chromium resource bundle at this point.
  @autoreleasepool {
    [NSApplication.sharedApplication activate];
    const bool prefer_daemon_line =
        !stage || std::string_view(stage) != "user-directories";
    std::string diagnostic = ReadLatestRefusalDiagnosticLine(prefer_daemon_line);
    if (diagnostic.empty()) {
      diagnostic = std::string("stage=") + (stage ? stage : "unknown");
      if (detail && detail[0] != '\0') {
        diagnostic += std::string(" detail=") + detail;
      }
    } else if (detail && detail[0] != '\0' &&
               diagnostic.find("detail=") == std::string::npos) {
      diagnostic += std::string(" detail=") + detail;
    }

    NSString* ns_diagnostic = base::SysUTF8ToNSString(diagnostic);
    NSAlert* alert = [[NSAlert alloc] init];
    alert.alertStyle = NSAlertStyleWarning;
    alert.messageText = @"Aux couldn\u2019t start safely";
    alert.informativeText = [NSString
        stringWithFormat:
            @"Aux stopped during startup verification to protect your existing "
            @"profile. None of your browser data was deleted.\n\n"
            @"Details: %@\n\n"
            @"Logs are saved in ~/Library/Logs/Aux/startup-refusal.log.",
            ns_diagnostic];
    [alert addButtonWithTitle:@"Open Logs Folder"];
    [alert addButtonWithTitle:@"Copy Diagnostics"];
    [alert addButtonWithTitle:@"Quit"].keyEquivalent = @"\033";

    const NSModalResponse response = [alert runModal];
    if (response == NSAlertFirstButtonReturn) {
#if defined(OFFICIAL_BUILD) && !defined(AUX_DEVELOPMENT_IDENTITY)
      NSString* logs_path =
          [NSHomeDirectory() stringByAppendingPathComponent:@"Library/Logs/Aux"];
#else
      const auto home = development::StateHome();
      if (!home) return;
      NSString* logs_path = [base::SysUTF8ToNSString(*home)
          stringByAppendingPathComponent:@"Library/Logs/Aux"];
#endif
      [NSWorkspace.sharedWorkspace openURL:[NSURL fileURLWithPath:logs_path
                                                      isDirectory:YES]];
    } else if (response == NSAlertSecondButtonReturn) {
      NSPasteboard* pasteboard = NSPasteboard.generalPasteboard;
      [pasteboard clearContents];
      [pasteboard setString:ns_diagnostic forType:NSPasteboardTypeString];
    }
  }
}

}  // namespace aux::peer
