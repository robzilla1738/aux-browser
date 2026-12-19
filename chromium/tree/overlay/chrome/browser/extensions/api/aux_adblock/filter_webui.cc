// Copyright 2026 Aux Authors. BSD-3-Clause; see //LICENSE.
#include "chrome/browser/extensions/api/aux_adblock/filter_webui.h"

#include "base/functional/bind.h"
#include "base/memory/ref_counted_memory.h"
#include "chrome/browser/extensions/api/aux_adblock/filter_service.h"
#include "chrome/browser/profiles/profile.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_ui.h"
#include "content/public/browser/web_ui_data_source.h"
#include "content/public/browser/web_ui_message_handler.h"
#include "services/network/public/mojom/content_security_policy.mojom.h"
namespace aux_adblock {
namespace {
constexpr char kHTML[] =
    R"HTML(<!doctype html><meta charset=utf-8><meta name=color-scheme content="light dark"><title>Content filtering</title><style>body{font:13px/1.45 -apple-system,BlinkMacSystemFont,system-ui,sans-serif;margin:0;color-scheme:light dark;--bg:#fff;--card:#f6f6f7;--line:#0a0a0a14;--ink:#0a0a0a;--muted:#0a0a0a8c;--field:#fff;--button:#0a0a0a0f;--hover:#0a0a0a1a;--bad:#d23c3c;background:var(--bg);color:var(--ink)}@media(prefers-color-scheme:dark){body{--bg:#1c1c1e;--card:#252527;--line:#fafafa14;--ink:#fafafa;--muted:#fafafa8c;--field:#1c1c1e;--button:#fafafa14;--hover:#fafafa24}}main{max-width:760px;margin:0 auto;padding:40px 24px 64px}h1{font-size:24px;font-weight:600;margin:0 0 4px}h2{font-size:13px;font-weight:600;color:var(--muted);margin:0 0 8px}.lede{color:var(--muted);margin:0 0 24px}section{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px;margin:0 0 12px}.row{display:flex;flex-wrap:wrap;gap:8px;align-items:center}.row+.row{margin-top:8px}input:not([type=checkbox]),select,textarea{font:inherit;color:inherit;background:var(--field);border:1px solid var(--line);border-radius:8px;padding:0 10px;height:30px;box-sizing:border-box;outline:none}input:not([type=checkbox]):focus,select:focus,textarea:focus{border-color:var(--muted)}input[type=url],#requestURL,#initiator{flex:1;min-width:180px}textarea{display:block;width:100%;height:200px;padding:8px 10px;font:12px ui-monospace,SFMono-Regular,Menlo,monospace;resize:vertical}button{font:inherit;font-weight:500;color:inherit;background:var(--button);border:0;border-radius:8px;height:30px;padding:0 12px;cursor:default}button:hover{background:var(--hover)}select{appearance:none;padding-right:28px;background:var(--field) no-repeat right 10px center/10px url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 10 6'%3E%3Cpath d='M1 1l4 4 4-4' fill='none' stroke='%23888' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E")}label{display:inline-flex;gap:6px;align-items:center}pre{margin:8px 0 0;white-space:pre-wrap;overflow-wrap:anywhere;font:12px ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--muted)}pre:empty{display:none}#state{color:var(--muted);margin:0 0 8px}#error{color:var(--bad);margin:0}#error:empty{display:none}.source{display:flex;flex-wrap:wrap;gap:8px;align-items:center;border-top:1px solid var(--line);padding-top:8px;margin-top:8px}.source p{flex:1;margin:0;min-width:240px;overflow-wrap:anywhere}</style><main><h1>Content filtering</h1><p class=lede>The ad blocker's engine, for checking why something was or wasn't blocked. Everyday settings are in Settings › Security &amp; Privacy.</p><section><h2>Engine</h2><p id=state>Loading native service…</p><p id=error role=alert></p><div class=row><label><input type=checkbox id=enabled>Enable filtering</label><button id=refresh>Refresh</button></div></section><section><h2>Subscriptions</h2><div class=row><input id=url type=url placeholder="https://example.org/filters.txt"><input id=name placeholder="Name (optional)"><button id=add>Add</button><button id=update>Update all</button></div><div id=sources></div><pre id=jobs></pre></section><section><h2>Custom rules</h2><textarea id=rules spellcheck=false></textarea><div class=row><button id=save>Save rules</button><button id=manual>Reload manual filters</button><button id=cache>Clear engine cache</button></div></section><section><h2>Test a request</h2><div class=row><input id=requestURL placeholder="Request URL"><input id=initiator placeholder="Page URL"></div><div class=row><select id=kind></select><label><input type=checkbox id=third>Third party</label><button id=test>Test</button></div><pre id=decision></pre></section><section><h2>Diagnostics</h2><pre id=diagnostics></pre></section></main><script src=index.js></script>)HTML";
