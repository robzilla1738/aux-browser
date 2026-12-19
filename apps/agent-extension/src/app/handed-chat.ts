import * as chatPage from './ChatPage.tsx';
import {setChatPage} from './App.tsx';
import {start} from './main.tsx';

export const registerChatPage = () => setChatPage(chatPage);

if (document.documentElement.hasAttribute('data-chat-opening')) {
  registerChatPage();
  void start(true);
}
