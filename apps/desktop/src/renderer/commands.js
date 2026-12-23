// Sentences for the command palette. "<…>" is a gap the user fills in; without gaps the sentence is sent at once,
// except when `review` asks to read it first. With `example` the gaps already hold a value that works.

export const COMMAND_GROUPS = Object.freeze([
  {
    title: "Para empezar",
    items: [
      { text: "¿Qué puedes hacer?" },
      { text: "¿Qué hora es?" },
      { text: "¿Qué temperatura hace en <ciudad>?" },
      { text: "Busca información sobre <tema>" },
    ],
  },
  {
    title: "Memoria, notas y recordatorios",
    items: [
      { text: "Recuerda que <dato>" },
      { text: "Recuerda esto para los dos: <dato>" },
      { text: "¿Qué recuerdas de mí?" },
      { text: "Avísame en <20 minutos> que <descanse la vista>", example: true },
      { text: "Anota: <texto>" },
      { text: "Borra toda mi memoria", review: true },
    ],
  },
  {
    title: "Música",
    items: [
      { text: "Pon mi playlist en aleatorio" },
      { text: "Pon mi playlist en orden" },
      { text: "Pon <canción>" },
      { text: "Pon <canción> en YouTube" },
      { text: "Pausa la música" },
      { text: "Reanuda la música" },
      { text: "Siguiente canción" },
      { text: "¿Qué está sonando?" },
    ],
  },
  {
    title: "Archivos",
    items: [
      { text: "Busca el archivo <nombre>" },
      { text: "Busca el PDF <nombre> en Descargas" },
      { text: "Abre la carpeta Descargas" },
      { text: "¿Qué archivos hay en Documentos?" },
    ],
  },
  {
    title: "Navegador e inteligencia artificial",
    items: [
      { text: "Abre GitHub" },
      { text: "Abre WhatsApp" },
      { text: "Abre Gemini" },
      { text: "Abre ChatGPT" },
      { text: "Escribe en ChatGPT: <texto>" },
      { text: "Entra a <dirección web>" },
    ],
  },
  {
    title: "Este equipo",
    items: [{ text: "Pon el volumen al <30>%", example: true }, { text: "Abre Visual Studio Code" }, { text: "Abre el bloc de notas" }],
  },
  {
    title: "Desarrollo",
    items: [{ text: "Estado de git" }, { text: "¿Qué ramas hay?" }, { text: "Abre <proyecto> en Antigravity" }],
  },
]);