constexpr char kJS[] =
    R"JS('use strict';const $=id=>document.getElementById(id),pending=new Map;let seq=0;
 window.cr={webUIResponse:(id,ok,value)=>{const request=pending.get(id);if(request){pending.delete(id);ok?request.resolve(value):request.reject(Error(value));}}};
 function call(method,args=[]){return new Promise((resolve,reject)=>{const id='aux-'+(++seq);pending.set(id,{resolve,reject});chrome.send('auxFilter',[id,method,args]);});}
 async function action(fn){$('error').textContent='';try{return await fn()}catch(error){$('error').textContent=error.message;throw error}}
 const json=value=>JSON.stringify(value,null,2);let editing=false;
 async function refresh(){const[state,sources,custom,diagnostics]=await Promise.all(['getState','getSubscriptions','getCustomRules','getDiagnostics'].map(x=>call(x)));$('enabled').checked=state.enabled;$('state').textContent=`${state.stateLoaded?(state.enabled?'Running':'Off'):'Starting…'}${state.compiling?' · compiling rules':''} · rules generation ${state.activeGeneration}${state.requestedGeneration!==state.activeGeneration?` (next ${state.requestedGeneration})`:''}`;$('diagnostics').textContent=json(diagnostics);if(!editing)$('rules').value=custom.pendingRules??custom.rules;$('sources').replaceChildren();for(const source of sources){const row=document.createElement('div');row.className='source';const label=document.createElement('p');label.textContent=`${source.name} — ${source.url} — ${source.status}${source.lastError?' — '+source.lastError:''}`;row.append(label);for(const[text,method,args]of[[source.enabled?'Disable':'Enable','setSubscriptionEnabled',[source.id,!source.enabled]],['Update','startSubscriptionUpdate',[{ids:[source.id]}]],['Remove','removeSubscription',[source.id]]]){const button=document.createElement('button');button.textContent=text;button.onclick=()=>action(async()=>{const result=await call(method,args);if(result?.jobId)poll(result.jobId);await refresh()}).catch(()=>{});row.append(button)}$('sources').append(row)}}
 async function poll(id){try{const job=await call('getSubscriptionUpdateProgress',[id]);$('jobs').textContent=json(job);if(job.status==='running')setTimeout(()=>poll(id),500);else await refresh()}catch(error){$('error').textContent=error.message}}
 $('rules').oninput=()=>editing=true;$('enabled').onchange=()=>action(async()=>{await call('setEnabled',[$('enabled').checked]);await refresh()}).catch(()=>{});$('refresh').onclick=()=>action(refresh).catch(()=>{});
 $('add').onclick=()=>action(async()=>{const result=await call('addSubscription',[{url:$('url').value,name:$('name').value}]);poll(result.updateJobId);await refresh()}).catch(()=>{});$('update').onclick=()=>action(async()=>{const job=await call('startSubscriptionUpdate');poll(job.jobId)}).catch(()=>{});
 $('save').onclick=()=>action(async()=>{await call('saveCustomRules',[{rules:$('rules').value}]);editing=false;await refresh();setTimeout(()=>action(refresh).catch(()=>{}),500)}).catch(()=>{});for(const[id,method]of[['manual','reloadManualFilters'],['cache','clearEngineCache']])$(id).onclick=()=>action(async()=>{await call(method);await refresh()}).catch(()=>{});
 for(const type of 'script image stylesheet xmlhttprequest document subdocument websocket font media object ping other'.split(' ')){const option=document.createElement('option');option.value=type;option.textContent=type;$('kind').append(option)}
 $('test').onclick=()=>action(async()=>{$('decision').textContent=json(await call('testRequest',[{url:$('requestURL').value,initiator:$('initiator').value,requestType:$('kind').value,thirdParty:$('third').checked}]))}).catch(()=>{});action(refresh).catch(()=>{});
)JS";
class Handler final : public content::WebUIMessageHandler {
 public:
  void RegisterMessages() override {
    web_ui()->RegisterMessageCallback(
        "auxFilter",
        base::BindRepeating(&Handler::Invoke, base::Unretained(this)));
  }

 private:
  void Invoke(const base::ListValue& args) {
    if (args.size() != 3 || !args[0].is_string() || !args[1].is_string() ||
        !args[2].is_list()) {
      return;
    }
    AllowJavascript();
    auto id = args[0].GetString();
    FilterService::Get(Profile::FromWebUI(web_ui()))
        ->Invoke(args[1].GetString(), args[2].GetList().Clone(),
                 base::BindOnce(
                     [](base::WeakPtr<Handler> self, std::string id,
                        std::optional<base::Value> result, std::string error) {
                       if (!self || !self->IsJavascriptAllowed()) {
                         return;
                       }
                       if (result) {
                         self->ResolveJavascriptCallback(base::Value(id),
                                                         *result);
                       } else {
                         self->RejectJavascriptCallback(base::Value(id),
                                                        base::Value(error));
                       }
                     },
                     weak_.GetWeakPtr(), std::move(id)));
  }
  base::WeakPtrFactory<Handler> weak_{this};
};
}  // namespace
FilterWebUI::FilterWebUI(content::WebUI* web_ui)
    : content::WebUIController(web_ui) {
  auto* source = content::WebUIDataSource::CreateAndAdd(
      web_ui->GetWebContents()->GetBrowserContext(), "adblock-internals");
  source->OverrideContentSecurityPolicy(
      network::mojom::CSPDirectiveName::StyleSrc,
      "style-src 'self' 'unsafe-inline';");
  source->SetRequestFilter(
      base::BindRepeating([](const std::string& path) {
        return path.empty() || path == "index.html" || path == "index.js";
      }),
      base::BindRepeating(
          [](const std::string& path,
             content::WebUIDataSource::GotDataCallback callback) {
            std::move(callback).Run(
                base::MakeRefCounted<base::RefCountedString>(
                    path == "index.js" ? kJS : kHTML));
          }));
  web_ui->AddMessageHandler(std::make_unique<Handler>());
}
FilterWebUI::~FilterWebUI() = default;
}  // namespace aux_adblock
