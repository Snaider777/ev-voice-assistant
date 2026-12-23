import { z } from "zod";
import type { EVTool, ToolResultError } from "../types.js";
import { normalizeString } from "../filesystem/fuzzy.js";

const GEOCODING_URL = "https://geocoding-api.open-meteo.com/v1/search";
const FORECAST_URL = "https://api.open-meteo.com/v1/forecast";

export interface WeatherDeps {
  fetch?: typeof fetch;
  /** Used when the user names no place, e.g. "Madrid" or "Cartago, Costa Rica". */
  defaultPlace?: string | undefined;
  timeoutMs?: number;
}

export interface WeatherReport {
  place: string;
  /** Local date of the forecast, YYYY-MM-DD. */
  date: string;
  daysAhead: number;
  description: string;
  /** Only for today. Degrees Celsius and km/h. */
  current?: { temperature: number; feelsLike: number; humidity: number; wind: number };
  min: number;
  max: number;
  /** null when the service does not give it. */
  rainProbability: number | null;
}

const GeocodingSchema = z.object({
  results: z
    .array(
      z.object({
        name: z.string(),
        latitude: z.number(),
        longitude: z.number(),
        country: z.string().optional(),
        country_code: z.string().optional(),
        admin1: z.string().optional(),
        admin2: z.string().optional(),
      }),
    )
    .default([]),
});
type Place = z.infer<typeof GeocodingSchema>["results"][number];

const ForecastSchema = z.object({
  current: z.object({
    temperature_2m: z.number(),
    apparent_temperature: z.number(),
    relative_humidity_2m: z.number(),
    weather_code: z.number(),
    wind_speed_10m: z.number(),
  }),
  daily: z.object({
    time: z.array(z.string()),
    weather_code: z.array(z.number()),
    temperature_2m_max: z.array(z.number()),
    temperature_2m_min: z.array(z.number()),
    precipitation_probability_max: z.array(z.number().nullable()),
  }),
});

/** WMO weather codes used by Open-Meteo. */
const WMO: Record<number, string> = {
  0: "cielo despejado", 1: "mayormente despejado", 2: "parcialmente nublado", 3: "nublado",
  45: "niebla", 48: "niebla con escarcha",
  51: "llovizna ligera", 53: "llovizna", 55: "llovizna intensa", 56: "llovizna helada", 57: "llovizna helada intensa",
  61: "lluvia ligera", 63: "lluvia", 65: "lluvia fuerte", 66: "lluvia helada", 67: "lluvia helada fuerte",
  71: "nevada ligera", 73: "nevada", 75: "nevada fuerte", 77: "granos de nieve",
  80: "chubascos ligeros", 81: "chubascos", 82: "chubascos fuertes", 85: "chubascos de nieve", 86: "chubascos de nieve fuertes",
  95: "tormenta", 96: "tormenta con granizo", 99: "tormenta con granizo fuerte",
};

export function describeWeatherCode(code: number): string {
  return WMO[code] ?? "condiciones sin describir";
}

