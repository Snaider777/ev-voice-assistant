import { describe, it, expect } from "vitest";
import { parseFileQuery, type ParsedFileQuery } from "../../src/tools/filesystem/queryParser.js";

type Expected = Partial<ParsedFileQuery> & { terms: string[]; extensions: string[] };

const IMAGES = [".png", ".jpg", ".jpeg", ".webp", ".heic", ".gif"];
const AUDIO = [".mp3", ".wav", ".m4a", ".ogg", ".flac"];
const VIDEO = [".mp4", ".mkv", ".mov", ".avi", ".webm"];

describe("parseFileQuery — Spanish spoken file queries", () => {
  const cases: Array<[string, Expected]> = [
    [
      "EV, busca el pdf del segundo parcial en mis descargas",
      { terms: ["segundo", "parcial"], extensions: [".pdf"], folderAlias: "descargas" },
    ],
    ["segundo parcial punto pdf", { terms: ["segundo", "parcial"], extensions: [".pdf"] }],
    ["segundo parcial pdf", { terms: ["segundo", "parcial"], extensions: [".pdf"] }],
    ["segundo parcial quimica", { terms: ["segundo", "parcial", "quimica"], extensions: [] }],
    [
      "encuentra el documento de Word que se llama informe final",
      { terms: ["informe", "final"], extensions: [".docx", ".doc"] },
    ],
    [
      "busca la hoja de cálculo de presupuesto en el escritorio",
      { terms: ["presupuesto"], extensions: [".xlsx", ".xls", ".csv"], folderAlias: "escritorio" },
    ],
    ["localiza la presentación de marketing por favor", { terms: ["marketing"], extensions: [".pptx", ".ppt"] }],
    ["busca las fotos de la playa", { terms: ["playa"], extensions: IMAGES }],
    ["busca el video de la boda en videos", { terms: ["boda"], extensions: VIDEO, folderAlias: "videos" }],
    ["busca la canción de Shakira", { terms: ["shakira"], extensions: AUDIO }],
    ["busca el archivo llamado notas.txt", { terms: ["notas"], extensions: [".txt"] }],
    ["busca los pdf en descargas", { terms: [], extensions: [".pdf"], folderAlias: "descargas" }],
    ["busca package.json en el proyecto", { terms: ["package"], extensions: [".json"], folderAlias: "proyecto" }],
    ["Busca el archivo de código del servidor", { terms: ["servidor"], extensions: [".ts", ".js", ".py", ".java"] }],
    ["busca la Introducción a la Ética", { terms: ["introduccion", "etica"], extensions: [] }],
    [
      "busca en documentos el contrato de arrendamiento",
      { terms: ["contrato", "arrendamiento"], extensions: [], folderAlias: "documentos" },
    ],
    ["busca el archivo de texto de compras", { terms: ["compras"], extensions: [".txt", ".md"] }],
    ["busca las imágenes del viaje en imágenes", { terms: ["viaje"], extensions: IMAGES, folderAlias: "imagenes" }],
    ["busca el audio de la reunión en música", { terms: ["reunion"], extensions: AUDIO, folderAlias: "musica" }],
    ["busca la presentación en el proyecto", { terms: [], extensions: [".pptx", ".ppt"], folderAlias: "proyecto" }],
  ];

  it.each(cases)("%s", (spoken, expected) => {
    const parsed = parseFileQuery(spoken);
    expect(parsed.terms).toEqual(expected.terms);
    expect(parsed.extensions).toEqual(expected.extensions);
    expect(parsed.folderAlias).toBe(expected.folderAlias);
  });

  it("reads 'último' and dates as sorting and filters, not as name terms", () => {
    const now = new Date(2026, 10, 19, 15, 0); // Thursday
    expect(parseFileQuery("busca el último pdf en descargas", { now })).toMatchObject({
      terms: [],
      extensions: [".pdf"],
      folderAlias: "descargas",
      recent: true,
    });
    expect(parseFileQuery("busca el pdf que descargué ayer", { now })).toMatchObject({
      terms: [],
      extensions: [".pdf"],
      folderAlias: "descargas",
      since: new Date(2026, 10, 18),
      until: new Date(2026, 10, 19),
    });
    expect(parseFileQuery("los informes de esta semana", { now }).since).toEqual(new Date(2026, 10, 16));
    expect(parseFileQuery("ayer.mp3", { now })).toEqual({ terms: ["ayer"], extensions: [".mp3"], wantsFolder: false });
  });

  it("treats a language as a topic unless it names a file type", () => {
    expect(parseFileQuery("busca mi curso de java")).toMatchObject({ terms: ["curso", "java"], extensions: [] });
    expect(parseFileQuery("busca los archivos java del servidor")).toMatchObject({ terms: ["servidor"], extensions: [".java"] });
    expect(parseFileQuery("servidor punto java")).toMatchObject({ terms: ["servidor"], extensions: [".java"] });
  });

  it("keeps type words as names when a folder is wanted", () => {
    expect(parseFileQuery("abre la carpeta scripts")).toMatchObject({ terms: ["scripts"], extensions: [], wantsFolder: true });
    expect(parseFileQuery("Fotos viaje", { foldersOnly: true })).toMatchObject({ terms: ["fotos", "viaje"], extensions: [] });
    expect(parseFileQuery("busca las fotos de la carpeta viaje")).toMatchObject({ terms: [], folderHint: "viaje", wantsFolder: false });
  });

  it("detects folder requests ('carpeta')", () => {
    const parsed = parseFileQuery("abre la carpeta tareas de física");
    expect(parsed.wantsFolder).toBe(true);
    expect(parsed.terms).toEqual(["tareas", "fisica"]);
    expect(parseFileQuery("busca el informe").wantsFolder).toBe(false);
  });

  it("keeps a non-alias 'en la carpeta X' as a ranking hint, not a term", () => {
    const parsed = parseFileQuery("busca el informe en la carpeta tareas");
    expect(parsed.terms).toEqual(["informe"]);
    expect(parsed.folderHint).toBe("tareas");
    expect(parsed.folderAlias).toBeUndefined();
  });

  it("is accent- and case-insensitive", () => {
    expect(parseFileQuery("BUSCA LA PRESENTACIÓN DE MARKETING")).toEqual(parseFileQuery("busca la presentacion de marketing"));
  });

  it("accepts an already-clean name and literal file names", () => {
    expect(parseFileQuery("nomina").terms).toEqual(["nomina"]);
    const literal = parseFileQuery("SegundoParcial_Juan_Lopez.pdf");
    expect(literal.extensions).toEqual([".pdf"]);
    expect(literal.terms).toEqual(["segundoparcial", "juan", "lopez"]);
  });

  it("does not treat 'punto' + unknown word or version numbers as extensions", () => {
    expect(parseFileQuery("informe punto final").extensions).toEqual([]);
    expect(parseFileQuery("instalador v1.2").terms).toEqual(["instalador", "v1.2"]);
  });

  it("never throws and returns empty terms for filler-only input", () => {
    expect(parseFileQuery("")).toEqual({ terms: [], extensions: [], wantsFolder: false });
    expect(parseFileQuery("busca el archivo por favor").terms).toEqual([]);
  });
});
