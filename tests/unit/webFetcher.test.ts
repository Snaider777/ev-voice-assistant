import http from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { isLocalHostname, isPublicAddress } from "../../src/tools/web/address.js";
import { WebFetcher, WebFetchError, nodeTransport, type FetcherOptions, type TransportResponse } from "../../src/tools/web/fetcher.js";
import { decodeEntities, fragmentToText } from "../../src/tools/web/html.js";

const PUBLIC = { address: "93.184.215.14", family: 4 };
type Reply = { status?: number; headers?: Record<string, string>; body?: AsyncIterable<Uint8Array> | Uint8Array | string };

function fetcherWith(pages: Record<string, Reply>, opts: FetcherOptions = {}) {
  const visited: string[] = [];
  let closed = 0;
  const fetcher = new WebFetcher({
    resolve: async () => [PUBLIC],
    transport: async (url): Promise<TransportResponse> => {
      visited.push(url.href);
      const { status = 200, headers = { "content-type": "text/html" }, body = "" } = pages[url.href] ?? { status: 404 };
      const chunks = typeof body === "string" ? [Buffer.from(body)] : body instanceof Uint8Array ? [body] : body;
      return { status, headers, body: chunks as AsyncIterable<Uint8Array>, close: () => void closed++ };
    },
    ...opts,
  });
  return { fetcher, visited, closed: () => closed };
}
const codeOf = (p: Promise<unknown>) => p.then(() => "OK", (e) => (e instanceof WebFetchError ? e.code : `not a WebFetchError: ${e}`));

describe("address checks", () => {
  it.each([
    "127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255",
    "::1", "::", "fe80::1", "fe80::1%eth0", "fd00::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:8.8.8.8", "64:ff9b::7f00:1", "2002:7f00:1::", "2001:0:1::", "not-an-ip",
  ])("%s is not public", (ip) => expect(isPublicAddress(ip)).toBe(false));
  it.each(["8.8.8.8", "93.184.215.14", "2606:4700:4700::1111"])("%s is public", (ip) => expect(isPublicAddress(ip)).toBe(true));
  it("recognises local hostnames", () => {
    for (const h of ["localhost", "127.0.0.1", "[::1]", "nas", "pc.local"]) expect(isLocalHostname(h)).toBe(true);
    for (const h of ["api.openai.com", "8.8.8.8"]) expect(isLocalHostname(h)).toBe(false);
  });
});

describe("WebFetcher safety §53", () => {
  it.each([
    ["http://127.0.0.1/", "BLOCKED_ADDRESS"], ["http://2130706433/", "BLOCKED_ADDRESS"], ["http://[::1]/", "BLOCKED_ADDRESS"], ["http://169.254.169.254/latest", "BLOCKED_ADDRESS"],
    ["https://example.com:8080/", "BLOCKED_ADDRESS"], ["file:///C:/x.txt", "INVALID_URL"], ["data:text/html,<p>hola</p>", "INVALID_URL"],
    ["https://a:b@example.com/", "INVALID_URL"], ["nope", "INVALID_URL"],
  ])("refuses %s", async (url, code) => {
    const { fetcher, visited } = fetcherWith({});
    expect(await codeOf(fetcher.fetch(url))).toBe(code);
    expect(visited).toEqual([]);
  });

  it("refuses a public name that resolves to the home network, and uses the public address of a mixed answer", async () => {
    const used: string[] = [];
    const make = (addresses: string[]) => new WebFetcher({
      resolve: async () => addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })),
      transport: async (_u, target) => ((used.push(target.address)), { status: 200, headers: {}, body: [Buffer.from("<p>hola</p>")] as never, close() {} }),
    });
    expect(await codeOf(make(["192.168.1.1", "::1"]).fetch("https://evil.example/"))).toBe("BLOCKED_ADDRESS");
    expect(await codeOf(make(["10.0.0.1", PUBLIC.address]).fetch("https://evil.example/"))).toBe("OK");
    expect(used).toEqual([PUBLIC.address]);
  });

  it("checks every redirect, limits them and reports the final address", async () => {
    const to = (location: string): Reply => ({ status: 302, headers: { location } });
    const { fetcher, visited, closed } = fetcherWith({
      "https://a.example/": to("http://127.0.0.1/secret"),
      "https://b.example/": to("/final"),
      "https://b.example/final": { body: "<title>Final</title><p>Texto final</p>" },
      "https://loop.example/": to("https://loop.example/"),
    });
    expect(await codeOf(fetcher.fetch("https://a.example/"))).toBe("BLOCKED_ADDRESS");
    expect(visited).toEqual(["https://a.example/"]);
    expect(await fetcher.fetch("https://b.example/")).toMatchObject({ url: "https://b.example/final", title: "Final" });
    expect(await codeOf(fetcher.fetch("https://loop.example/"))).toBe("TOO_MANY_REDIRECTS");
    expect(closed()).toBe(visited.length);
  });

  it("stops at the size limit and says the page is partial", async () => {
    let sent = 0;
    async function* endless() {
      while (true) yield (sent++, Buffer.from("<p>palabra y más palabras</p>".repeat(40)));
    }
    const { fetcher } = fetcherWith({ "https://a.example/": { body: endless() } }, { maxBytes: 50_000 });
    expect((await fetcher.fetch("https://a.example/")).truncated).toBe(true);
    expect(sent).toBeLessThan(100);
  });

  it("the time limit and the cancel cover DNS and the body, not only the headers", async () => {
    async function* stuck() {
      yield Buffer.from("<p>hola");
      await new Promise(() => {});
    }
    const slowBody = fetcherWith({ "https://a.example/": { body: stuck() } }, { timeoutMs: 50 });
    expect(await codeOf(slowBody.fetcher.fetch("https://a.example/"))).toBe("TIMEOUT");
    const slowDns = fetcherWith({}, { timeoutMs: 50, resolve: () => new Promise(() => {}) });
    expect(await codeOf(slowDns.fetcher.fetch("https://a.example/"))).toBe("TIMEOUT");
    const c = new AbortController();
    const pending = codeOf(fetcherWith({ "https://a.example/": { body: stuck() } }).fetcher.fetch("https://a.example/", { signal: c.signal }));
    c.abort();
    expect(await pending).toBe("ABORTED");
  });

  it("names HTTP errors, unsupported files and missing hosts", async () => {
    const { fetcher } = fetcherWith({ "https://a.example/x.pdf": { headers: { "content-type": "application/pdf" } } });
    expect(await codeOf(fetcher.fetch("https://a.example/none"))).toBe("HTTP_ERROR");
    expect(await codeOf(fetcher.fetch("https://a.example/x.pdf"))).toBe("UNSUPPORTED_CONTENT");
    const noDns = fetcherWith({}, { resolve: async () => Promise.reject(Object.assign(new Error("x"), { code: "ENOTFOUND" })) });
    expect(await codeOf(noDns.fetcher.fetch("https://a.example/"))).toBe("HOST_NOT_FOUND");
  });

  it("the real transport connects to the checked address without a second DNS lookup, and decompresses", async () => {
    const server = http.createServer((_req, res) => res.writeHead(200, { "content-type": "text/html", "content-encoding": "gzip" }).end(gzipSync("<p>hola</p>")));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const url = new URL(`http://name-that-does-not-exist.invalid:${(server.address() as AddressInfo).port}/`);
      const res = await nodeTransport(url, { address: "127.0.0.1", family: 4 }, AbortSignal.timeout(5000));
      let body = "";
      for await (const chunk of res.body) body += Buffer.from(chunk).toString();
      res.close();
      expect(body).toBe("<p>hola</p>");
    } finally {
      server.close();
    }
  });
});

