import "server-only";

// Reads a map point from a Google Maps link the admin pasted (full or short maps.app.goo.gl link)
// or from plain "lat, lng" text. Only Google hosts are fetched.

const GOOGLE_HOST = /(^|\.)(google\.[a-z.]+|goo\.gl|app\.goo\.gl)$/i;

function valid(lat: number, lng: number) {
  return Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
}

function coordsFrom(text: string): { lat: number; lng: number } | null {
  const s = decodeURIComponent(text);
  const patterns = [
    /!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/, // the place's pin
    /[?&](?:q|query|ll|destination|center)=(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/,
    /\/(?:place|search)\/(-?\d+(?:\.\d+)?)\s*,\s*\+?(-?\d+(?:\.\d+)?)/,
    /@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/, // map view centre
    /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/, // plain "lat, lng"
  ];
  for (const re of patterns) {
    const m = s.match(re);
    if (m && valid(Number(m[1]), Number(m[2]))) return { lat: Number(m[1]), lng: Number(m[2]) };
  }
  return null;
}

export async function coordsFromMapLink(input: string): Promise<{ lat: number; lng: number } | null> {
  const direct = coordsFrom(input);
  if (direct) return direct;

  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }
  // Follow the short link's redirects ourselves, staying on Google hosts.
  for (let hop = 0; hop < 5; hop++) {
    if (url.protocol !== "https:" || !GOOGLE_HOST.test(url.hostname)) return null;
    const cont = url.searchParams.get("continue"); // consent page wraps the real link
    if (cont) {
      const found = coordsFrom(cont);
      if (found) return found;
    }
    let res: Response;
    try {
      res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(8000), headers: { "user-agent": "Mozilla/5.0" } });
    } catch {
      return null;
    }
    const location = res.headers.get("location");
    if (!location) {
      // Some pages carry the full link in the HTML instead of a redirect.
      const html = res.ok ? (await res.text()).slice(0, 500_000) : "";
      const m = html.match(/https:\/\/www\.google\.[a-z.]+\/maps\/[^"'\s<>\\]+/);
      return m ? coordsFrom(m[0]) : null;
    }
    url = new URL(location, url);
    const found = coordsFrom(url.toString());
    if (found) return found;
  }
  return null;
}
