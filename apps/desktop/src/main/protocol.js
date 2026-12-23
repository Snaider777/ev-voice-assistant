"use strict";
// ev://app/ serves the interface. Chromium blocks ES modules from file:, and a scheme of our own also lets the CSP
// stay at 'self' and keeps the page away from every other file of the disk.

const fs = require("fs");
const path = require("path");

const SCHEME = "ev";
const HOST = "app";
const ORIGIN = `${SCHEME}://${HOST}`;
const PRIVILEGES = Object.freeze({ standard: true, secure: true });
const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const MIME = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
});
const PUBLIC_FOLDERS = ["src/renderer/", "src/avatar/", "src/styles/", "vendor/", "assets/"];

/** Path inside the app for an address, or null when it is not public. Does not touch the disk. */
function resolveAppFile(address, root) {
  let pathname;
  try {
    const url = new URL(address);
    if (url.protocol !== `${SCHEME}:` || url.host !== HOST) return null;
    pathname = decodeURIComponent(url.pathname).slice(1);
  } catch {
    return null;
  }
  // ":" would reach drives and NTFS streams; "\" is another separator on Windows
  if (/[\\:\0]/.test(pathname) || pathname.split("/").includes("..")) return null;
  const relative = pathname === "" ? "index.html" : pathname;
  if (relative !== "index.html" && !PUBLIC_FOLDERS.some((folder) => relative.startsWith(folder))) return null;
  if (!MIME[path.extname(relative).toLowerCase()]) return null;
  return path.join(root, relative);
}

/** Reads the file only if its real location (links resolved) is still inside the app. */
async function readAppFile(address, root) {
  const file = resolveAppFile(address, root);
  if (!file) return null;
  try {
    const [realRoot, realFile] = await Promise.all([fs.promises.realpath(root), fs.promises.realpath(file)]);
    if (!realFile.startsWith(realRoot + path.sep)) return null;
    return { body: await fs.promises.readFile(realFile), type: MIME[path.extname(file).toLowerCase()] };
  } catch {
    return null;
  }
}

/** Before app "ready". */
function registerScheme(protocol) {
  protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: PRIVILEGES }]);
}

/** After app "ready". */
function handleScheme(protocol, root) {
  protocol.handle(SCHEME, async (request) => {
    const file = request.method === "GET" ? await readAppFile(request.url, root) : null;
    if (!file) return new Response("No encontrado", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
    return new Response(file.body, {
      headers: { "content-type": file.type, "content-security-policy": CSP, "x-content-type-options": "nosniff", "cache-control": "no-cache" },
    });
  });
}

const isAppUrl = (value) => typeof value === "string" && value.startsWith(`${ORIGIN}/`);

module.exports = { ORIGIN, CSP, resolveAppFile, readAppFile, registerScheme, handleScheme, isAppUrl };
