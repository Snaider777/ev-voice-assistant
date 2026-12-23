import { describe, it, expect } from "vitest";
import { createWeatherTool, describeWeatherCode, type WeatherDeps } from "../../src/tools/weather/index.js";

const PLACES = {
  results: [
    { name: "Cartago", latitude: 4.7, longitude: -75.9, country: "Colombia", country_code: "CO", admin1: "Valle del Cauca" },
    { name: "Cartago", latitude: 9.86, longitude: -83.92, country: "Costa Rica", country_code: "CR", admin1: "Provincia de Cartago" },
  ],
};
const days = <T>(value: T, second: T): T[] => [value, second, value, value, value, value, value];
const FORECAST = {
  current: { temperature_2m: 21.4, apparent_temperature: 24.2, relative_humidity_2m: 80, weather_code: 61, wind_speed_10m: 9.6 },
  daily: {
    time: ["2026-12-22", "2026-12-23", "2026-12-24", "2026-12-25", "2026-12-26", "2026-12-27", "2026-12-28"],
    weather_code: days(61, 0),
    temperature_2m_max: days(24.6, 26),
    temperature_2m_min: days(15.2, 14),
    precipitation_probability_max: days<number | null>(70, null),
  },
};

function setup(opts: WeatherDeps & { places?: unknown; forecast?: unknown; status?: number } = {}) {
  const urls: URL[] = [];
  const fakeFetch = (async (input: string) => {
    const url = new URL(input);
    urls.push(url);
    const body = url.hostname.startsWith("geocoding") ? (opts.places ?? PLACES) : (opts.forecast ?? FORECAST);
    return new Response(JSON.stringify(body), { status: opts.status ?? 200 });
  }) as unknown as typeof fetch;
  const tool = createWeatherTool({ fetch: fakeFetch, ...opts });
  const run = async (input: { place?: string; daysAhead?: number }, signal?: AbortSignal) => {
    const res = await tool.execute(input, { userId: "alex", ...(signal ? { signal } : {}) });
    return { code: res.success ? "OK" : res.error.code, said: res.success ? tool.describe!(res.data, input) : res.error.message };
  };
  return { run, urls };
}

describe("get_weather", () => {
  it("describes today in Spanish", async () => {
    const { run, urls } = setup();
    expect((await run({ place: "Cartago" })).said).toBe(
      "En Cartago, Colombia hay 21 grados, sensación de 24: lluvia ligera. Hoy, mínima de 15 y máxima de 25. Probabilidad de lluvia: 70%.",
    );
    expect(urls[0]!.searchParams.get("name")).toBe("Cartago");
  });

  it("uses the region to pick the place and the configured city by default", async () => {
    const { run, urls } = setup({ defaultPlace: "Cartago, Costa Rica" });
    expect((await run({ daysAhead: 1 })).said).toBe("Mañana en Cartago, Costa Rica: cielo despejado, entre 14 y 26 grados.");
    expect((await run({ daysAhead: 3 })).said).toMatch(/^El viernes en Cartago/);
    expect(urls[1]!.searchParams.get("latitude")).toBe("9.86");
    expect((await run({ place: "Cartago, España" })).code).toBe("PLACE_NOT_FOUND");
  });

  it("sends only the place", async () => {
    const { run, urls } = setup();
    await run({ place: "Cartago, Costa Rica" });
    expect(urls.map((u) => u.hostname)).toEqual(["geocoding-api.open-meteo.com", "api.open-meteo.com"]);
    expect([...urls[0]!.searchParams.keys()].sort()).toEqual(["count", "format", "language", "name"]);
    expect(urls.join(" ")).not.toContain("alex");
  });

  it("asks for a city when there is none", async () => {
    const { run, urls } = setup();
    expect((await run({})).code).toBe("PLACE_REQUIRED");
    expect((await run({ place: " , " })).code).toBe("PLACE_REQUIRED");
    expect(urls).toHaveLength(0);
  });

  it("turns every failure into a natural answer", async () => {
    expect((await setup({ places: {} }).run({ place: "Xyz" })).code).toBe("PLACE_NOT_FOUND");
    expect((await setup({ status: 503 }).run({ place: "Cartago" })).code).toBe("WEATHER_UNAVAILABLE");
    expect((await setup({ forecast: { error: true } }).run({ place: "Cartago" })).code).toBe("WEATHER_UNAVAILABLE");
    const offline = (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch;
    expect((await setup({ fetch: offline }).run({ place: "Cartago" })).code).toBe("NO_CONNECTION");
  });

  it("stops on timeout and on cancel", async () => {
    const hanging = ((_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        const stop = () => reject(init.signal!.reason);
        if (init.signal!.aborted) stop();
        init.signal!.addEventListener("abort", stop);
      })) as unknown as typeof fetch;
    // AbortSignal.timeout does not keep the process alive, so hold it here
    const keepAlive = setInterval(() => {}, 10);
    try {
      expect((await setup({ fetch: hanging, timeoutMs: 20 }).run({ place: "Cartago" })).code).toBe("TIMEOUT");
      expect((await setup({ fetch: hanging }).run({ place: "Cartago" }, AbortSignal.abort())).code).toBe("ABORTED");
    } finally {
      clearInterval(keepAlive);
    }
  });

  it("does not invent a description for unknown codes", () => {
    expect(describeWeatherCode(95)).toBe("tormenta");
    expect(describeWeatherCode(42)).toBe("condiciones sin describir");
  });
});
