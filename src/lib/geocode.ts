export interface LatLng {
  lat: number;
  lng: number;
}

const GEOCODE_CACHE = new Map<string, LatLng | null>();

export async function geocodeAddress(
  address: string,
  city: string,
  state: string
): Promise<LatLng | null> {
  const parts = [address, city, state, 'Brasil']
    .map(p => (p ?? '').trim())
    .filter(Boolean)
    .join(', ');

  if (!parts || parts === 'Brasil') return null;

  const cacheKey = parts.toLowerCase();
  if (GEOCODE_CACHE.has(cacheKey)) {
    return GEOCODE_CACHE.get(cacheKey) ?? null;
  }

  const query = encodeURIComponent(parts);
  const url = `https://nominatim.openstreetmap.org/search?q=${query}&format=json&limit=1&countrycodes=br`;
  try {
    const res = await fetch(url, {
      headers: {
        'Accept-Language': 'pt-BR',
        'User-Agent': 'RefrimaqConnect/2.5 (contato@refrimaq.com.br)',
      },
    });
    const data = await res.json();
    if (Array.isArray(data) && data.length > 0) {
      const coords: LatLng = { lat: parseFloat(data[0].lat), lng: parseFloat(data[0].lon) };
      GEOCODE_CACHE.set(cacheKey, coords);
      return coords;
    }
    GEOCODE_CACHE.set(cacheKey, null);
  } catch {
    // silently fail — coordinates are optional
  }
  return null;
}