describe("page extraction", () => {
  const extract = (html: string) => new WebFetcher().extract("https://a.example/", html);

  it.each([
    ["unfinished tags", "<nav ".repeat(40_000)], ["open tags", "<div class='nav'>".repeat(40_000)], ["stray closings", "<div>".repeat(20_000) + "</span>".repeat(20_000)],
    ["empty cells", "<table><tr>" + "<td>".repeat(60_000)], ["comments", "<!--".repeat(50_000)], ["quotes", '<a href="'.repeat(40_000)], ["entities", "&amp".repeat(60_000)],
  ])("stays linear with %s", (_name, html) => {
    const start = performance.now();
    extract(html);
    expect(performance.now() - start).toBeLessThan(2000);
  });

  it("keeps the whole article: nested divs, headings, lists and tables", () => {
    const { text } = extract(`<body><header>Logo</header><nav><a href="/">Inicio</a></nav>
      <div class="post-content"><div class="fecha">12 mayo</div><h2>Precios</h2><p>Respuesta importante.</p>
      <div class="card header-card"><p>Definición importante.</p></div><ul><li>Punto uno<li>Punto dos</ul>
      <table><tr><th>Modelo</th><td>500 dólares</td></tr></table></div><footer>Derechos</footer></body>`);
    expect(text.split("\n")).toEqual(["12 mayo", "Precios", "Respuesta importante.", "Definición importante.", "Punto uno", "Punto dos", "Modelo, 500 dólares"]);
  });

  it("drops hidden text, scripts and invisible characters", () => {
    const { text } = extract(`<p>Visible</p><div style="display: none">oculto1</div><p hidden>oculto2</p><span aria-hidden="true">oculto3</span><script>"<p>oculto4</p>"</script><p>ho\u200bla</p>`);
    expect(text).toBe("Visible\nhola");
  });

  it("prefers the main content and keeps the article header", () => {
    const long = "Una frase larga del artículo. ".repeat(10).trim();
    const page = extract(`<title>T &amp; U</title><p>Otra cosa del sitio</p><article><header><h1>Titular</h1></header><p>${long}</p></article>`);
    expect(page.title).toBe("T & U");
    expect(page.text).toBe(`Titular\n${long}`);
  });

  it("decodes entities once", () => {
    expect(decodeEntities("Informaci&oacute;n &#8220;a&#241;o&#8221; &#x27;x&#x27; &Aacute; &#150; &nada; &amp;lt;b")).toBe("Información “año” 'x' Á – &nada; &lt;b");
    expect(fragmentToText("precio del <strong>d&oacute;lar</strong> &lt;hoy&gt;")).toBe("precio del dólar <hoy>");
  });

  it("respects the charset from the header, <meta> or a guess", async () => {
    const latin = Buffer.from("<p>Información del año</p>", "latin1");
    const meta = Buffer.concat([Buffer.from('<meta charset="iso-8859-1">'), latin]);
    const { fetcher } = fetcherWith({
      "https://a.example/header": { headers: { "content-type": "text/html; charset=ISO-8859-1" }, body: latin },
      "https://a.example/meta": { body: meta },
      "https://a.example/guess": { body: latin },
      "https://a.example/utf8": { body: "<p>Información del año</p>" },
    });
    for (const path of ["header", "meta", "guess", "utf8"]) expect((await fetcher.fetch(`https://a.example/${path}`)).text).toBe("Información del año");
  });
});
