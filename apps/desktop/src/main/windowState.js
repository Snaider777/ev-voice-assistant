"use strict";
// What the window remembers between sessions: size, position, theme, "always on top" and the global shortcut.

const fs = require("fs");
const path = require("path");

const SIZES = Object.freeze({
  compact: Object.freeze({ width: 380, height: 420 }),
  expanded: Object.freeze({ width: 420, height: 720 }),
});
const MIN_EXPANDED = Object.freeze({ width: 360, height: 520 });
const MAX_FILE_BYTES = 16 * 1024;
const DEFAULTS = Object.freeze({ mode: "compact", pinned: true, theme: "dark", shortcut: true, x: null, y: null, expanded: SIZES.expanded });

const int = (v) => (Number.isFinite(v) ? Math.round(v) : null);
const clamp = (v, min, max) => Math.max(min, Math.min(v, Math.max(min, max)));

function cleanState(raw) {
  const r = raw && typeof raw === "object" ? raw : {};
  const size = r.expanded && typeof r.expanded === "object" ? r.expanded : {};
  return {
    mode: r.mode === "expanded" ? "expanded" : "compact",
    pinned: r.pinned !== false,
    theme: r.theme === "light" ? "light" : "dark",
    shortcut: r.shortcut !== false,
    x: int(r.x),
    y: int(r.y),
    expanded: {
      width: Math.max(MIN_EXPANDED.width, int(size.width) ?? SIZES.expanded.width),
      height: Math.max(MIN_EXPANDED.height, int(size.height) ?? SIZES.expanded.height),
    },
  };
}

function loadState(file) {
  try {
    if (fs.statSync(file).size > MAX_FILE_BYTES) return cleanState(DEFAULTS);
    return cleanState(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch {
    return cleanState(DEFAULTS);
  }
}

function saveState(file, state) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(cleanState(state)));
    return true;
  } catch {
    return false; // Only the remembered position is lost
  }
}

/** Size for a mode, moved so that the whole window stays inside the screen. */
function fitBounds(state, position, area) {
  const size = state.mode === "expanded" ? state.expanded : SIZES.compact;
  const width = Math.min(size.width, area.width);
  const height = Math.min(size.height, area.height);
  return {
    x: clamp(position.x, area.x, area.x + area.width - width),
    y: clamp(position.y, area.y, area.y + area.height - height),
    width,
    height,
  };
}

/** Where a window grows from: the screen edges it is nearest to, so it does not wander when it changes size. */
function anchor(bounds, state, area) {
  const size = state.mode === "expanded" ? state.expanded : SIZES.compact;
  const right = bounds.x + bounds.width / 2 > area.x + area.width / 2;
  const bottom = bounds.y + bounds.height / 2 > area.y + area.height / 2;
  return {
    x: right ? bounds.x + bounds.width - size.width : bounds.x,
    y: bottom ? bounds.y + bounds.height - size.height : bounds.y,
  };
}

module.exports = { anchor, SIZES, MIN_EXPANDED, cleanState, loadState, saveState, fitBounds };
