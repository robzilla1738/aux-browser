// Prints what AuxStateHome.h decides, as JSON, for the build it is compiled as.
#include "AuxStateHome.h"

#include <stdio.h>
#include <stdlib.h>
#include <sys/stat.h>
#include <unistd.h>

#include <string>

namespace {
const char* Bool(bool value) { return value ? "true" : "false"; }
// `text` as a JSON string body.
std::string Json(const std::string& text) {
  std::string out;
  for (const char c : text) out += c == '"' ? std::string("\\\"") : std::string(1, c);
  return out;
}
// Whether StateHome() accepts `named` as the development home.
bool Accepts(const std::string& named) {
  setenv("AUX_DEVELOPMENT_HOME", named.c_str(), 1);
  const auto home = aux::native::StateHome();
  unsetenv("AUX_DEVELOPMENT_HOME");
  return home == named;
}
}  // namespace

int main(int, char** argv) {
  using namespace aux::native;
  const std::string home = argv[1];  // A canonical folder made for the test.
  const auto account = AccountHome();
  unsetenv("AUX_DEVELOPMENT_HOME");
  const bool unnamed_is_account = StateHome() == account;
  chmod(home.c_str(), 0700);
  const bool private_home = Accepts(home);
  chmod(home.c_str(), 0750);
  const bool shared_home = Accepts(home);
  chmod(home.c_str(), 0700);
  printf("{\"unnamedIsAccount\":%s,\"privateHome\":%s,\"sharedHome\":%s,\"trailingSlash\":%s,"
         "\"accountHome\":%s,\"teamSigned\":%s,\"requirement\":\"%s\"}\n",
         Bool(unnamed_is_account), Bool(private_home), Bool(shared_home), Bool(Accepts(home + "/")),
         Bool(account && Accepts(*account)), Bool(kTeamSigned),
         Json(AUX_CODE_REQUIREMENT("dev.aux.browser.memory", "ABCDE12345")).c_str());
}
