// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#ifndef CHROME_BROWSER_EXTENSIONS_API_AUX_ACCOUNT_AUX_ACCOUNT_API_H_
#define CHROME_BROWSER_EXTENSIONS_API_AUX_ACCOUNT_AUX_ACCOUNT_API_H_
#include "base/files/file_path.h"
#include "base/functional/callback.h"
#include "base/values.h"
#include "base/time/time.h"
#include "chrome/browser/aux/installation_auth.h"
#include "chrome/browser/extensions/api/aux_common/aux_api.h"
#include "url/gurl.h"
namespace extensions {
base::ListValue ReadAuxProfileSecurity(base::FilePath home,
                                       base::ListValue profiles);
void FetchAuxProfileSecurity(base::FilePath home, base::ListValue profiles,
                            base::OnceCallback<void(base::ListValue)> done);
class AuxAccountFunction : public AuxFunction {
 protected:
  ~AuxAccountFunction() override = default;
  ResponseAction RunAux() override;

 private:
  void DidReadProfiles(base::ListValue profiles);
  void DidSign(std::optional<std::string> signature);
  void DidVerifyDaemonProof(std::optional<bool> verified);
  void ObserveInstallationSignature();
  void InstallationSignatureDeadline();
  void DidObserveInstallationSignature(aux::peer::NativeDaemonSignatureReply reply);
  bool signing_response_sent_ = false;
  std::string signing_challenge_;
  base::TimeTicks signing_deadline_;
};
#define AUX_ACCOUNT_FUNCTION(Class, Method, Histogram) \
  class Class final : public AuxAccountFunction {      \
   public:                                             \
    DECLARE_EXTENSION_FUNCTION(Method, Histogram)      \
   protected:                                          \
    ~Class() override = default;                       \
  };
AUX_ACCOUNT_FUNCTION(AuxAccountGetProfileContextFunction,
                     "auxAccount.getProfileContext",
                     AUXACCOUNT_GETPROFILECONTEXT)
AUX_ACCOUNT_FUNCTION(AuxAccountGetProfilesFunction,
                     "auxAccount.getProfiles",
                     AUXACCOUNT_GETPROFILES)
AUX_ACCOUNT_FUNCTION(AuxAccountOpenProfileRouteFunction,
                     "auxAccount.openProfileRoute",
                     AUXACCOUNT_OPENPROFILEROUTE)
AUX_ACCOUNT_FUNCTION(AuxAccountSignDaemonAuthChallengeFunction,
                     "auxAccount.signDaemonAuthChallenge",
                     AUXACCOUNT_SIGNDAEMONAUTHCHALLENGE)
AUX_ACCOUNT_FUNCTION(AuxAccountVerifyDaemonProofFunction,
                     "auxAccount.verifyDaemonProof",
                     AUXACCOUNT_VERIFYDAEMONPROOF)
#undef AUX_ACCOUNT_FUNCTION
}  // namespace extensions
#endif
