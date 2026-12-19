// Validate stdin for the actuation role with exact key sets, typed and
// bounded fields, fixed actions. AuxAccountComputerUseHelper.mm checks every line with it before the helper sees it, and
// test/computer-use-actuation.test.mjs runs it on its own. Header only, Objective-C++.
#pragma once
#import <Foundation/Foundation.h>
#include <cmath>
#include <stdexcept>

namespace aux_computer_use {
// The protocol this owner starts the helper with (AUX_ACTUATION_PROTOCOL).
constexpr const char kActuationProtocol[]="6";
// A JSON escape can use six bytes for one byte of a 4 MiB AX value, and a pointer path holds up to a million points.
constexpr size_t kActuationMessageLimit=64<<20;
// Bounds against a malformed line, not a cap on what a person can do: a picture's edge is what the display holds, a key
// list is as long as a script, a path as detailed as a pen.
constexpr NSUInteger kMaxValueBytes=4<<20,kMaxTextUnits=1'000'000,kMaxPoints=1'000'000,kMaxKeys=10'000,kMaxEdge=16384,kMaxMarks=10'000,
  kMaxMarkLabel=16,kMaxFindChars=4096,kMaxSteps=10'000,kMaxListItems=10'000;

inline bool PositiveInteger(id value,double maximum) {
  if(![value isKindOfClass:[NSNumber class]]||CFGetTypeID((__bridge CFTypeRef)value)==CFBooleanGetTypeID())return false;
  const double number=[value doubleValue];return std::isfinite(number)&&number>=1&&number<=maximum&&std::floor(number)==number;
}
inline bool BoundedNumber(id value,double minimum,double maximum) {
  if(![value isKindOfClass:[NSNumber class]]||CFGetTypeID((__bridge CFTypeRef)value)==CFBooleanGetTypeID())return false;
  const double number=[value doubleValue];return std::isfinite(number)&&number>=minimum&&number<=maximum;
}
inline bool WholeNumber(id value,double minimum,double maximum){return BoundedNumber(value,minimum,maximum)&&std::floor([value doubleValue])==[value doubleValue];}
inline bool BoundedString(id value,NSUInteger bytes,NSString* prefix=nil) {
  return [value isKindOfClass:[NSString class]]&&[value length]>0&&[value lengthOfBytesUsingEncoding:NSUTF8StringEncoding]<=bytes&&(!prefix||[value hasPrefix:prefix]);
}
inline bool IsBool(id value){return value&&CFGetTypeID((__bridge CFTypeRef)value)==CFBooleanGetTypeID();}
inline bool OneOf(id value,NSArray* allowed){return [value isKindOfClass:[NSString class]]&&[allowed containsObject:value];}
inline bool StringList(id value,NSUInteger items,NSUInteger bytes) {
  if(![value isKindOfClass:[NSArray class]]||[value count]<1||[value count]>items)return false;
  for(id item in (NSArray*)value)if(!BoundedString(item,bytes))return false;
  return true;
}
inline bool ValidSessionScope(id value) {
  if(!BoundedString(value,512))return false;
  id decoded=[NSJSONSerialization JSONObjectWithData:[value dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nullptr];
  if(![decoded isKindOfClass:[NSArray class]]||[decoded count]!=2)return false;
  NSArray* parts=decoded;id account=parts[0];
  return BoundedNumber(account,0,9007199254740991.0)&&std::floor([account doubleValue])==[account doubleValue]&&BoundedString(parts[1],256);
}
inline bool ValidCaptureId(id value) {
  return [value isKindOfClass:[NSString class]]&&[value length]==36&&[[NSUUID alloc] initWithUUIDString:value];
}
inline bool ValidRegion(id region) {
  return [region isKindOfClass:[NSArray class]]&&[region count]==4&&BoundedNumber(region[0],-100000,100000)&&BoundedNumber(region[1],-100000,100000)&&
    BoundedNumber(region[2],1,100000)&&BoundedNumber(region[3],1,100000);
}
inline NSArray* Actions() {
  return @[@"press",@"confirm",@"increment",@"decrement",@"showMenu",@"pick",@"cancel",@"setValue",@"replaceText",
    @"open",@"scrollToVisible",@"focus",@"select",@"expand",@"collapse",@"scrollUp",@"scrollDown",@"scrollLeft",@"scrollRight",
    // Protocol 6: a pointer click at the control's middle, and the window's own commands by name.
    @"click",@"doubleClick",@"rightClick",@"raise"];
}

// Every command and the fields it takes: required, then optional.
struct Shape {NSArray* required;NSArray* optional;};
inline bool ShapeOf(NSString* command,Shape* shape) {
  NSArray* scoped=@[@"sessionScope",@"showWorkingStatus"];
  auto set=[&](NSArray* required,NSArray* optional){*shape={required,optional};return true;};
  if([command isEqual:@"health"]||[command isEqual:@"shutdown"])return set(@[@"command"],@[]);
  if([command isEqual:@"act.windows"])return set(@[@"command",@"id"],@[@"bundleId",@"lookupApplication"]);
  if([command isEqual:@"act.release"])return set(@[@"command",@"id"],@[@"sessionScope"]);
  if([command isEqual:@"act.cancel"])return set(@[@"command",@"id",@"target"],@[]);
  // Whether macOS lets the helper work, and its own sheet for allowing it: no target, nothing acted on.
  if([command isEqual:@"act.permissions"])return set(@[@"command",@"id"],@[@"show",@"request"]);
  if([command isEqual:@"act.snapshot"])return set(@[@"command",@"id",@"windowId",@"pid",@"bundleId"],
    [@[@"scope",@"find",@"resumeSnapshot",@"since",@"fresh",@"values",@"valueInline",@"appleMenu"] arrayByAddingObjectsFromArray:scoped]);
  if([command isEqual:@"act.capture"])return set(@[@"command",@"id",@"windowId",@"pid",@"bundleId"],@[@"maxEdge",@"fresh",@"region",@"marks",@"knownFrame",@"grid",@"sessionScope"]);
  if([command isEqual:@"act.pointer"])return set(@[@"command",@"id",@"snapshot",@"bundleId",@"kind"],
    [@[@"points",@"dx",@"dy",@"cursor",@"frameId",@"modifiers",@"button",@"holdMs",@"phase",@"amount",@"direction",@"screen",@"target",@"ref",@"elementId",@"verdict"] arrayByAddingObjectsFromArray:scoped]);
  if([command isEqual:@"act.keys"])return set(@[@"command",@"id",@"snapshot",@"bundleId"],
    [@[@"text",@"keys",@"holdMs",@"credential",@"global",@"foreground",@"preserveFocus",@"ref",@"elementId",@"verdict"] arrayByAddingObjectsFromArray:scoped]);
  if([command isEqual:@"act.readText"])return set(@[@"command",@"id",@"snapshot",@"bundleId",@"offset",@"length",@"sessionScope"],@[@"ref",@"elementId"]);
  if([command isEqual:@"act.perform"])return set(@[@"command",@"id",@"snapshot",@"action",@"bundleId"],
    [@[@"ref",@"elementId",@"value",@"credential",@"cursor"] arrayByAddingObjectsFromArray:scoped]);
  // Protocol 6.
  if([command isEqual:@"act.do"])return set(@[@"command",@"id",@"bundleId",@"action"],
    [@[@"snapshot",@"windowId",@"pid",@"ref",@"elementId",@"name",@"role",@"nth",@"within",@"value",@"credential",@"cursor",@"fallback",@"readBack",@"afterDelta",@"since",@"values",@"valueInline"] arrayByAddingObjectsFromArray:scoped]);
  if([command isEqual:@"act.batch"])return set(@[@"command",@"id",@"bundleId",@"steps"],[@[@"stopOnError",@"afterDelta",@"since",@"values",@"valueInline"] arrayByAddingObjectsFromArray:scoped]);
  if([command isEqual:@"act.wait"])return set(@[@"command",@"id",@"bundleId",@"until"],
    [@[@"snapshot",@"windowId",@"pid",@"ref",@"elementId",@"name",@"role",@"within",@"value",@"title",@"timeoutMs",@"quietMs"] arrayByAddingObjectsFromArray:scoped]);
  if([command isEqual:@"act.text"])return set(@[@"command",@"id",@"snapshot",@"bundleId",@"op"],
    [@[@"ref",@"elementId",@"text",@"location",@"length",@"credential"] arrayByAddingObjectsFromArray:scoped]);
  if([command isEqual:@"act.window"])return set(@[@"command",@"id",@"windowId",@"pid",@"bundleId",@"op"],
    [@[@"x",@"y",@"width",@"height"] arrayByAddingObjectsFromArray:scoped]);
  if([command isEqual:@"act.table"])return set(@[@"command",@"id",@"snapshot",@"bundleId"],@[@"ref",@"elementId",@"offset",@"limit",@"columns",@"where",@"sessionScope"]);
  if([command isEqual:@"act.clipboard"])return set(@[@"command",@"id",@"op"],@[@"text",@"urls",@"files"]);
  if([command isEqual:@"act.open"])return set(@[@"command",@"id",@"op"],@[@"bundleId",@"pid",@"path",@"url",@"documents",@"arguments",@"activate",@"newInstance",@"applicationPath",@"verifyForeground"]);
  if([command isEqual:@"act.displays"])return set(@[@"command",@"id"],@[]);
  if([command isEqual:@"act.screen"])return set(@[@"command",@"id"],@[@"display",@"maxEdge",@"region",@"grid",@"marks",@"sessionScope"]);
  if([command isEqual:@"act.recognize"])return set(@[@"command",@"id",@"windowId",@"pid",@"bundleId"],@[@"region",@"find",@"level",@"sessionScope"]);
  if([command isEqual:@"act.system"])return set(@[@"command",@"id",@"target"],[@[@"find"] arrayByAddingObjectsFromArray:scoped]);
  return false;
}

inline void Check(bool valid,const char* what){if(!valid)throw std::runtime_error(what);}

inline void ValidateMarks(id marks) {
  Check([marks isKindOfClass:[NSArray class]]&&[marks count]>=1&&[marks count]<=kMaxMarks,"Computer Use capture marks are invalid");
  NSCharacterSet* other=[[NSCharacterSet characterSetWithCharactersInString:@"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"] invertedSet];
  for(id mark in (NSArray*)marks){
    Check([mark isKindOfClass:[NSArray class]]&&[mark count]==5,"Computer Use capture marks are invalid");
    id label=mark[0];
    Check([label isKindOfClass:[NSString class]]&&[label length]>=1&&[label length]<=kMaxMarkLabel&&[label rangeOfCharacterFromSet:other].location==NSNotFound&&
      BoundedNumber(mark[1],-100000,100000)&&BoundedNumber(mark[2],-100000,100000)&&BoundedNumber(mark[3],1,100000)&&BoundedNumber(mark[4],1,100000),"Computer Use capture marks are invalid");
  }
}

inline void ValidateActuation(NSDictionary* input,NSString* command,int depth=0);

// A batch's step is a command of its own without `id` (the batch's) and with the batch's app: checked as one. A step
// with no snapshot uses the newest one the batch has (the helper fills it in), so it is checked as if it named one.
inline void ValidateStep(id step,NSString* bundleId,int depth) {
  Check([step isKindOfClass:[NSDictionary class]],"Computer Use batch step is invalid");
  NSString* name=step[@"command"];
  Check(OneOf(name,@[@"act.do",@"act.perform",@"act.pointer",@"act.keys",@"act.wait",@"act.text",@"act.window",@"act.capture",@"act.recognize"]),"Computer Use batch step is not batchable");
  Check(!step[@"id"]&&!step[@"sessionScope"],"Computer Use batch step names its own id or scope");
  NSMutableDictionary* whole=[step mutableCopy];whole[@"id"]=@"act-step";if(!whole[@"bundleId"])whole[@"bundleId"]=bundleId;
  Shape shape{};
  if(!whole[@"snapshot"]&&ShapeOf(name,&shape)&&[shape.required containsObject:@"snapshot"])whole[@"snapshot"]=@"s0";
  ValidateActuation(whole,name,depth+1);
}

inline void ValidateActuation(NSDictionary* input,NSString* command,int depth) {
  Shape shape{};
  Check(ShapeOf(command,&shape),"Computer Use operation is not in the fixed actuation protocol");
  NSSet* keys=[NSSet setWithArray:input.allKeys];
  Check([[NSSet setWithArray:shape.required] isSubsetOfSet:keys]&&[keys isSubsetOfSet:[NSSet setWithArray:[shape.required arrayByAddingObjectsFromArray:shape.optional]]],
    "Computer Use operation is not in the fixed actuation protocol");
  Check(!((input[@"id"]&&!BoundedString(input[@"id"],128,@"act-"))||(input[@"target"]&&![command isEqual:@"act.system"]&&![command isEqual:@"act.pointer"]&&!BoundedString(input[@"target"],128,@"act-"))||
    (input[@"windowId"]&&!PositiveInteger(input[@"windowId"],4294967295.0))||(input[@"pid"]&&!PositiveInteger(input[@"pid"],2147483647.0))||
    (input[@"bundleId"]&&!BoundedString(input[@"bundleId"],255))||(input[@"snapshot"]&&!BoundedString(input[@"snapshot"],64,@"s"))||(input[@"resumeSnapshot"]&&!BoundedString(input[@"resumeSnapshot"],64,@"s"))||
    (input[@"since"]&&!BoundedString(input[@"since"],64,@"s"))||
    (input[@"ref"]&&!(BoundedString(input[@"ref"],32,@"e")||BoundedString(input[@"ref"],32,@"m")||BoundedString(input[@"ref"],32,@"t")))||
    (input[@"elementId"]&&!BoundedString(input[@"elementId"],64,@"u"))||
    (input[@"action"]&&!OneOf(input[@"action"],Actions()))||
    (input[@"scope"]&&!OneOf(input[@"scope"],@[@"window",@"menu",@"extras"]))||(input[@"maxEdge"]&&(!PositiveInteger(input[@"maxEdge"],kMaxEdge)||[input[@"maxEdge"] doubleValue]<320))||
    (input[@"value"]&&(![input[@"value"] isKindOfClass:[NSString class]]||[input[@"value"] lengthOfBytesUsingEncoding:NSUTF8StringEncoding]>kMaxValueBytes))||
    (input[@"title"]&&!BoundedString(input[@"title"],kMaxFindChars*4))||
    (input[@"values"]&&!OneOf(input[@"values"],@[@"full",@"hash"]))||(input[@"valueInline"]&&!WholeNumber(input[@"valueInline"],0,kMaxTextUnits))||
    (input[@"credential"]&&!IsBool(input[@"credential"]))||(input[@"cursor"]&&!IsBool(input[@"cursor"]))||(input[@"fresh"]&&!IsBool(input[@"fresh"]))||
    (input[@"show"]&&!IsBool(input[@"show"]))||(input[@"showWorkingStatus"]&&!IsBool(input[@"showWorkingStatus"]))||(input[@"appleMenu"]&&!IsBool(input[@"appleMenu"]))||
    (input[@"phase"]&&!IsBool(input[@"phase"]))||(input[@"screen"]&&!IsBool(input[@"screen"]))||(input[@"verdict"]&&!IsBool(input[@"verdict"]))||
    (input[@"preserveFocus"]&&!IsBool(input[@"preserveFocus"]))||
    (input[@"global"]&&!IsBool(input[@"global"]))||(input[@"foreground"]&&!IsBool(input[@"foreground"]))||(input[@"readBack"]&&!IsBool(input[@"readBack"]))||(input[@"afterDelta"]&&!IsBool(input[@"afterDelta"]))||(input[@"stopOnError"]&&!IsBool(input[@"stopOnError"]))||
    (input[@"activate"]&&!IsBool(input[@"activate"]))||(input[@"newInstance"]&&!IsBool(input[@"newInstance"]))||
    (input[@"sessionScope"]&&!ValidSessionScope(input[@"sessionScope"]))||
    (input[@"offset"]&&!WholeNumber(input[@"offset"],0,9007199254740991.0))||
    (input[@"length"]&&!([command isEqual:@"act.text"]?WholeNumber(input[@"length"],0,9007199254740991.0):PositiveInteger(input[@"length"],kMaxTextUnits)))||
    (input[@"location"]&&!WholeNumber(input[@"location"],0,9007199254740991.0))||
    (input[@"limit"]&&!PositiveInteger(input[@"limit"],9007199254740991.0))||(input[@"nth"]&&!PositiveInteger(input[@"nth"],1'000'000))||
    (input[@"request"]&&!OneOf(input[@"request"],@[@"accessibility",@"screenRecording"]))||
    (input[@"kind"]&&!OneOf(input[@"kind"],@[@"click",@"doubleClick",@"tripleClick",@"rightClick",@"middleClick",@"longPress",@"drag",@"scroll",@"move",@"magnify",@"rotate",@"swipe"]))||
    (input[@"button"]&&!OneOf(input[@"button"],@[@"left",@"right",@"middle"]))||(input[@"direction"]&&!OneOf(input[@"direction"],@[@"left",@"right",@"up",@"down"]))||
    (input[@"holdMs"]&&!BoundedNumber(input[@"holdMs"],0,3'600'000))||(input[@"amount"]&&!BoundedNumber(input[@"amount"],-100000.0,100000.0))||
    (input[@"modifiers"]&&!(StringList(input[@"modifiers"],8,16)))||
    (input[@"dx"]&&!BoundedNumber(input[@"dx"],-100000.0,100000.0))||(input[@"dy"]&&!BoundedNumber(input[@"dy"],-100000.0,100000.0))||
    (input[@"x"]&&!BoundedNumber(input[@"x"],-100000.0,100000.0))||(input[@"y"]&&!BoundedNumber(input[@"y"],-100000.0,100000.0))||
    (input[@"width"]&&!BoundedNumber(input[@"width"],1,100000.0))||(input[@"height"]&&!BoundedNumber(input[@"height"],1,100000.0))||
    (input[@"grid"]&&!BoundedNumber(input[@"grid"],4,100000.0))||(input[@"display"]&&!PositiveInteger(input[@"display"],4294967295.0))||
    (input[@"timeoutMs"]&&!WholeNumber(input[@"timeoutMs"],0,9007199254740991.0))||(input[@"quietMs"]&&!WholeNumber(input[@"quietMs"],0,3'600'000))||
    (input[@"text"]&&(![input[@"text"] isKindOfClass:[NSString class]]||([input[@"text"] length]==0&&![command isEqual:@"act.text"]&&![command isEqual:@"act.clipboard"])||[input[@"text"] length]>kMaxTextUnits))||
    (input[@"name"]&&!BoundedString(input[@"name"],kMaxFindChars*4))||(input[@"role"]&&!BoundedString(input[@"role"],128))||(input[@"within"]&&!BoundedString(input[@"within"],kMaxFindChars*4))||
    (input[@"fallback"]&&!OneOf(input[@"fallback"],@[@"pointer",@"none"]))||(input[@"level"]&&!OneOf(input[@"level"],@[@"fast",@"accurate"]))||
    (input[@"path"]&&!BoundedString(input[@"path"],4096))||(input[@"url"]&&!BoundedString(input[@"url"],32768))||
    (input[@"documents"]&&!StringList(input[@"documents"],kMaxListItems,32768))||(input[@"arguments"]&&!StringList(input[@"arguments"],kMaxListItems,32768))||
    (input[@"urls"]&&!StringList(input[@"urls"],kMaxListItems,32768))||(input[@"files"]&&!StringList(input[@"files"],kMaxListItems,4096))||
    ([command isEqual:@"act.keys"]&&(((input[@"text"]!=nil)==(input[@"keys"]!=nil))||(input[@"holdMs"]&&!input[@"keys"])))),
    "Computer Use actuation request is invalid");
  // A Slipstream switch addresses one running PID or opens the resolved bundle.
  // Keep file/URL dispatch and command-line arguments out of verifyForeground requests;
  // regular mac_open background launches may pass a validated .app applicationPath too.
  if(id name=input[@"lookupApplication"])Check(BoundedString(name,4096)&&!input[@"bundleId"],"Invalid application lookup");
  if(input[@"verifyForeground"]) {
    const bool activate=[input[@"op"] isEqual:@"activate"]&&input[@"pid"]&&!input[@"applicationPath"]&&!input[@"activate"];
    const bool launch=[input[@"op"] isEqual:@"open"]&&!input[@"pid"]&&[input[@"activate"] boolValue]&&
      BoundedString(input[@"applicationPath"],4096,@"/")&&[input[@"applicationPath"] hasSuffix:@".app"];
    Check(IsBool(input[@"verifyForeground"])&&[input[@"verifyForeground"] boolValue]&&input[@"bundleId"]&&
      (activate||launch)&&!input[@"path"]&&!input[@"url"]&&!input[@"arguments"]&&!input[@"documents"]&&!input[@"newInstance"],
      "Invalid foreground application request");
  } else if(input[@"applicationPath"]) {
    Check([input[@"op"] isEqual:@"open"]&&input[@"bundleId"]&&!input[@"pid"]&&
      BoundedString(input[@"applicationPath"],4096,@"/")&&[input[@"applicationPath"] hasSuffix:@".app"],
      "Invalid application path request");
  }
  if([command isEqual:@"act.pointer"])Check(input[@"points"]||input[@"ref"]||input[@"elementId"]||input[@"target"]||[input[@"kind"] isEqual:@"magnify"]||[input[@"kind"] isEqual:@"rotate"]||[input[@"kind"] isEqual:@"swipe"],"Computer Use actuation request is invalid");
  if(id target=input[@"target"];target&&[command isEqual:@"act.pointer"])Check(BoundedString(target,32,@"t"),"Computer Use text target is invalid");
  if([command isEqual:@"act.system"])Check(OneOf(input[@"target"],@[@"dock",@"menuExtras",@"controlCenter",@"notificationCenter",@"spotlight",@"appleMenu"]),"Computer Use system target is invalid");
  if([command isEqual:@"act.perform"]||[command isEqual:@"act.readText"]||[command isEqual:@"act.text"]||[command isEqual:@"act.table"])
    Check((input[@"ref"]!=nil)!=(input[@"elementId"]!=nil),"Computer Use actuation names no element or two");
  // The frame bounds the lists. An empty projection asks for the filter cells alone.
  if(id columns=input[@"columns"]){
    Check([columns isKindOfClass:[NSArray class]],"Computer Use table columns are invalid");
    for(id column in (NSArray*)columns)Check(PositiveInteger(column,9007199254740991.0),"Computer Use table column is invalid");
  }
  if(id filters=input[@"where"]){
    Check([filters isKindOfClass:[NSArray class]],"Computer Use table filters are invalid");
    for(id filter in (NSArray*)filters)Check([filter isKindOfClass:[NSDictionary class]]&&[filter count]==2&&
      PositiveInteger(filter[@"column"],9007199254740991.0)&&[filter[@"equals"] isKindOfClass:[NSString class]],"Computer Use table filter is invalid");
  }
  if(id op=input[@"op"]){
    NSArray* ops=[command isEqual:@"act.text"]?@[@"insert",@"append",@"select",@"selection",@"replace"]:
      [command isEqual:@"act.window"]?@[@"raise",@"focus",@"move",@"resize",@"minimize",@"restore",@"zoom",@"fullscreen",@"exitFullscreen",@"close"]:
      [command isEqual:@"act.clipboard"]?@[@"read",@"write",@"clear"]:@[@"open",@"quit",@"forceQuit",@"hide",@"unhide",@"activate"];
    Check(OneOf(op,ops),"Computer Use operation is invalid");
  }
  if(id until=input[@"until"])Check(OneOf(until,@[@"present",@"gone",@"value",@"window",@"windowGone",@"stable",@"settled"]),"Computer Use wait is invalid");
  if(input[@"find"])Check(BoundedString(input[@"find"],kMaxFindChars*4)&&[input[@"find"] length]<=kMaxFindChars&&![input[@"scope"] isEqual:@"menu"],"Computer Use window search is invalid");
  if(input[@"frameId"])Check(ValidCaptureId(input[@"frameId"]),"Computer Use capture identifier is invalid");
  if(input[@"knownFrame"])Check(![input[@"fresh"] isEqual:@YES]&&([input[@"knownFrame"] isEqual:@"none"]||ValidCaptureId(input[@"knownFrame"])),"Computer Use cached capture identifier is invalid");
  if(id region=input[@"region"]){
    if([command isEqual:@"act.capture"])Check([input[@"fresh"] isEqual:@YES],"Computer Use capture region is invalid");
    Check(ValidRegion(region),"Computer Use capture region is invalid");
  }
  // Marks drawn on the agent's own picture: [label, x, y, width, height], the label ASCII letters or digits.
  if(id marks=input[@"marks"]){
    if([command isEqual:@"act.capture"])Check([input[@"fresh"] isEqual:@YES],"Computer Use capture marks are invalid");
    ValidateMarks(marks);
  }
  if(input[@"grid"]&&[command isEqual:@"act.capture"])Check([input[@"fresh"] isEqual:@YES],"Computer Use capture grid is invalid");
  // A pointer path is a list of finite points: window points, or screen points (which can be negative left of or above
  // the main display) with `screen`. A key chord is a short, named key combination.
  if(id points=input[@"points"]){
    const double low=[input[@"screen"] isEqual:@YES]?-100000.0:0.0;
    Check([points isKindOfClass:[NSArray class]]&&[points count]>=1&&[points count]<=kMaxPoints,"Computer Use actuation request is invalid");
    for(id point in (NSArray*)points)Check([point isKindOfClass:[NSArray class]]&&[point count]==2&&BoundedNumber(point[0],low,100000.0)&&BoundedNumber(point[1],low,100000.0),"Computer Use actuation request is invalid");
  }
  if(id list=input[@"keys"])Check(StringList(list,kMaxKeys,64),"Computer Use actuation request is invalid");
  if(id steps=input[@"steps"]){
    Check(depth==0&&[steps isKindOfClass:[NSArray class]]&&[steps count]>=1&&[steps count]<=kMaxSteps,"Computer Use batch is invalid");
    for(id step in (NSArray*)steps)ValidateStep(step,input[@"bundleId"],depth);
  }
}
}  // namespace aux_computer_use
