// What EV has been doing for the active profile since the window opened. Nothing is stored.
import { byId, clock, el, icon } from "./dom.js";

const KINDS = Object.freeze({ work: "gear", done: "check", error: "alert" });

export function createActivityView({ onExample }) {
  const panel = byId("panel-activity");
  return {
    render(entries) {
      if (entries.length === 0) {
        panel.replaceChildren(
          el("div", { class: "empty" },
            el("p", {}, "Aquí verás lo que EV va haciendo: búsquedas, archivos, música y avisos."),
            el("button", { type: "button", class: "example", onclick: () => onExample("Abre la carpeta Descargas") }, "Prueba: «abre la carpeta Descargas»"),
          ),
        );
        return;
      }
      panel.replaceChildren(
        el("div", { class: "scroll", tabindex: "0", role: "region", "aria-label": "Actividad" },
          el("ol", { class: "timeline" },
            ...entries.map((e) => el("li", { class: `event ${e.kind}` }, icon(KINDS[e.kind] ?? "gear"), el("span", {}, e.text), el("time", {}, clock(e.at)))),
          ),
        ),
      );
    },
  };
}
