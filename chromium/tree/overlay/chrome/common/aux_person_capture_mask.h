// Copyright 2026 The Aux Authors
#ifndef CHROME_COMMON_AUX_PERSON_CAPTURE_MASK_H_
#define CHROME_COMMON_AUX_PERSON_CAPTURE_MASK_H_
namespace aux::person_capture_mask {
inline constexpr char16_t kProgram[] = uR"AUXMASK(// Fixed browser-owned isolated-world program; no caller script or selector.
// Browser must retain each original frame WeakDocument, wait for its paint ACK,
// and restore these same documents before exporting any captured pixels.
(function(operation, captureId) {
  'use strict';
  const key = '__auxPersonCaptureOriginalMask';
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(captureId)) return false;
  if (operation === 'begin') {
    if (globalThis[key]) return false;
    if (!document.documentElement || document.designMode.toLowerCase() !== 'off') return false;
    const elements = [], roots = [document], allRoots = [];
    let examined = 0;
    while (roots.length) {
      const root = roots.pop(); allRoots.push(root);
      for (const node of root.querySelectorAll('*')) {
        if (++examined > 10000 || elements.length >= 2000 || allRoots.length > 64) return false;
        if (node.shadowRoot) roots.push(node.shadowRoot);
        // Custom elements may contain closed shadow roots. Mask the entire
        // host conservatively; its descendants cannot override group opacity.
        if (node.matches('input,textarea,select,[contenteditable]') || node.localName.includes('-')) {
          if (getComputedStyle(node).display === 'contents') return false;
          elements.push(node);
        }
      }
    }
    const originals = elements.map(node => ({node, style:node.getAttribute('style'), maskedStyle:node.getAttribute('style'), foreignStyle:false}));
    const state = {captureId, originals, dirty:false, observer:null};
    const foreign = records => {
      if (records.length) state.dirty = true;
      for (const record of records) if (record.type === 'attributes' && record.attributeName === 'style') {
        const item = originals.find(item => item.node === record.target);
        if (item) item.foreignStyle = true;
      }
    };
    state.foreign = foreign;
    globalThis[key] = state;
    try {
      // Start before a style write may synchronously invoke author custom
      // element callbacks. Only the exact single original style mutation is
      // our write; every other begin-time mutation refuses pixel export.
      state.observer = new MutationObserver(foreign);
      for (const root of allRoots) state.observer.observe(root,{subtree:true,childList:true,attributes:true,attributeOldValue:true,characterData:true});
      for (const item of originals) {
        const before = item.node.getAttribute('style');
        const maskStyle = document.createElement('span').style;
        maskStyle.cssText = before || '';
        for (const [property,value] of [['transition','none'],['animation','none'],['opacity','0']]) maskStyle.setProperty(property,value,'important');
        // A real attribute write invokes the original custom-element reactions.
        // Build all three masking declarations off-node so no intermediate
        // transition or animation can escape before the original write.
        item.node.setAttribute('style',maskStyle.cssText);
        const records = state.observer.takeRecords();
        const ownIndex = records.findIndex(record => record.type === 'attributes' && record.attributeName === 'style' && record.target === item.node && record.oldValue === before);
        foreign(records.filter((record,index) => index !== ownIndex));
        item.maskedStyle = item.node.getAttribute('style');
        for (const property of ['transition','animation','opacity']) if (item.node.style.getPropertyPriority(property) !== 'important') { state.dirty = true; item.foreignStyle = true; }
      }
      return !state.dirty && originals.every(item => getComputedStyle(item.node).opacity === '0');
    } catch {
      state.dirty = true;
      return false;
    }
  }
  const state = globalThis[key];
  if (operation === 'absent') return state === undefined;
  if (!state || state.captureId !== captureId) return false;
  if (operation === 'current') {
    state.foreign(state.observer?.takeRecords() || []);
    return !state.dirty && state.originals.every(item => item.node.isConnected && item.node.getAttribute('style') === item.maskedStyle && getComputedStyle(item.node).opacity === '0');
  }
  if (operation !== 'restore') return false;
  // Drain style ABA and other queued author mutations before deciding that
  // any original mask is still ours. Keep observing through author reactions.
  state.foreign(state.observer?.takeRecords() || []);
  let restorationMutation = false;
  for (const item of state.originals) {
    if (item.foreignStyle || !item.node.isConnected || item.node.getAttribute('style') !== item.maskedStyle) return false;
    const before = item.node.getAttribute('style');
    if (item.style === null) item.node.removeAttribute('style');
    else item.node.setAttribute('style',item.style);
    const records = state.observer?.takeRecords() || [];
    const ownIndex = records.findIndex(record => record.type === 'attributes' && record.attributeName === 'style' && record.target === item.node && record.oldValue === before);
    const others = records.filter((record,index) => index !== ownIndex);
    if (others.length) restorationMutation = true;
    state.foreign(others);
    if (item.foreignStyle || !item.node.isConnected || item.node.getAttribute('style') !== item.style) return false;
  }
  const remaining = state.observer?.takeRecords() || [];
  if (remaining.length) restorationMutation = true;
  state.foreign(remaining);
  if (restorationMutation || !state.originals.every(item => !item.foreignStyle && item.node.isConnected && item.node.getAttribute('style') === item.style)) return false;
  state.observer?.disconnect();
  delete globalThis[key];
  return true;
})
)AUXMASK";
}
#endif