/** Current weather and forecast from Open-Meteo (no key). Only the place leaves the PC, never the user or the question. */
export function createWeatherTool(deps: WeatherDeps = {}): EVTool<{ place?: string | undefined; daysAhead?: number | undefined }, WeatherReport> {
  const name = "get_weather";
  const timeoutMs = deps.timeoutMs ?? 8000;
  const fail = (code: string, message: string): ToolResultError => ({ success: false, tool: name, error: { code, message } });

  return {
    name,
    description: "Clima actual y pronóstico de una ciudad, hasta 6 días adelante",
    inputSchema: z.object({
      place: z.string().trim().max(100).optional().describe("Ciudad, con país si hace falta; vacío usa la ciudad configurada"),
      daysAhead: z.number().int().min(0).max(6).optional().describe("0 hoy, 1 mañana, hasta 6"),
    }),
    riskLevel: "READ_ONLY",
    describe: describeWeather,
    async execute(input, context) {
      const wanted = (input.place?.trim() || deps.defaultPlace?.trim() || "").replace(/[\u0000-\u001f]+/g, " ");
      if (!wanted) return fail("PLACE_REQUIRED", "¿De qué ciudad quieres saber el clima?");

      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = context?.signal ? AbortSignal.any([timeout, context.signal]) : timeout;
      const getJson = async (url: string, params: Record<string, string>): Promise<unknown> => {
        const res = await (deps.fetch ?? fetch)(`${url}?${new URLSearchParams(params)}`, { signal, headers: { Accept: "application/json" } });
        if (!res.ok) throw new HttpError(res.status);
        return res.json();
      };

      try {
        // The service searches by city only: "Cartago, Costa Rica" is filtered here
        const [city, ...region] = wanted.split(",").map((s) => s.trim()).filter(Boolean);
        if (!city) return fail("PLACE_REQUIRED", "¿De qué ciudad quieres saber el clima?");
        const found = GeocodingSchema.parse(await getJson(GEOCODING_URL, { name: city, count: "10", language: "es", format: "json" }));
        const place = found.results.find((p) => region.every((r) => isIn(p, r)));
        if (!place) return fail("PLACE_NOT_FOUND", `No encontré un lugar llamado ${wanted}.`);

        const daysAhead = input.daysAhead ?? 0;
        const forecast = ForecastSchema.parse(
          await getJson(FORECAST_URL, {
            latitude: String(place.latitude),
            longitude: String(place.longitude),
            current: "temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m",
            daily: "weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max",
            timezone: "auto",
            forecast_days: "7",
          }),
        );
        const { current, daily } = forecast;
        const date = daily.time[daysAhead];
        const code = daily.weather_code[daysAhead];
        const min = daily.temperature_2m_min[daysAhead];
        const max = daily.temperature_2m_max[daysAhead];
        if (date === undefined || code === undefined || min === undefined || max === undefined) {
          return fail("WEATHER_UNAVAILABLE", "El servicio del clima no tiene ese día.");
        }
        return {
          success: true,
          tool: name,
          data: {
            place: [place.name, place.country].filter(Boolean).join(", "),
            date,
            daysAhead,
            description: describeWeatherCode(daysAhead === 0 ? current.weather_code : code),
            ...(daysAhead === 0
              ? {
                  current: {
                    temperature: Math.round(current.temperature_2m),
                    feelsLike: Math.round(current.apparent_temperature),
                    humidity: Math.round(current.relative_humidity_2m),
                    wind: Math.round(current.wind_speed_10m),
                  },
                }
              : {}),
            min: Math.round(min),
            max: Math.round(max),
            rainProbability: daily.precipitation_probability_max[daysAhead] ?? null,
          },
        };
      } catch (e) {
        if (context?.signal?.aborted) return fail("ABORTED", "Cancelé la consulta del clima.");
        if (timeout.aborted) return fail("TIMEOUT", "El servicio del clima tardó demasiado en responder.");
        if (e instanceof HttpError || e instanceof z.ZodError || e instanceof SyntaxError) {
          return fail("WEATHER_UNAVAILABLE", "El servicio del clima no respondió bien. Intenta más tarde.");
        }
        return fail("NO_CONNECTION", "No tengo conexión para consultar el clima.");
      }
    },
  };
}

class HttpError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
  }
}

function isIn(place: Place, region: string): boolean {
  const wanted = normalizeString(region);
  return [place.country, place.country_code, place.admin1, place.admin2].some((v) => v !== undefined && normalizeString(v) === wanted);
}

function describeWeather(w: WeatherReport): string {
  const rain = w.rainProbability === null ? "" : ` Probabilidad de lluvia: ${w.rainProbability}%.`;
  if (w.current) {
    const feels = Math.abs(w.current.feelsLike - w.current.temperature) >= 2 ? `, sensación de ${w.current.feelsLike}` : "";
    return `En ${w.place} hay ${w.current.temperature} grados${feels}: ${w.description}. Hoy, mínima de ${w.min} y máxima de ${w.max}.${rain}`;
  }
  const day = w.daysAhead === 1 ? "Mañana" : `El ${new Date(`${w.date}T12:00:00Z`).toLocaleDateString("es", { weekday: "long", timeZone: "UTC" })}`;
  return `${day} en ${w.place}: ${w.description}, entre ${w.min} y ${w.max} grados.${rain}`;
}
