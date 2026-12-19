// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
// Native integration keeps HTTP and raw CDP inputs distinct.
#ifndef CHROME_BROWSER_AUX_INSTALLATION_AUTH_H_
#define CHROME_BROWSER_AUX_INSTALLATION_AUTH_H_
#include "AuxSelectedStateHome.h"
#include <array>
#include <cstdint>
#include <optional>
#include <string>
#include <string_view>

#include "base/files/file_path.h"
#include "crypto/keypair.h"
namespace aux {
peer::NativeDaemonSignatureReply ObserveNativeDaemonChallenge(std::string_view challenge, bool observe_only = false);
std::optional<std::array<uint8_t, 32>> LoadAgentInboxV2MasterKey(const base::FilePath& home);
// Blocking functions: invoke on a MayBlock worker, never the UI thread.
base::FilePath StateHome();
std::optional<crypto::keypair::PrivateKey>
LoadInstallationPrivateKey(const base::FilePath &home);
std::optional<crypto::keypair::PublicKey>
ParseInstallationPublicKey(std::string_view json);
std::optional<crypto::keypair::PublicKey>
LoadInstallationPublicKey(const base::FilePath &home);
std::optional<std::string> SignDaemonChallenge(const base::FilePath &home,
                                               std::string_view challenge);
bool VerifyInstallationChallenge(const crypto::keypair::PublicKey &key,
                                 std::string_view challenge,
                                 std::string_view signature);
bool VerifyCdpChallenge(const crypto::keypair::PublicKey &key,
                        std::string_view challenge, std::string_view signature);
// The daemon's proof of itself: the installation key's signature of
// "Aux Daemon Proof v1\0", the caller's nonce and the daemon's challenge, each
// 32 bytes in base64. The prefix differs from the one a challenge is signed
// under, so a proof is never a signed challenge.
bool VerifyDaemonProof(const crypto::keypair::PublicKey &key,
                       std::string_view nonce, std::string_view challenge,
                       std::string_view proof);
} // namespace aux
#endif
