# Guía de comandos de voz de EV

EV se activa con **"Oye EV"** (se pronuncia *Ivi*; también "Hola EV", "Hey EV" o "Despierta").
Después de responder, EV sigue escuchando **15 segundos** sin que tengas que repetir "Oye EV".
Fuera de ese tiempo, "abre…" y "busca…" necesitan la palabra de activación. Solo las frases de música completas ("pausa la música", "siguiente canción") funcionan siempre.

En la ventana, **Ctrl+K** abre las frases más usadas.

| Dónde corre cada cosa | Detalle |
|---|---|
| **Brave** (perfil propio de EV, o el tuyo si lo activas) | YouTube, Spotify (reproductor web), Gemini y ChatGPT |
| **Tu PC** | Archivos y carpetas (índice de Windows Search), volumen, aplicaciones |
| **Voz local** | Vosk (escucha continua) + Whisper en tu GPU (precisión) + Piper (voz de EV) |

---

## 1. General

| Di… | Qué hace |
|---|---|
| "Oye EV" | Activa a EV |
| "Soy Alex" / "Soy Sam" (los nombres de tus perfiles) | Cambia de perfil (memoria y preferencias separadas) |
| "¿Qué perfil está activo?" | Dice quién está usando EV |
| "Ponte en pausa" / "Descansa" / "Duérmete" | EV deja de escuchar órdenes hasta "Oye EV" o "Despierta" |
| "Despierta" / "Oye EV" | Sale de la pausa |
| "Para" / "Silencio" / "Cállate" | EV deja de hablar |
| "Cancela" | Detiene la tarea en curso o descarta la pregunta pendiente |
| "¿Estás ahí?" | Confirma que sigue procesando |
| "Hasta luego, EV" / "EV, ciérrate" | Cierra EV (un "adiós" suelto no) |
| "¿Qué hora es?" / "¿Qué día es hoy?" | Hora y fecha (zona horaria de `config/local.json` o la del sistema) |

## 2. Música — Spotify por defecto, YouTube cuando lo pidas

| Di… | Qué hace |
|---|---|
| "Pon mi playlist" | Tu playlist de Spotify (modo por defecto: aleatorio) |
| "Pon mi playlist en aleatorio" | Activa aleatorio y empieza en una canción al azar |
| "Pon mi playlist en orden" / "…lineal" / "…desde el principio" | Quita el aleatorio y empieza por la canción 1 |
| "Pon *Ojitos Lindos*" / "Reproduce *Tusa*" | Busca y reproduce en Spotify; si no está, la pone en YouTube |
| "Pon *X* en Spotify" / "Busca la canción *X* en Spotify" | Spotify explícito |
| "Pon *X* en YouTube" / "Pon el video de *X*" | YouTube explícito |
| "Pon música de *Bad Bunny*" / "Pon otra canción de *Bad Bunny*" | Busca al artista |
| "Pausa la música" / "Pon pausa" | Pausa lo que esté sonando (Spotify o YouTube) |
| "Reanuda la música" / "Dale play" / "Continúa" | Reanuda |
| "Siguiente canción" / "Siguiente" / "Salta esta canción" / "Otra canción" | Siguiente |
| "Canción anterior" / "Pon la anterior" | Anterior |
| "Activa el aleatorio" / "Quita el aleatorio" / "Ponla en orden" | Cambia el aleatorio de Spotify |
| "¿Qué canción está sonando?" / "¿Cómo se llama esta canción?" | Título y artista |
| "Abre Spotify" | Abre tu playlist sin reproducir |
| "Abre YouTube" | Abre YouTube y lee tus recomendados |
| "Pon el primero" / "El segundo" / "El mix" | Elige un recomendado de YouTube |
| "Ve al inicio de YouTube" | Vuelve a los recomendados |

La playlist se configura en `config/local.json` → `music.playlists.<usuario>`; la plataforma por defecto en `music.defaultPlatform`.

## 3. Inteligencia artificial en Brave (Gemini y ChatGPT)

| Di… | Qué hace |
|---|---|
| "Abre Gemini" | Abre Gemini en tu cuenta configurada (`geminiAccounts` en `config/local.json`) |
| "Abre ChatGPT" | Abre ChatGPT (avisa si no hay sesión iniciada) |
| "Escribe en ChatGPT: *texto*" / "Escribe en Gemini: *texto*" | Escribe el prompt sin enviarlo (modo redacción) |
| "Agrega que *…*" | Añade texto al borrador |
| "Reemplaza *X* por *Y*" / "Borra las últimas *3* palabras" / "Borra todo y pon *…*" | Edita el borrador |
| "Muéstrame el prompt" | Lee el borrador |
| "Envíalo" / "Mándalo" / "Sí" | Envía el prompt |
| "Cancela el borrador" | Descarta el borrador |
| "Ayúdame con un prompt para Gemini" | EV te propone un prompt con el LLM local |
| "Nuevo chat en Gemini" / "Nuevo chat en ChatGPT" | Conversación nueva |
| "Busca la conversación sobre *tema* en ChatGPT" | Encuentra un chat anterior |
| "Léeme el último mensaje" / "¿De qué trata esta conversación?" | Lee la respuesta |
| "Pega el archivo *notas.txt* en ChatGPT y dile que *lo resuma*" | Adjunta el archivo, después de confirmar cuál y a dónde |
| "Reinicia Brave" | Reabre Brave en modo EV (cierre ordenado, restaura pestañas) |

