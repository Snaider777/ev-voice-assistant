# Guía de comandos de voz de EV

EV se activa con **"Oye EV"** (se pronuncia *Ivi*; también "Hola EV", "Hey EV" o "Despierta").
Después de responder, EV sigue escuchando **20 segundos** sin que tengas que repetir "Oye EV".
Las órdenes de acción (pon, abre, busca, pausa, siguiente…) funcionan incluso sin la palabra de activación.

Esta misma lista aparece en la pestaña **Comandos** de la ventana de EV (modo expandido).

| Dónde corre cada cosa | Detalle |
|---|---|
| **Brave** (tu perfil normal) | YouTube, Spotify (reproductor web), Gemini y ChatGPT |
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
| "Para" / "Silencio" / "Cállate" | Interrumpe a EV mientras habla |
| "¿Estás ahí?" | Confirma que sigue procesando |
| "Hasta luego, EV" / "EV, ciérrate" | Cierra EV |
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

La playlist se configura en `config/default.json` → `music.playlists.<usuario>`; la plataforma por defecto en `music.defaultPlatform`.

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
| "Pega el archivo *notas.txt* en ChatGPT y dile que *lo resuma*" | Adjunta o pega un archivo |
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
| "Copia *notas.txt* a *Documentos*" | Copia |
| "Elimina *notas.txt*" | Pide confirmación explícita ("sí, elimínalo") antes de borrar |

## 5. Web

| Di… | Qué hace |
|---|---|
| "Busca información sobre *React*" / "Investiga *X*" | Investigación web con fuentes |
| "Busca *X* en Google" | Abre la búsqueda en Brave |
| "Abre GitHub" / "Abre WhatsApp" | Abre el sitio |
| "Entra a https://…" | Abre la dirección |

## 6. Sistema

| Di… | Qué hace |
|---|---|
| "Sube el volumen al 60%" / "Baja el volumen a treinta por ciento" | Volumen del sistema (y de YouTube) |
| "Abre Visual Studio Code" / "Abre el bloc de notas" | Abre aplicaciones permitidas (pide confirmación) |

## 7. Memoria (separada por usuario)

| Di… | Qué hace |
|---|---|
| "Recuerda que *prefiero respuestas cortas*" | Memoria privada del usuario activo |
| "Recuerda esto para los dos: *…*" | Memoria compartida |
| "¿Qué recuerdas de mí?" | Lista tus recuerdos |
| "Olvida eso" / "Borra toda mi memoria" | Borra |

## 8. Desarrollo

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
