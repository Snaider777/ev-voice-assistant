// The character on the stage. A still image shows first; the 3D version fades in when it is ready, and the image stays
// when WebGL is not available.
import { byId } from "./dom.js";

const WAVE_EVERY_MS = 1500;

export function createAvatarView({ onClick }) {
  const button = byId("avatarBtn");
  const canvas = byId("avatarCanvas");
  const image = byId("avatarImg");
  let stage = null;
  let state = "paused";
  let lastWave = 0;

  function trigger(gesture) {
    // Greeting and profile change often come together
    if (gesture === "wave") {
      if (Date.now() - lastWave < WAVE_EVERY_MS) return;
      lastWave = Date.now();
    }
    stage?.trigger(gesture);
  }

  button.addEventListener("click", () => {
    trigger("eat");
    onClick?.();
  });

  return {
    trigger,
    setState(next) {
      state = next;
      stage?.setState(next);
    },
    async mount({ still, modulePath }) {
      if (still) image.src = still;
      try {
        const { mountAvatar } = await import("../avatar/stage.js");
        stage = await mountAvatar(canvas, { modulePath });
        stage.setState(state);
        requestAnimationFrame(() => button.classList.add("is-live"));
        if (state !== "paused") trigger("wave");
        return stage;
      } catch (err) {
        console.warn("[EV] 3D avatar not available, keeping the image:", err?.message ?? err);
        return null;
      }
    },
  };
}
