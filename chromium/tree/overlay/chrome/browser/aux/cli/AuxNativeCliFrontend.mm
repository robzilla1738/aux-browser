// Proposed native terminal frontend. This does not admit the existing SEA.
#include "AuxCliIngress.h"
#include "AuxCliMcpServer.h"
#include "AuxCliOpenArguments.h"
#include "AuxCliWire.h"
#import <Foundation/Foundation.h>
#include <vector>
#if defined(AUX_BROWSER_ONLY_NATIVE_STARTUP)
#import <AppKit/AppKit.h>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <memory>
#include <mutex>
#include <thread>
#endif
#include "AuxNativeEndpointDelivery.h"
#include "packaged-identity-admission.h"
#include <crt_externs.h>
#include <mach-o/dyld.h>
#include <mach/mach.h>
#include <signal.h>
#include <spawn.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>
#include <cerrno>
#include <climits>
#include <cstdio>
#include <iostream>
#include <string_view>
#include <cstring>
#include <cstdlib>
#include <string>
#if defined(AUX_BROWSER_ONLY_NATIVE_STARTUP)
namespace {
aux::cli::OpenOutcome DispatchOrdinaryOpen(const std::string& root, const aux::cli::OpenArguments& parsed) {
  const auto envelope = aux::cli::EncodeNativeOpenEnvelope(parsed);
  constexpr std::string_view suffix = "/Contents/Resources/aux";
  if (!envelope || !root.ends_with(suffix) || root.size() <= suffix.size()) {
    return {64, "Aux open needs one http(s) URL."};
  }
  const std::string app = root.substr(0, root.size() - suffix.size());
  NSString* app_path = [[NSString alloc] initWithBytes:app.data() length:app.size()
                                           encoding:NSUTF8StringEncoding];
  NSString* request = [[NSString alloc] initWithBytes:envelope->data() length:envelope->size()
                                           encoding:NSUTF8StringEncoding];
  NSURL* app_url = app_path ? [NSURL fileURLWithPath:app_path isDirectory:YES] : nil;
  NSURL* url = request ? [NSURL URLWithString:request] : nil;
  if (!app_url || !url) return {64, "Aux open needs one http(s) URL."};
  auto status = std::make_shared<std::atomic_int>(-1);
  NSWorkspaceOpenConfiguration* config = [NSWorkspaceOpenConfiguration configuration];
  config.activates = YES;
  config.createsNewApplicationInstance = NO;
  [[NSWorkspace sharedWorkspace] openURLs:@[url] withApplicationAtURL:app_url
      configuration:config completionHandler:^(NSRunningApplication* application, NSError* error) {
        status->store(application && !error ? 0 : 69);
      }];
  NSDate* deadline = [NSDate dateWithTimeIntervalSinceNow:10];
  while (status->load() < 0 && deadline.timeIntervalSinceNow > 0) {
    [[NSRunLoop currentRunLoop] runMode:NSDefaultRunLoopMode
                           beforeDate:[NSDate dateWithTimeIntervalSinceNow:0.05]];
  }
  const int code = status->load();
  if (code == 0) return {0, "Sent to Aux."};
  if (code < 0) return {75, "Aux didn't confirm in time; the link may still open."};
  return {code, "Couldn't reach Aux."};
}
}  // namespace
#endif
namespace {
using aux::cli::Delivery;
using aux::cli::Forwarded;
// Aux's answer as a JSON object, or nil when it is text (aux ask) or not an object.
NSDictionary* AnswerFields(const std::string& reply){
 NSData* bytes=[NSData dataWithBytes:reply.data() length:reply.size()];
 id answer=[NSJSONSerialization JSONObjectWithData:bytes options:0 error:nil];
 return [answer isKindOfClass:NSDictionary.class]?answer:nil;
}
NSString* TextField(NSDictionary* fields,NSString* key){
 id value=fields[key];
 return [value isKindOfClass:NSString.class]&&[value length]?value:nil;
}
// The usage line of a command; --help adds what each option does.
std::string Usage(const std::string& command){
 if(command=="extensions"||command=="extension")
  return "Usage: aux extensions install [--unpacked] <folder|store-id|store-url> [--profile <ID or unique name>]\n";
 if(command=="open")return "Usage: aux open <https://URL> [--space <Space ID or unique name>] [--profile <native profile ID or unique name>] [--client <name>]\n";
 if(command=="mcp")return "Usage: aux mcp [--client <name>]   Serve browser and Project task tools on stdin and stdout.\n"
                          "       aux mcp list [--profile <ID or unique name>]\n";
 if(command=="resolve")return "Usage: aux resolve <https://URL> [--profile <ID or unique name> [--space <ID or unique name>]]\n";
 if(command=="status")return "Usage: aux status\n";
 if(command=="chats")return "Usage: aux chats [--profile <ID or unique name>] [--limit <1-200>] [--offset <rows>]\n";
 if(command=="repl")return "Usage: aux repl [--profile <ID or unique name>]\n";
 if(command=="code"||command==".")return "Usage: aux code [<folder>] [\"<prompt>\"] [-m <provider/model>] [--here] [--plain] [--json] [--profile <ID or unique name>]\n"
                                          "       aux . [\"<prompt>\"] [...the same options]\n";
 if(command=="continue")return "Usage: aux continue [<tool>] [<session ID or words from its title>] [--folder <dir>] [--pick] [--copy] [--here] [--plain] [--json]\n"
                               "                    [--release <pid>] [--profile <ID or unique name>]\n";
 if(command=="sessions")return "Usage: aux sessions [<tool>] [--folder <dir> | --all] [--query <words>] [--limit <n>] [--cursor <next>] [--profile <ID or unique name>]\n";
 if(command=="ask"||command=="exec"||command=="eval")
  return "Usage: aux "+command+" [--profile <ID or unique name>] [--client <name>]"+(command=="exec"?" [--allow <name>]... [-m|--model <provider/model>]":"")+
         (command=="eval"?" [--] <JavaScript>\n":" [--] <prompt>\n");
 return "Usage: aux "+command+" [--profile <ID or unique name>]\n";
}
// A refused invocation: what was wrong with it, then how the command is used. Aux isn't asked.
int Invalid(const std::string& command,const std::string& problem){
 std::cerr<<"aux "<<command<<": "<<(problem.empty()?std::string("invalid arguments"):problem)<<".\n"<<Usage(command)
          <<"Run aux "<<command<<" --help for more.\n";
 return 64;
}
// Prints Aux's answer, then, when the command failed, says why on stderr: the
// reason Aux gave when it answered, otherwise why no answer came. Only a CLI
// that found no running Aux says to open it.
int Report(const std::string& command,const Forwarded& result){
 if(result.delivery!=Delivery::answered){
  if(const auto text=aux::cli::Explain(result.delivery);!text.empty())std::cerr<<"aux "<<command<<": "<<text<<'\n';
  return result.code;
 }
 if(!result.reply.empty()){
  bool written=true;
  for(const char byte:result.reply)written=written&&fputc(byte,stdout)!=EOF;
  if(!written||fputc('\n',stdout)==EOF||fflush(stdout)!=0){
   std::cerr<<"aux "<<command<<": couldn't write Aux's answer to standard output.\n";
   return 74;
  }
 }
 if(!result.code)return 0;
 NSDictionary* fields=AnswerFields(result.reply);
 NSString* error=TextField(fields,@"error");
 if(!error){
  std::cerr<<"aux "<<command<<" failed (exit "<<result.code<<")"<<(result.reply.empty()?".\n":"; Aux's answer above says why.\n");
  return result.code;
 }
 std::cerr<<"aux "<<command<<" failed: "<<error.UTF8String;
 for(NSString* key in @[@"reason",@"detail",@"cleanupError"])if(NSString* more=TextField(fields,key))std::cerr<<"; "<<more.UTF8String;
 std::cerr<<" (exit "<<result.code<<").\n";
 if(result.code==64)std::cerr<<Usage(command)<<"Run aux "<<command<<" --help for more.\n";
 return result.code;
}
// The authenticated argv channel carries no working directory. Resolve only
// local sources here, before handing the browser an unambiguous command.
int InstallExtension(const std::vector<std::string>& arguments) {
  const auto& command = arguments.front();
  if ((arguments.back() == "--help" || arguments.back() == "-h") &&
      (arguments.size() == 2 || (arguments.size() == 3 && arguments[1] == "install"))) {
    std::cout << Usage(command)
              << "Use a folder containing manifest.json for a local extension. Unpacked extensions use Developer mode.\n"
                 "Use --unpacked to treat an ID-shaped folder name as a local path.\n"
                 "For a store extension, use its ID or HTTPS Chrome Web Store detail URL and review permissions in Aux.\n"
                 "Run aux list to find the data group for --profile.\n";
    return 0;
  }
  std::string problem;
  auto install = aux::cli::ParseExtensionInstall(arguments, &problem);
  if (!install) return Invalid(command, problem);

  std::vector<std::string> request{"aux", "extensions", "install"};
  if (!install->profile.empty()) request.push_back("--profile=" + install->profile);
  if (install->unpacked) {
    char folder[PATH_MAX];
    struct stat info;
    if (!realpath(install->source.c_str(), folder) || stat(folder, &info) != 0) {
      const std::string reason = std::strerror(errno);
      return Invalid(command, "cannot access extension folder \"" + install->source +
                              "\": " + reason + ". Check the path or use a Chrome Web Store ID or detail URL");
    }
    if (!S_ISDIR(info.st_mode))
      return Invalid(command, "give the extension folder containing manifest.json, not a file");
    install->source = folder;
    request.push_back("--unpacked");
  }
  request.push_back("--");
  request.push_back(std::move(install->source));
  std::vector<char*> argv;
  for (auto& item : request) argv.push_back(item.data());
  return Report(command, aux::cli::ForwardTerminalReadOnlyQuery(
      static_cast<int>(argv.size()), argv.data()));
}
// A loop over aux ask: each line is one turn on the home thread.
// A query carries one reply, so ask a second one whether this turn is at a card.
class ApprovalNotice {
 public:
  ApprovalNotice():poll_([this]{Run();}){}
  ~ApprovalNotice(){
   {std::lock_guard<std::mutex> lock(mutex_);done_=true;}
   cancelled_.store(true);wake_.notify_one();poll_.join();
  }
 private:
  void Run(){
   std::unique_lock<std::mutex> lock(mutex_);
   while(!wake_.wait_for(lock,std::chrono::seconds(2),[this]{return done_;})){
    lock.unlock();
    @autoreleasepool {
     const auto status=aux::cli::QueryBrowser({"status"},cancelled_);
     NSDictionary* agent=status.delivery==Delivery::answered&&!status.code?AnswerFields(status.reply)[@"agent"]:nil;
     if(!told_&&[agent isKindOfClass:NSDictionary.class]&&[agent[@"cliTurnAwaitingApproval"] isEqual:@YES]){
      told_=true;
      std::cerr<<"Waiting for your approval in Aux: use the Ask Aux button at the bottom of the sidebar.\n";
     }
    }
    lock.lock();
   }
  }
  std::mutex mutex_;
  std::condition_variable wake_;
  bool done_=false,told_=false;
  std::atomic_bool cancelled_{false};
  std::thread poll_;
};
Forwarded Turn(int argc,char* argv[]){
 ApprovalNotice notice;
 return aux::cli::ForwardTerminalReadOnlyQuery(argc,argv);
}
int Repl(const std::vector<std::string>& arguments){
 std::vector<std::string> ask{"aux","ask"};
 if(arguments.size()==3&&arguments[1]=="--profile"){ask.push_back(arguments[1]);ask.push_back(arguments[2]);}
 else if(arguments.size()!=1)return Invalid("repl",arguments[1]=="--profile"?"--profile needs one value":"repl takes only --profile <ID or unique name>");
 ask.push_back("--");
 std::string line;
 for(;;){
  std::cout<<"> "<<std::flush;
  if(!std::getline(std::cin,line)||line=="exit"||line=="quit")return 0;
  if(line.empty())continue;
  auto turn=ask;
  turn.push_back(line);
  std::vector<char*> turn_argv;
  for(auto& argument:turn)turn_argv.push_back(argument.data());
  Report("ask",Turn(static_cast<int>(turn.size()),turn_argv.data()));
 }
}
// aux code, aux ., aux continue and aux sessions run in the terminal client this
// bundle ships (Contents/Resources/terminal/aux-terminal.mjs) with Aux's own Node.
// The client holds no key. This process asks Aux for a terminal session over the
// authenticated CLI port and hands it over on descriptor 3, a socket on which the
// client asks again, one JSON line at a time: {"renew":true} for a fresh session
// before one ends or after the daemon restarts, and, in a terminal Aux started
// (which Aux gives no session), {"call":...} for Aux to run one of its calls.
// Every answer is Aux's own JSON line, or why none came.
class TerminalClient {
 public:
  TerminalClient(std::string root,std::string profile):root_(std::move(root)),profile_(std::move(profile)){}
  int Run(const std::vector<std::string>& words){
   const auto first=Ask({"terminal-session"});
   NSDictionary* fields=AnswerFields(first);
   if(![fields[@"ok"] isEqual:@YES]){
    NSString* error=TextField(fields,@"error");
    std::cerr<<"aux "<<words.front()<<": "<<(error?error.UTF8String:"Aux didn't answer");
    for(NSString* key in @[@"reason",@"detail"])if(NSString* more=TextField(fields,key))std::cerr<<"; "<<more.UTF8String;
    std::cerr<<".\n";
    return code_?code_:69;
   }
   int pair[2];
   if(socketpair(AF_UNIX,SOCK_STREAM,0,pair)){std::cerr<<"aux: couldn't open a channel to the terminal client.\n";return 71;}
   // Ctrl-C belongs to the client (it stops a turn, and a second leaves), as
   // with a shell running a command: this process waits it out.
   struct sigaction ignore{},interrupt{},quit{};
   ignore.sa_handler=SIG_IGN;
   sigaction(SIGINT,&ignore,&interrupt);sigaction(SIGQUIT,&ignore,&quit);
   const pid_t child=Spawn(pair[1],words);
   close(pair[1]);
   int code=71;
   if(child>0){
    channel_=pair[0];
    Serve(first);
    code=Wait(child);
   }else std::cerr<<"aux: couldn't start the terminal client: "<<strerror(-child)<<".\n";
   close(pair[0]);
   sigaction(SIGINT,&interrupt,nullptr);sigaction(SIGQUIT,&quit,nullptr);
   return code;
  }
 private:
  // Aux's answer to one query, or why none came, as one JSON line.
  std::string Ask(std::vector<std::string> query){
   if(!profile_.empty())query.insert(query.begin()+1,{"--profile",profile_});
   static const std::atomic_bool never{false};
   const auto result=aux::cli::QueryBrowser(query,never);
   code_=result.code;
   if(result.delivery==Delivery::answered&&!result.reply.empty())return result.reply;
   NSDictionary* failure=@{@"ok":@NO,@"error":@"aux-unavailable",
                           @"detail":@(std::string(aux::cli::Explain(result.delivery)).c_str())};
   NSData* bytes=[NSJSONSerialization dataWithJSONObject:failure options:0 error:nil];
   return std::string(static_cast<const char*>(bytes.bytes),bytes.length);
  }
  pid_t Spawn(int channel,const std::vector<std::string>& words){
   const std::string node=root_+"/agent-runtime/node/bin/node";
   const std::string client=root_+"/apps/cli/Aux CLI.app/Contents/Resources/terminal/aux-terminal.mjs";
   std::vector<std::string> command{node,client};
   command.insert(command.end(),words.begin(),words.end());
   std::vector<char*> child_argv;
   for(auto& word:command)child_argv.push_back(word.data());
   child_argv.push_back(nullptr);
   posix_spawn_file_actions_t actions;posix_spawnattr_t attributes;
   posix_spawn_file_actions_init(&actions);posix_spawnattr_init(&attributes);
   posix_spawn_file_actions_adddup2(&actions,channel,3);
   // The client's Ctrl-C and Ctrl-\ are its own again.
   sigset_t defaults;sigemptyset(&defaults);sigaddset(&defaults,SIGINT);sigaddset(&defaults,SIGQUIT);
   posix_spawnattr_setsigdefault(&attributes,&defaults);
   posix_spawnattr_setflags(&attributes,POSIX_SPAWN_SETSIGDEF|POSIX_SPAWN_CLOEXEC_DEFAULT);
   // POSIX_SPAWN_CLOEXEC_DEFAULT closes all but these: the terminal's three and the channel.
   for(int fd=0;fd<3;++fd)posix_spawn_file_actions_addinherit_np(&actions,fd);
   pid_t pid=0;
   // The client sees this terminal's environment (TERM, COLORFGBG, NO_COLOR, ...), as any command does.
   const int error=posix_spawn(&pid,node.c_str(),&actions,&attributes,child_argv.data(),*_NSGetEnviron());
   posix_spawn_file_actions_destroy(&actions);posix_spawnattr_destroy(&attributes);
   return error?-error:pid;
  }
  // Sends the first session, then answers each request until the client ends.
  void Serve(const std::string& first){
   if(!Send(first))return;
   std::string buffer;char chunk[4096];
   // A request travels as one argument, within the CLI port's 8 KB: a longer
   // line is answered once, as too large, and read past to its end.
   bool oversized=false;
   for(;;){
    const ssize_t got=read(channel_,chunk,sizeof(chunk));
    if(got<0&&errno==EINTR)continue;
    if(got<=0)return;
    buffer.append(chunk,static_cast<size_t>(got));
    for(size_t end;(end=buffer.find('\n'))!=std::string::npos;){
     const std::string line=buffer.substr(0,end);
     buffer.erase(0,end+1);
     if(!Send(oversized?std::string(kTooLarge):Answer(line)))return;
     oversized=false;
    }
    if(buffer.size()>aux::cli::kArgumentBytes){oversized=true;buffer.clear();}
   }
  }
  std::string Answer(const std::string& line){
   NSDictionary* request=AnswerFields(line);
   if([request[@"renew"] isEqual:@YES])return Ask({"terminal-session"});
   if(TextField(request,@"call"))return Ask({"terminal-call",line});
   return R"({"ok":false,"error":"invalid-terminal-request"})";
  }
  bool Send(std::string line){
   line.push_back('\n');
   for(std::string_view rest(line);!rest.empty();){
    const ssize_t wrote=write(channel_,rest.data(),rest.size());
    if(wrote<0&&errno==EINTR)continue;
    if(wrote<=0)return false;
    rest.remove_prefix(static_cast<size_t>(wrote));
   }
   return true;
  }
  static int Wait(pid_t child){
   int status=0;
   while(waitpid(child,&status,0)<0)if(errno!=EINTR)return 71;
   return WIFEXITED(status)?WEXITSTATUS(status):128+WTERMSIG(status);
  }
  static constexpr std::string_view kTooLarge=R"({"ok":false,"error":"terminal-request-too-large"})";
  const std::string root_,profile_;
  int channel_=-1,code_=0;
};
int Terminal(const std::string& root,const std::vector<std::string>& arguments){
 const auto& command=arguments.front();
 if(arguments.size()==2&&(arguments[1]=="--help"||arguments[1]=="-h")){
  std::cout<<Usage(command);
  if(command=="continue")std::cout<<"Makes the newest session the tool left in this folder (or the one named) an Aux chat and opens it.\n"
                                     "Tools: claude, codex, opencode, grok, cursor, droid, muse, pi, t3, gemini, copilot, kiro, antigravity.\n";
  if(command=="sessions")std::cout<<"Those sessions, newest first, as JSON.\n";
  std::cout<<"--here shows the chat in this terminal instead of the Aux window; it stays in Aux when you leave.\n";
  return 0;
 }
 // --profile is this process's (it picks the data group whose account answers); the rest is the client's.
 std::string profile;
 std::vector<std::string> words{command};
 for(size_t next=1;next<arguments.size();++next){
  const auto& item=arguments[next];
  if(item=="--profile"||item.starts_with("--profile=")){
   if(!profile.empty())return Invalid(command,"--profile is given twice");
   if(item=="--profile"){if(++next==arguments.size())return Invalid(command,"--profile needs a value");profile=arguments[next];}
   else profile=item.substr(10);
   if(profile.empty())return Invalid(command,"--profile needs a value");
   continue;
  }
  words.push_back(item);
 }
 return TerminalClient(root,profile).Run(words);
}
}  // namespace
int main(int argc,char* argv[]){
 @autoreleasepool {
 char executable[PATH_MAX];uint32_t length=sizeof(executable);if(_NSGetExecutablePath(executable,&length))return 78;
 char resolved[PATH_MAX];if(!realpath(executable,resolved))return 78;
 const std::string self(resolved),suffix="/apps/cli/Aux CLI.app/Contents/MacOS/aux-cli";
 if(!self.ends_with(suffix)||self.size()<=suffix.size())return 78;
 const auto root=self.substr(0,self.size()-suffix.size());
 const auto endpoint=AuxTakeNativeParentEndpointForBootstrap();
 if(endpoint!=MACH_PORT_NULL){
  mach_port_deallocate(mach_task_self(),endpoint);
  // A browser-owned Node/installation role remains unsupported regardless of
  // immutable marker contents. No marker creates an installation owner.
  if(!aux::packaged_identity::MarkerAllowedAt(root+"/bundle.json")){
   std::cerr << std::string_view("Aux packaged state identity is unsupported or unaccepted\n");return 78;
  }
  // Explicit until the real typed proxy owner, role image graph and sealed
  // Node entry are joined. Never recursively forward a browser-owned child.
  std::cerr << std::string_view("Aux CLI retained runtime join is not paired\n");return 78;
 }
 std::vector<std::string> arguments;
 if(!aux::cli::CopyNativeMainArguments(argc,argv,&arguments)){
  std::cerr<<"aux: "<<aux::cli::Explain(Delivery::bad_arguments)<<'\n';return 64;
 }
#if defined(AUX_BROWSER_ONLY_NATIVE_STARTUP)
 if (arguments.size() == 1 &&
     (arguments.front() == "--version" || arguments.front() == "-v")) {
   // The command installed on PATH is a symlink to this signed executable.
   // Resolve the bundle from that same executable path, not from argv[0].
   NSURL* executableURL =
       [NSURL fileURLWithFileSystemRepresentation:resolved
                                      isDirectory:NO
                                    relativeToURL:nil];
   NSURL* bundleURL = executableURL.URLByDeletingLastPathComponent
                          .URLByDeletingLastPathComponent
                          .URLByDeletingLastPathComponent;
   NSDictionary* info = [NSBundle bundleWithURL:bundleURL].infoDictionary;
   NSString* version = info[@"CFBundleShortVersionString"];
   NSString* build = info[@"CFBundleVersion"];
   if (![version isKindOfClass:NSString.class] || version.length == 0 ||
       ![build isKindOfClass:NSString.class] || build.length == 0) {
     std::cerr << "Aux CLI version metadata is missing.\n";
     return 78;
   }
   std::cout << version.UTF8String << '-' << build.UTF8String << '\n';
   return 0;
 }
#endif
 if(arguments.empty()||arguments.front()=="--help"||arguments.front()=="-h"||arguments.front()=="help"){
  std::cout << "Usage: aux <command> [options]\n\n"
               "  --version                          Aux CLI version and build.\n"
               "  open <https://URL> [--space <ID or name>] [--profile <ID or name>]\n"
               "                       Open a link in Aux.\n"
               "  extensions install [--unpacked] <folder|store-id|store-url> [--profile <ID or name>]\n"
               "                       Add a local extension or one from the Chrome Web Store.\n"
               "  list [--profile <ID or name>]      Data groups and their Spaces.\n"
               "  spaces [--profile <ID or name>]    Spaces, one row each.\n"
               "  tabs [--profile <ID or name>]      Open tabs.\n"
               "  chats [--profile <ID or name>] [--limit <1-200>] [--offset <rows>]\n"
               "                                     Agent chats as the Library lists them, 50 unless --limit says.\n"
               "  status                             Aux, daemon and agent state.\n"
               "  mcp                                MCP server on stdin and stdout, for agents.\n"
               "  mcp list [--profile <ID or name>]  Configured MCP servers.\n"
               "  resolve <https://URL> [--profile <ID or name> [--space <ID or name>]]\n"
               "                       Where Aux would open a link, without opening it.\n\n"
               "  ask [--profile <ID or name>] <prompt>\n"
               "                       One prompt to the agent's ongoing chat; prints the reply.\n"
               "  exec [--profile <ID or name>] [--allow <name>]... <prompt>\n"
               "                       One prompt in a chat of its own. Anything that needs\n"
               "                       approval is refused unless --allow names it.\n"
               "  repl [--profile <ID or name>]      ask, one line at a time.\n"
               "  eval [--profile <ID or name>] <JavaScript>\n"
               "                       One browser sandbox step, without a model call.\n\n"
               "  code [<folder>] [\"<prompt>\"] [-m <provider/model>] [--here]\n"
               "                       A coding chat in the folder (this one unless named), in its Project.\n"
               "  . [\"<prompt>\"]        The same, in this folder.\n"
               "  continue [<tool>] [<ID or words>] [--pick] [--here]\n"
               "                       Continue another tool's session (Claude Code, Codex, OpenCode, ...) in Aux.\n"
               "  sessions [<tool>] [--all]          Sessions Aux can continue, as JSON.\n"
               "                       --here shows the chat in this terminal; it stays in Aux when you leave.\n\n"
               "--profile names a data group: Spaces that share cookies, from aux list.\n"
               "open, ask, repl, code and continue print text; the rest print JSON. Aux must be running.\n";
  return 0;
 }
 // Read-only queries go to the running browser over the authenticated native
 // channel. They carry argv only: no environment, stdio or directory.
 const auto& command=arguments.front();
#if defined(AUX_BROWSER_ONLY_NATIVE_STARTUP)
 if(command=="mcp"&&(arguments.size()==1||
     (arguments.size()==2&&arguments[1].starts_with("--client="))||
     (arguments.size()==3&&arguments[1]=="--client"))){
  std::string client;
  if(arguments.size()>1){
   const std::string_view raw=arguments.size()==2?std::string_view(arguments[1]).substr(9):std::string_view(arguments[2]);
   std::string problem;
   auto valid=aux::cli::ParseCliClientName(raw,&problem);
   if(!valid)return Invalid("mcp",problem);
   client=std::move(*valid);
  }
  return aux::cli::RunMcpServer([&root](const aux::cli::OpenArguments& parsed){return DispatchOrdinaryOpen(root,parsed);},std::move(client));
 }
#endif
 if(command=="extensions"||command=="extension")return InstallExtension(arguments);
 if(command=="list"||command=="resolve"||command=="spaces"||command=="tabs"||command=="chats"||command=="status"||command=="mcp"){
  const bool help=arguments.back()=="--help"||arguments.back()=="-h";
  if(help&&(arguments.size()==2||(arguments.size()==3&&command=="mcp"&&arguments[1]=="list"))){
   std::cout<<Usage(command);
   if(command=="chats")std::cout << "Lists agent chats as the Library does: pinned first, then newest. 50 rows unless --limit says;\n"
                                    "when hasMore is true, run again with --offset set to nextOffset.\n";
   return 0;
  }
  std::string problem;
  if(!aux::cli::ParseNativeReadOnlyQuery(arguments,&problem))return Invalid(command,problem);
  return Report(command,aux::cli::ForwardTerminalReadOnlyQuery(argc,argv));
 }
 if(command=="ask"||command=="exec"||command=="eval"){
  if(arguments.size()==2&&(arguments[1]=="--help"||arguments[1]=="-h")){
   std::cout<<Usage(command);
   if(command=="eval")std::cout <<
       "Runs one JavaScript step in a fresh browser sandbox bound to the profile, then closes it.\n"
       "The step's last expression, or what it returns, is its value. Prints one JSON object:\n"
       "  ok              false when the step threw.\n"
       "  value           The value: as JSON where JSON holds it exactly, otherwise an object tagged \"$aux\":\n"
       "                  {\"$aux\":\"undefined\"}, {\"$aux\":\"number\",\"value\":\"NaN\"} (also \"Infinity\", \"-Infinity\",\n"
       "                  \"-0\"), {\"$aux\":\"bigint\",\"value\":\"12\"}, and date, regexp, map, set, bytes (base64), error,\n"
       "                  function, symbol, circular, unencodable; an object of a class, or with its own \"$aux\"\n"
       "                  key, is {\"$aux\":\"object\",\"class\":...,\"value\":{...}}. Absent when the step threw.\n"
       "  console         What console.log and the like wrote, apart from the value.\n"
       "  error           What the step threw, when ok is false.\n"
       "  notes           What Aux adds, such as a page that moved.\n"
       "  imagesOmitted   Images the step returned, counted and left out.\n"
       "  elapsedMs       How long the step ran.\n"
       "  truncated       true when the answer is over 40 KB. Then fullResultPath is the file holding the whole\n"
       "                  answer, fullBytes its size, and cut the parts left out (value, kept whole or not at all)\n"
       "                  or cut to their start (error, console, notes).\n"
       "Exit 0 when the step ran, 1 when it threw.\n";
   if(command=="exec")std::cout << "--allow approves ahead of time only what cannot change anything: file:read, or a tool Aux marks read-only, by its own name.\n"
                                   "Anything else that asks (file:write, browser:<action>, network, a tool that can act) is refused, named or not.\n"
                                   "-m takes provider/model, such as grok-cli/grok-4.7-build-fast. There is no -p.\n"
                                   "Prints JSON with the reply and what was approved or refused; exit 77 if anything was refused.\n";
   return 0;
  }
  std::string problem;
  if(!aux::cli::ParseNativeAgentCommand(arguments,&problem))return Invalid(command,problem);
  return Report(command,command=="eval"?aux::cli::ForwardTerminalReadOnlyQuery(argc,argv):Turn(argc,argv));
 }
 if(command=="repl")return Repl(arguments);
 if(command=="code"||command=="."||command=="continue"||command=="sessions")return Terminal(root,arguments);
 std::string problem;
 const auto parsed=aux::cli::ParseNativeOpenArguments(arguments,&problem);
 if(parsed.status==aux::cli::OpenParseStatus::help){std::cout<<Usage("open");return 0;}
 // Nothing else reads a home or starts Node.
 if(parsed.status==aux::cli::OpenParseStatus::unsupported){
  std::cerr<<"aux: unknown command \""<<command<<"\". Run aux --help.\n";return 64;
 }
 if(parsed.status!=aux::cli::OpenParseStatus::accepted)return Invalid("open",problem);
 // Native open is admitted only by the exact browser peer, its genuine native
 // startup/Profile binding and actual one-shot OS approval. Markers grant none.
#if defined(AUX_BROWSER_ONLY_NATIVE_STARTUP)
 // Local AI tools opening links without an explicit --space route through the
 // running browser -> daemon cli.browserRoute so their tabs land in "<Tool> tabs".
 if(parsed.space.empty()&&!aux::cli::DetectCurrentProcessToolController(parsed.client).empty()){
  const auto routed=aux::cli::ForwardTerminalReadOnlyQuery(argc,argv);
  NSString* error=routed.delivery==Delivery::answered&&routed.code!=0?TextField(AnswerFields(routed.reply),@"error"):nil;
  const bool fallback=error&&aux::cli::ShouldFallbackToolOpenError(error.UTF8String);
  if(routed.delivery!=Delivery::not_running&&!fallback)return Report("open",routed);
 }
 // An OS URL receipt is ordinary external navigation only. It does not grant
 // task execution, installation ownership or privileged CLI peer admission.
 const auto outcome=DispatchOrdinaryOpen(root,parsed);
 (outcome.code?std::cerr:std::cout) << outcome.message << '\n';
 return outcome.code;
#else
 return Report("open",aux::cli::ForwardTerminalInvocation(argc,argv));
#endif
 }
}
