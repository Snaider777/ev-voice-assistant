// 3D avatar stage. Owns the renderer, camera, lights and frame loop; the character itself is a module that exports
// `createAvatar({ THREE, scene, camera, renderer, reducedMotion })` and returns { setState, setLevel, trigger, look, update, dispose }.
// The repository ships the orb (orb.js). A personal character can live in assets/local/avatar3d.js (ignored by git).
import * as THREE from "../../vendor/three/three.module.min.js";

const MAX_PIXEL_RATIO = 2;
const MAX_DELTA_S = 0.1;
const REDUCED_FPS_INTERVAL_MS = 125;

function addLights(scene) {
  scene.add(new THREE.HemisphereLight(0xdfeaff, 0x1a1526, 1.5));
  const key = new THREE.DirectionalLight(0xfff1e0, 2.6);
  key.position.set(2.5, 4, 5);
  const rimCyan = new THREE.DirectionalLight(0x5fe3ff, 2.4);
  rimCyan.position.set(-4, 2.5, -3);
  const rimViolet = new THREE.DirectionalLight(0x9a8bff, 2);
  rimViolet.position.set(4, 1, -3.5);
  scene.add(key, rimCyan, rimViolet);
}

async function loadFactory(modulePath) {
  if (modulePath) {
    try {
      return (await import(modulePath)).createAvatar;
    } catch (err) {
      console.warn("[EV] personal avatar failed to load, using the orb:", err);
    }
  }
  return (await import("./orb.js")).createAvatar;
}

/**
 * Mounts the avatar on a canvas. Resolves to a controller, or rejects when WebGL is not available
 * (the caller keeps the static image in that case).
 */
export async function mountAvatar(canvas, { modulePath = null } = {}) {
  const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
  const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: "low-power" });
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.1;

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(28, 1, 0.1, 60);
  camera.position.set(0, 0, 8);
  addLights(scene);

  const createAvatar = await loadFactory(modulePath);
  const avatar = createAvatar({ THREE, scene, camera, renderer, reducedMotion: motionQuery.matches });
  // Characters cut off by the lower edge (a bust) fade out instead of ending in a hard line.
  if (avatar.fadeBottom) canvas.style.maskImage = "linear-gradient(to bottom, #000 84%, transparent)";

  function resize() {
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (width === 0 || height === 0) return;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO));
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
  }

  let last = performance.now();
  let elapsed = 0;
  function frame(now) {
    if (motionQuery.matches && now - last < REDUCED_FPS_INTERVAL_MS) return;
    const dt = Math.min((now - last) / 1000, MAX_DELTA_S);
    last = now;
    elapsed += dt;
    avatar.update(elapsed, dt);
    renderer.render(scene, camera);
  }
  const start = () => {
    last = performance.now();
    renderer.setAnimationLoop(frame);
  };
  const onVisibility = () => (document.hidden ? renderer.setAnimationLoop(null) : start());

  const observer = new ResizeObserver(resize);
  observer.observe(canvas);
  document.addEventListener("visibilitychange", onVisibility);
  const onPointer = (e) => {
    const r = canvas.getBoundingClientRect();
    const x = (e.clientX - (r.left + r.width / 2)) / window.innerWidth;
    const y = (e.clientY - (r.top + r.height / 2)) / window.innerHeight;
    avatar.look?.(Math.max(-1, Math.min(1, x * 2)), Math.max(-1, Math.min(1, -y * 2)));
  };
  window.addEventListener("pointermove", onPointer, { passive: true });
  resize();
  onVisibility();

  return {
    /** idle | listening | processing | executing | speaking | paused */
    setState: (state) => avatar.setState(state),
    /** One-off gestures: "wave" | "celebrate" | "eat" | "alert". */
    trigger: (name) => avatar.trigger?.(name),
    /** Deterministic stepping for screenshots and tests. */
    step(seconds, fps = 60) {
      renderer.setAnimationLoop(null);
      for (let i = 0; i < seconds * fps; i++) avatar.update((elapsed += 1 / fps), 1 / fps);
      renderer.render(scene, camera);
    },
    dispose() {
      renderer.setAnimationLoop(null);
      observer.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pointermove", onPointer);
      avatar.dispose?.();
      renderer.dispose();
    },
  };
}
