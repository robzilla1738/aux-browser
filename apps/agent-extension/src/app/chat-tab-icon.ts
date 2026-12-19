// A chat's tab shows a chat bubble, the sidebar's chat mark (lucide message-circle), dark on a light tab strip and light
// on a dark one, not Aux's mark: only chat pages, and New Tab's New chat section, while they show.
import {useEffect} from 'react';

const CHAT_TAB_ICON = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#27272a" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><style>@media (prefers-color-scheme: dark) { path { stroke: #f4f4f5 } }</style><path d="M2.992 16.342a2 2 0 0 1 .094 1.167l-1.065 3.29a1 1 0 0 0 1.236 1.168l3.413-.998a2 2 0 0 1 1.099.092 10 10 0 1 0-4.777-4.719"/></svg>')}`;

export function useChatTabIcon(isShown = true) {
  useEffect(() => {
    if (!isShown) return;
    const icon = Object.assign(document.createElement('link'), {rel: 'icon', type: 'image/svg+xml', href: CHAT_TAB_ICON});
    document.head.append(icon);
    return () => icon.remove();
  }, [isShown]);
}
