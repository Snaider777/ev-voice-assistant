// Settings of the window, and what the engine says about itself. Engine options are read only: they are changed in its
// configuration files, and the panel says so instead of offering a control that does nothing.
import { byId, el, icon } from "./dom.js";

const THEMES = [["dark", "Oscuro"], ["light", "Claro"], ["system", "Como Windows"]];
const SIZES = [["100", "Normal"], ["115", "Grande"], ["130", "Muy grande"]];
const PERMISSIONS = Object.freeze({
  SAFE: "Pregunta antes de cada acción",
  NORMAL: "Pregunta antes de lo importante",
  AUTONOMOUS: "Actúa solo, salvo en lo delicado",
});

const AUTOMATIC = "Automático";

/** @param {{ onTheme: Function, onSize: Function, onPinned: Function, onShortcut: Function, onListening: Function, onClose: Function }} actions */
export function createSettingsView(actions) {
  const panel = byId("panel-settings");
  let askingClose = false;
  let shown = null;
  /** The list of microphones is open: drawing the panel again would close it. */
  let picking = false;
  const endPick = () => {
    if (!picking) return;
    picking = false;
    actions.refresh();
  };

  function choice(name, label, options, value, onChange) {
    return el("fieldset", { class: "setting choice" },
      el("legend", {}, label),
      el("div", { class: "segments" },
        ...options.map(([id, text]) =>
          el("label", { class: "segment" }, el("input", { type: "radio", name, value: id, checked: id === value, onchange: () => onChange(id) }), el("span", {}, text)),
        ),
      ),
    );
  }

  function toggle(id, label, note, on, onChange, disabled = false) {
    return el("div", { class: "setting" },
      el("div", { class: "setting-text" }, el("span", { id: `${id}-label` }, label), note && el("p", { class: "setting-note", id: `${id}-note` }, note)),
      el("button", { type: "button", id, class: "switch", role: "switch", "aria-checked": String(on), "aria-labelledby": `${id}-label`, "aria-describedby": note && `${id}-note`, disabled, onclick: () => onChange(!on) },
        el("span", { class: "switch-word" }, on ? "Sí" : "No"),
        el("span", { class: "switch-track", "aria-hidden": "true" }, el("span", { class: "switch-knob" })),
      ),
    );
  }

  const fact = (term, text, ok) => el("div", { class: "fact" }, el("dt", {}, term), el("dd", {}, ok !== undefined && icon(ok ? "check" : "alert"), el("span", {}, text)));

  const voiceFact = (voice) => (voice.loading ? fact("Voz", "Cargando la voz") : fact("Voz", voice.ready ? "Lista" : voice.reason || "No disponible", voice.ready));

  function microphoneRow({ name, choice: chosen, names, flat }) {
    const known = chosen && !names.includes(chosen) ? [...names, chosen] : names;
    const note = flat ? "No llega ningún sonido. Revisa que no esté en silencio o elige otro." : chosen && name !== chosen ? `No responde, así que uso ${name ?? "el de Windows"}.` : chosen ? "EV usa siempre este." : `Ahora uso ${name ?? "el de Windows"}. Si está mudo, cambio al que te oiga.`;
    return el("div", { class: "setting choice" },
      el("label", { for: "setMicrophone" }, "Micrófono"),
      el("select", { id: "setMicrophone", class: "select", "aria-describedby": "setMicrophone-note", onpointerdown: () => (picking = true), onkeydown: (e) => (picking = !["Escape", "Tab"].includes(e.key)), onblur: endPick,
        onchange: (e) => { actions.onMicrophone(e.target.value || null); endPick(); } },
        el("option", { value: "", selected: !chosen }, AUTOMATIC),
        ...known.map((n) => el("option", { value: n, selected: n === chosen }, n)),
      ),
      el("p", { class: "setting-note", id: "setMicrophone-note" }, note),
    );
  }

  function testRow({ active, result }, learned) {
    const outcome = !result ? "Di «Oye EV» como siempre lo dices." : result.accepted ? "Con esto EV te atiende." : result.learnable ? "Te oí, pero no reconocí mi nombre. Si dijiste «Oye EV», enséñamelo." : "Te oí, pero ahí no está mi nombre.";
    return el("div", { class: "setting choice" },
      el("div", { class: "setting-head" },
        el("span", {}, "Prueba de voz"),
        el("button", { type: "button", id: "setTest", class: "btn small", onclick: () => actions.onVoiceTest(!active) }, active ? "Terminar" : "Probar"),
      ),
      !active && el("p", { class: "setting-note" }, "Muestra lo que EV entiende, sin hacer nada con ello."),
      active && el("div", { class: "voice-test" },
        el("span", { class: "mic-level wide", "aria-hidden": "true" }, el("i"), el("i"), el("i"), el("i")),
        el("div", {}, result && el("p", { class: "voice-heard" }, icon(result.accepted ? "check" : "alert"), el("span", {}, `«${result.text}»`)), el("p", { class: "setting-note" }, outcome)),
        result?.learnable && el("button", { type: "button", id: "setLearn", class: "btn small", onclick: actions.onLearnCall }, "Así digo «Oye EV»"),
      ),
      learned > 0 && el("button", { type: "button", id: "setForget", class: "link-btn", onclick: actions.onForgetCalls }, learned === 1 ? "Olvidar la forma que aprendí" : `Olvidar las ${learned} formas que aprendí`),
    );
  }

  function closeRow(online) {
    if (!askingClose) {
      return el("button", { type: "button", id: "setClose", class: "btn", disabled: !online, onclick: () => { askingClose = true; actions.refresh(); byId("setKeep")?.focus(); } }, "Cerrar EV");
    }
    return el("div", { class: "item-ask", role: "group", "aria-label": "¿Cierro EV?" },
      el("span", {}, "¿Cierro EV? Dejará de escuchar y de avisarte."),
      el("button", { type: "button", id: "setKeep", class: "btn small", onclick: () => { askingClose = false; actions.refresh(); byId("setClose")?.focus(); } }, "Dejarlo abierto"),
      el("button", { type: "button", id: "setCloseNow", class: "btn small danger", onclick: () => { askingClose = false; actions.onClose(); } }, "Cerrar EV"),
    );
  }

  function render(view) {
    // The engine repeats its state every 5 s, and a rebuild would take the focus and the click in progress
    const key = JSON.stringify([view, askingClose]);
    if (key === shown || picking) return;
    shown = key;
    const { prefs, shortcut, engine, online, listening, voiceTest, profileName } = view;
    const focused = panel.contains(document.activeElement) ? document.activeElement : null;
    const scrollTop = panel.firstElementChild?.scrollTop ?? 0;
    const shortcutNote = !shortcut
      ? "No está disponible en esta ventana."
      : shortcut.enabled && !shortcut.works
        ? `Otro programa ya usa ${shortcut.label}, así que no funciona.`
        : `${shortcut.label} muestra u oculta EV. Apágalo si escribes el símbolo € con AltGr + E.`;
    const facts = !online
      ? [el("p", { class: "setting-note" }, "Abre EV para ver su estado.")]
      : [
          el("dl", { class: "facts" },
            fact("Perfil", profileName ?? "Nadie todavía"),
            engine && fact("Permisos", PERMISSIONS[engine.permissionsMode] ?? "Se verán al elegir un perfil"),
            engine && fact("Modelo", engine.llm.ready ? `${engine.llm.model} listo` : `${engine.llm.model} no responde`, engine.llm.ready),
            engine && voiceFact(engine.voice),
          ),
          el("p", { class: "setting-note" }, "La voz, el modelo y los permisos se cambian en config/local.json y .env, dentro de la carpeta de EV."),
        ];
    panel.replaceChildren(
      el("div", { class: "scroll settings", id: "setScroll", tabindex: "0", role: "region", "aria-label": "Ajustes" },
        el("h2", {}, "Ventana"),
        choice("theme", "Tema", THEMES, prefs.theme, actions.onTheme),
        choice("size", "Tamaño del texto", SIZES, prefs.size, actions.onSize),
        toggle("setPinned", "Siempre visible", "EV queda por encima de las demás ventanas.", prefs.pinned, actions.onPinned),
        toggle("setShortcut", "Atajo de teclado", shortcutNote, Boolean(shortcut?.enabled), actions.onShortcut, !shortcut),
        el("h2", {}, "EV"),
        toggle("setListening", "Escuchar «Oye EV»", engine?.voice.loading ? "La voz se está cargando. Mientras tanto puedes escribirle." : engine && !engine.voice.ready ? "La voz no está disponible ahora." : "Si lo apagas, puedes seguir escribiéndole.", listening, actions.onListening, !online || !engine?.voice.ready),
        online && engine?.voice.microphone && microphoneRow(engine.voice.microphone),
        online && engine?.voice.ready && testRow(voiceTest, engine.voice.learnedCalls ?? 0),
        ...facts,
        closeRow(online),
      ),
    );
    panel.firstElementChild.scrollTop = scrollTop;
    // Rebuilding must not lose the keyboard position
    if (focused?.id) (byId(focused.id) ?? byId("setTest"))?.focus();
    else if (focused?.name) panel.querySelector(`input[name="${focused.name}"]:checked`)?.focus();
  }

  return { render };
}
