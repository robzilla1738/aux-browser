// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "components/aux_adblock/renderer_observer.h"

#include <string_view>
#include <utility>
#include <vector>

#include "base/functional/bind.h"
#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
#include "base/strings/string_util.h"
#include "content/public/renderer/render_frame.h"
#include "third_party/blink/public/platform/browser_interface_broker_proxy.h"
#include "third_party/blink/public/platform/web_string.h"
#include "third_party/blink/public/web/web_css_origin.h"
#include "third_party/blink/public/web/web_document.h"
#include "third_party/blink/public/web/web_local_frame.h"
#include "third_party/blink/public/web/web_script_source.h"
namespace aux_adblock {
namespace {
constexpr size_t kMaxProceduralRules = 5000;
constexpr size_t kMaxSelectorBytes = 2048;
constexpr size_t kMaxPayloadBytes = 2 * 1024 * 1024;
constexpr size_t kMaxGenericRules = 20000;
constexpr size_t kMaxGenericExceptions = 10000;
}  // namespace

RendererObserver::RendererObserver(content::RenderFrame* frame, int world)
    : content::RenderFrameObserver(frame), world_(world) {}
RendererObserver::~RendererObserver() = default;
void RendererObserver::OnDestruct() {
  delete this;
}
void RendererObserver::DidCreateDocumentElement() {
  weak_.InvalidateWeakPtrs();
  host_.reset();
  client_.reset();
  blink::WebLocalFrame* web_frame = render_frame()->GetWebFrame();
  if (web_frame) {
    blink::WebDocument doc = web_frame->GetDocument();
    if (!doc.IsNull()) {
      if (!style_sheet_key_.IsNull()) {
        doc.RemoveInsertedStyleSheet(style_sheet_key_,
                                     blink::WebCssOrigin::kUser);
      }
      doc.ClearAuxCosmeticFilter();
    }
  }
  last_payload_id_ = 0;
  last_self_heal_payload_id_ = 0;
  style_sheet_key_ = blink::WebStyleSheetKey();
  has_procedural_ = false;
  if (!web_frame) {
    return;
  }
  auto url = web_frame->GetDocument().Url();
  if (!url.ProtocolIs("http") && !url.ProtocolIs("https")) {
    return;
  }
  const GURL gurl(url);
  const std::string_view host = gurl.host();
  if (host == "localhost" || host == "127.0.0.1" || host == "[::1]" ||
      base::EndsWith(host, ".localhost")) {
    return;
  }
  render_frame()->GetBrowserInterfaceBroker().GetInterface(
      host_.BindNewPipeAndPassReceiver());
  host_->Watch(client_.BindNewPipeAndPassRemote(),
               blink::WebDocument::MostRecentAuxCosmeticIndexId());
}
void RendererObserver::ResourcesChanged(mojom::CosmeticRulesPtr rules) {
  Apply(std::move(rules));
}
void RendererObserver::Apply(mojom::CosmeticRulesPtr rules) {
  if (!rules || rules->id == last_payload_id_) {
    return;
  }
  if (rules->specific_css.size() + rules->procedural_json.size() >
          kMaxPayloadBytes ||
      rules->generic_exceptions.size() > kMaxGenericExceptions) {
    return;
  }
  blink::WebLocalFrame* web_frame = render_frame()->GetWebFrame();
  if (!web_frame) {
    return;
  }
  blink::WebDocument doc = web_frame->GetDocument();
  if (doc.IsNull()) {
    return;
  }

  if (rules->generic_bundle) {
    const auto& bundle = *rules->generic_bundle;
    if (bundle.generic_id != 0 &&
        bundle.unindexed_css.size() <= kMaxPayloadBytes &&
        bundle.indexed_rules.size() + bundle.unindexed_rules.size() <=
            kMaxGenericRules &&
        !blink::WebDocument::HasCachedAuxCosmeticIndex(bundle.generic_id)) {
      std::vector<blink::WebDocument::WebAuxCosmeticIndexedRule> indexed;
      indexed.reserve(bundle.indexed_rules.size());
      for (const auto& entry : bundle.indexed_rules) {
        if (!entry || entry->token.empty() || entry->selector.empty() ||
            entry->token.size() > kMaxSelectorBytes ||
            entry->selector.size() > kMaxSelectorBytes) {
          continue;
        }
        indexed.push_back(
            {entry->index, entry->is_id,
             blink::WebString::FromUtf8(entry->token),
             blink::WebString::FromUtf8(entry->selector)});
      }
      std::vector<blink::WebDocument::WebAuxCosmeticUnindexedRule> unindexed;
      unindexed.reserve(bundle.unindexed_rules.size());
      for (const auto& entry : bundle.unindexed_rules) {
        if (!entry || entry->selector.empty() ||
            entry->selector.size() > kMaxSelectorBytes) {
          continue;
        }
        unindexed.push_back(
            {entry->index, blink::WebString::FromUtf8(entry->selector)});
      }
      blink::WebDocument::CacheAuxCosmeticIndex(
          bundle.generic_id, bundle.total_count,
          blink::WebString::FromUtf8(bundle.unindexed_css), indexed, unindexed);
    }
  }

  bool needs_self_heal = false;
  if (rules->generic_id != 0 && rules->max_generic_count > 0 &&
      !blink::WebDocument::HasCachedAuxCosmeticIndex(rules->generic_id)) {
    if (last_self_heal_payload_id_ != rules->id && host_.is_bound()) {
      needs_self_heal = true;
      last_self_heal_payload_id_ = rules->id;
      host_->GetResources(
          /*cached_generic_id=*/0,
          base::BindOnce(&RendererObserver::Apply, weak_.GetWeakPtr()));
    }
  }
  if (!needs_self_heal) {
    last_payload_id_ = rules->id;
  }

  // Inject host-specific CSS through the renderer-shared user stylesheet cache.
  if (!style_sheet_key_.IsNull()) {
    doc.RemoveInsertedStyleSheet(style_sheet_key_, blink::WebCssOrigin::kUser);
    style_sheet_key_ = blink::WebStyleSheetKey();
  }
  if (!rules->specific_css.empty()) {
    style_sheet_key_ = doc.InsertSharedStyleSheet(
        rules->specific_id, blink::WebString::FromUtf8(rules->specific_css),
        nullptr, blink::WebCssOrigin::kUser,
        blink::BackForwardCacheAware::kAllow);
  }

  // Attach token-indexed generic cosmetic filter (or clear on pause/disable).
  if (rules->generic_id == 0 || rules->max_generic_count == 0) {
    doc.ClearAuxCosmeticFilter();
  } else if (blink::WebDocument::HasCachedAuxCosmeticIndex(rules->generic_id)) {
    std::vector<blink::WebString> exceptions;
    exceptions.reserve(rules->generic_exceptions.size());
    for (const std::string& sel : rules->generic_exceptions) {
      if (!sel.empty() && sel.size() <= kMaxSelectorBytes) {
        exceptions.push_back(blink::WebString::FromUtf8(sel));
      }
    }
    if (!doc.SetAuxCosmeticFilter(rules->generic_id, rules->max_generic_count,
                                  exceptions)) {
      doc.ClearAuxCosmeticFilter();
    }
  } else {
    doc.ClearAuxCosmeticFilter();
  }

  base::ListValue procedural_rules;
  if (!rules->procedural_json.empty()) {
    if (auto procedural = base::JSONReader::ReadList(rules->procedural_json,
                                                     base::JSON_PARSE_RFC)) {
      for (const auto& entry : *procedural) {
        if (procedural_rules.size() >= kMaxProceduralRules) {
          break;
        }
        const base::DictValue* dict = entry.GetIfDict();
        if (!dict) {
          continue;
        }
        const std::string* selector = dict->FindString("selector");
        const std::string* op = dict->FindString("op");
        const std::string* val = dict->FindString("value");
        if (!selector || !op || !val || selector->size() > kMaxSelectorBytes) {
          continue;
        }
        procedural_rules.Append(base::DictValue()
                                    .Set("selector", *selector)
                                    .Set("op", *op)
                                    .Set("value", *val));
      }
    }
  }

  if (procedural_rules.empty()) {
    if (has_procedural_) {
      has_procedural_ = false;
      web_frame->ExecuteScriptInIsolatedWorld(
          world_,
          blink::WebScriptSource(blink::WebString::FromUtf8(
              "globalThis.__auxCosmeticCleanup?.();"
              "delete globalThis.__auxCosmeticCleanup;")),
          blink::BackForwardCacheAware::kAllow);
    }
    return;
  }

  auto procedural_json = base::WriteJson(procedural_rules);
  if (!procedural_json) {
    return;
  }
  has_procedural_ = true;
  const std::string code =
      R"JS((()=>{'use strict';globalThis.__auxCosmeticCleanup?.();const raw=)JS" +
      *procedural_json + R"JS(;
 const unquote=s=>s.replace(/^(['"])(.*)\1$/,'$2');
 // Pre-parse each rule once at install instead of running regexes per DOM node.
 const procedural=[];
 let watchStyle=false,watchText=false;
 for(const r of raw){
  if(r.op===':has-text('){
   watchText=true;
   procedural.push({selector:r.selector,kind:1,text:unquote(r.value)});
  }else if(r.op===':matches-attr('){
   const text=unquote(r.value),i=text.indexOf('=');
   const name=i<0?text:text.slice(0,i);
   if(/^[\w:-]+$/.test(name)){
    if(name==='style')watchStyle=true;
    procedural.push({selector:r.selector,kind:2,name,hasVal:i>=0,val:i<0?'':unquote(text.slice(i+1))});
   }
  }else if(r.op===':matches-css('){
   const text=unquote(r.value),i=text.indexOf(':');
   const name=i>0?text.slice(0,i).trim():'';
   if(i>0&&/^[a-zA-Z-]+$/.test(name)){
    watchStyle=true;
    procedural.push({selector:r.selector,kind:3,name,val:unquote(text.slice(i+1).trim())});
   }
  }
  if(r.selector.includes('style'))watchStyle=true;
 }
 if(!procedural.length)return;
 const changed=new Map;
 let paused=false,timer=0,ruleCursor=0,nodeCursor=0,nodes=null,rescan=false;
 const attrFilter=watchStyle?['class','id','hidden','style','src','href']:['class','id','hidden','src','href'];

 function hideNode(node){
  if(!node.style)return;
  const value=node.style.getPropertyValue('display');
  const priority=node.style.getPropertyPriority('display');
  if(value==='none'&&priority==='important')return;
  if(!changed.has(node)&&changed.size>=20000)return;
  changed.set(node,[value,priority]);
  // Retain page mutations and discard only the record generated by this write.
  if(observer.takeRecords().length)noteMutation();
  node.style.setProperty('display','none','important');
  const records=observer.takeRecords();
  const first=records[0];
  if(first?.target===node&&first.attributeName==='style')records.shift();
  if(records.length)noteMutation();
 }
 function matches(node,rule){
  if(rule.kind===1)return (node.textContent||'').includes(rule.text);
  if(rule.kind===2)return rule.hasVal?node.getAttribute(rule.name)===rule.val:node.hasAttribute(rule.name);
  if(rule.kind===3)return getComputedStyle(node).getPropertyValue(rule.name).trim()===rule.val;
  return false;
 }
 function pass(){
  timer=0;
  if(paused||document.visibilityState==='hidden')return;
  const start=performance.now();
  let visited=0;
  while(ruleCursor<procedural.length){
   if(visited++>=500||performance.now()-start>6){schedule();return}
   const rule=procedural[ruleCursor];
   if(!nodes){
    try{nodes=document.querySelectorAll(rule.selector)}catch{ruleCursor++;continue}
   }
   while(nodeCursor<nodes.length){
    if(visited++>=500||performance.now()-start>6){schedule();return}
    const node=nodes[nodeCursor++];
    if(node.isConnected&&matches(node,rule))hideNode(node);
   }
   ruleCursor++;
   nodeCursor=0;
   nodes=null;
  }
  ruleCursor=0;
  if(rescan){rescan=false;schedule()}
 }
 function schedule(){if(!paused&&!timer)timer=setTimeout(pass,50)}
 function noteMutation(){
  // A time slice keeps a static NodeList. Revisit earlier rules after the
  // current pass when the page changes its DOM between slices.
  if(ruleCursor||nodes)rescan=true;
  schedule();
 }
 const observer=new MutationObserver(noteMutation);
 function resume(){paused=false;observer.observe(document,{subtree:true,childList:true,characterData:watchText,attributes:true,attributeFilter:attrFilter});noteMutation()}
 function suspend(){paused=true;observer.disconnect();clearTimeout(timer);timer=0}
 const visible=()=>{if(document.visibilityState==='visible')schedule()};
 globalThis.__auxCosmeticCleanup=()=>{
  suspend();
  for(const [node,[value,priority]] of changed){
   if(node.style.getPropertyValue('display')==='none'&&node.style.getPropertyPriority('display')==='important'){
    if(value)node.style.setProperty('display',value,priority);
    else node.style.removeProperty('display');
   }
  }
  changed.clear();
  removeEventListener('pagehide',suspend);document.removeEventListener('freeze',suspend);
  removeEventListener('pageshow',resume);document.removeEventListener('resume',resume);
  document.removeEventListener('visibilitychange',visible);
 };
 addEventListener('pagehide',suspend);document.addEventListener('freeze',suspend);
 addEventListener('pageshow',resume);document.addEventListener('resume',resume);
 document.addEventListener('visibilitychange',visible);
 resume();
})())JS";
  web_frame->ExecuteScriptInIsolatedWorld(
      world_, blink::WebScriptSource(blink::WebString::FromUtf8(code)),
      blink::BackForwardCacheAware::kAllow);
}
}  // namespace aux_adblock