## 4. Archivos y carpetas

| Di… | Qué hace |
|---|---|
| "Busca el archivo *segundo parcial*" | Busca en todo tu perfil (índice de Windows, ~1 s) |
| "Busca el PDF *de Juan* en Descargas" | Filtra por tipo (pdf, word, excel, powerpoint, imagen, video, audio) y carpeta |
| "Ábrelo" / "Sí" / "Abre el segundo" | Abre un resultado con su aplicación (válido 3 minutos tras la búsqueda) |
| "Muéstralo en el explorador" / "Abre la carpeta donde está" | Abre el Explorador con el archivo seleccionado |
| "Abre la carpeta Descargas" / "Abre mis documentos" / "Abre el escritorio" | Abre carpetas del usuario (también imágenes, música, videos, proyecto o una carpeta por nombre) |
| "¿Qué archivos hay en Documentos?" | Resumen hablado de la carpeta |
| "¿Qué opciones hay para abrirlo?" | Con qué programa se puede abrir |
| "Crea un archivo llamado *notas.txt*" | Lo crea en Documentos. Nunca reemplaza uno que ya existe |
| "Copia *notas.txt* a *Documentos*" | Copia |
| "Elimina *notas.txt*" | Pregunta y lo manda a la Papelera de reciclaje. No borra carpetas |

## 5. Web

| Di… | Qué hace |
|---|---|
| "Busca información sobre *React*" / "Investiga *X*" | Investigación web con fuentes |
| "Busca *X* en Google" | Abre la búsqueda en Brave |
| "Abre GitHub" / "Abre WhatsApp" | Abre el sitio |
| "Entra a https://…" | Abre la dirección |
| "Resume https://…" | Lee la página y la explica |

## 6. Sistema

| Di… | Qué hace |
|---|---|
| "Sube el volumen al 60%" / "Baja el volumen" / "Silencia" | Volumen de Windows |
| "Abre Visual Studio Code" / "Abre el bloc de notas" | Abre cualquier aplicación del menú Inicio, después de preguntar. Nunca consolas ni el editor del registro |
| "¿Cómo está la PC?" | Batería, procesador, memoria y disco |
| "Pon el volumen al 20 y abre Word" | Dos órdenes en una frase |

## 7. Recordatorios, notas y clima

| Di… | Qué hace |
|---|---|
| "Recuérdame *sacar la ropa* en 20 minutos" / "…mañana a las 9" | Te avisa una vez, a esa hora |
| "¿Qué recordatorios tengo?" / "Borra el recordatorio de *la ropa*" | Consulta y borra |
| "Anota *comprar pan*" / "Anota para los dos: *…*" | Nota privada o compartida |
| "¿Qué notas tengo?" / "Busca en mis notas *pan*" | Consulta |
| "¿Qué tiempo hace en *Madrid*?" / "¿Va a llover mañana?" | Clima de Open-Meteo, sin clave |

Si el recordatorio es de otra persona, EV espera a que esa persona esté activa para decirlo.

## 8. Mensajes

| Di… | Qué hace |
|---|---|
| "Escribe a *Juan* por WhatsApp: *ya llegué*" | Deja el mensaje escrito en WhatsApp Web, sin enviarlo |
| "Envía el mensaje" / "Sí, envíalo" | Lo envía, solo después de tu sí |

Solo WhatsApp por ahora.

## 9. Memoria (separada por usuario)

| Di… | Qué hace |
|---|---|
| "Recuerda que *prefiero respuestas cortas*" | Memoria privada del usuario activo |
| "Recuerda esto para los dos: *…*" | Memoria compartida |
| "¿Qué recuerdas de mí?" | Lista tus recuerdos |
| "Olvida eso" / "Olvida lo de *tema*" | Borra ese recuerdo |
| "Borra toda mi memoria" | Borra los tuyos, después de confirmar. Los compartidos quedan |

## 10. Desarrollo

| Di… | Qué hace |
|---|---|
| "Estado de git" / "¿Qué ramas hay?" / "Cambia a la rama *X*" | Git en el proyecto |
| "Sugiere un commit" / "Haz commit con el mensaje *…*" | Commits asistidos |
| "Abre *proyecto* en Antigravity" / "¿Qué respondió Antigravity?" | Google Antigravity IDE |
| "Escribe en Antigravity: *…*" | Dicta una instrucción (se copia al portapapeles) |

---

## Calibrar el reconocimiento de voz

1. **Whisper** (GPU local) corrige casi todo lo que Vosk entiende mal. Si EV no lo arranca, revisa `VOICE_SETUP.md`.
2. **Correcciones propias:** si EV confunde siempre una palabra, agrégala a `config/voice-corrections.json`:
   ```json
   { "de": "\\bdesfaraz\\b", "a": "descargas", "nota": "Carpeta Descargas" }
   ```
   EV recarga el archivo al guardarlo (no hace falta reiniciar).
3. **Ver qué oyó cada motor:** pon `EV_DEBUG_VOICE=true` en `.env` y la consola mostrará `Vosk: "…" | Whisper: "…" (ms)`.
