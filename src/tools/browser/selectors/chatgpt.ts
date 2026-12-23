/**
 * Robust semantic selectors for ChatGPT (https://chatgpt.com)
 * Ordered by stability: role/aria > data-testid > structural fallbacks
 */
export const ChatGPTSelectors = {
  composer: [
    "#prompt-textarea",
    "div[contenteditable='true'][id='prompt-textarea']",
    "div[contenteditable='true'][data-placeholder]",
    "textarea[data-id='root']",
    "textarea[placeholder*='Message']",
    "textarea[placeholder*='Mensaje']",
    "div[contenteditable='true']",
  ],
  sendButton: [
    "button[data-testid='send-button']",
    "button[aria-label='Send prompt']",
    "button[aria-label='Enviar mensaje']",
    "button[aria-label*='Enviar']",
    "button[aria-label*='Send']",
  ],
  fileInput: [
    "input[type='file']",
    "input[data-testid*='file']",
  ],
  attachButton: [
    "button[data-testid='attach-button']",
    "button[aria-label*='Attach']",
    "button[aria-label*='Adjuntar']",
    "button[aria-label*='Upload']",
    "button[aria-label*='Subir']",
  ],
  stopButton: [
    "button[data-testid='stop-button']",
    "button[aria-label='Stop streaming']",
    "button[aria-label='Detener']",
  ],
  newChatButton: [
    "a[href='/']",
    "a[data-testid='create-new-chat-button']",
    "button[aria-label='New chat']",
    "button[aria-label='Nuevo chat']",
    "nav a:first-of-type",
  ],
  searchButton: [
    "button[aria-label*='Search']",
    "button[aria-label*='Buscar']",
    "button[data-testid='search-chats-button']",
    "button:has-text('Search')",
    "button:has-text('Buscar')",
  ],
  searchInput: [
    "input[placeholder*='Search chats']",
    "input[placeholder*='Buscar chats']",
    "input[placeholder*='Search']",
    "input[placeholder*='Buscar']",
    "div[role='dialog'] input",
  ],
  conversationLinks: [
    "nav a[href*='/c/']",
    "div[role='navigation'] a[href*='/c/']",
    "a[href*='/c/']",
  ],
  messages: [
    "article[data-testid*='conversation-turn']",
    "div[data-message-author-role]",
    "div.text-base",
  ],
  userTurns: "[data-message-author-role='user']",
  /** CSS only: they run inside the page. The buttons are also found by their text. */
  thinkingToggle: [
    "button[data-testid='composer-think-button']",
    "button[aria-label*='reason' i]",
    "button[aria-label*='think' i]",
    "button[aria-label*='pensar' i]",
    "button[aria-label*='razon' i]",
  ],
};
