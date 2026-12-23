/**
 * Robust semantic selectors for Google Gemini (https://gemini.google.com)
 * Ordered by stability: role/aria > semantic tags > structural fallbacks
 */
export const GeminiSelectors = {
  composer: [
    "rich-textarea div[contenteditable='true']",
    "rich-textarea .ql-editor",
    "div[contenteditable='true'][role='textbox']",
    "div[contenteditable='true'][aria-label*='prompt']",
    "div[contenteditable='true'][aria-label*='Introduce']",
    "div[contenteditable='true']",
    "textarea[aria-label*='prompt']",
    "div[role='textbox']",
  ],
  sendButton: [
    "button[aria-label*='Enviar']",
    "button[aria-label*='Send prompt']",
    "button[aria-label*='Send message']",
    "button[aria-label*='Send']",
    "button.send-button",
    "button[mat-icon-button][aria-label*='prompt']",
  ],
  fileInput: [
    "input[type='file']",
    "input[accept*='*']",
  ],
  attachButton: [
    "button[aria-label*='Añadir']",
    "button[aria-label*='Add']",
    "button[aria-label*='Upload']",
    "button[aria-label*='Subir']",
    "button[aria-label*='archivo']",
  ],
  stopButton: [
    "button[aria-label*='Detener']",
    "button[aria-label*='Stop']",
  ],
  newChatButton: [
    "button[aria-label*='Nuevo chat']",
    "button[aria-label*='New chat']",
    "a[aria-label*='Nuevo chat']",
    "a[aria-label*='New chat']",
    "a[href*='/app']",
  ],
  conversationLinks: [
    "div.conversation-container a[href*='/app/']",
    "nav a[href*='/app/']",
    "a.conversation[href*='/app/']",
    "a[href*='/app/']",
  ],
  modelPicker: [
    "button[aria-label*='modelo']",
    "button[aria-label*='model']",
    "button[aria-label*='Gemini']",
    "button[aria-haspopup='menu']",
    ".model-picker-trigger",
  ],
  accountAvatar: [
    "a[aria-label*='Google Account']",
    "button[aria-label*='Google Account']",
    "a[aria-label*='Cuenta de Google']",
    "button[aria-label*='Cuenta de Google']",
    "img.gb_A",
    "a.gb_A",
  ],
  userTurns: "user-query",
  messages: [
    "user-query, model-response",
    "div.query-content, div.response-content",
    "div.model-response-text",
    "message-content",
  ],
};
