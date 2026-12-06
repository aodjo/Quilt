import type { Context } from 'hono';
import type { AppEnv } from '../types';
import type { DbPlace } from './database-types';
import { databaseCoordinates, databasePlace } from './database-place';

interface PhotonFeature {
  geometry?: { type?: unknown; coordinates?: unknown };
  properties?: Record<string, unknown>;
}

function photonPlace(feature: PhotonFeature): DbPlace | undefined {
  const { geometry, properties } = feature;
  if (geometry?.type !== 'Point' || !Array.isArray(geometry.coordinates) || !properties) return;
  const [longitude, latitude] = geometry.coordinates;
  if (!databaseCoordinates(latitude, longitude)) return;
  const field = (key: string) => typeof properties[key] === 'string' ? properties[key].trim() : '';
  const street = [field('street'), field('housenumber')].filter(Boolean).join(' ');
  const name = field('name') || street || field('locality') || field('city') || field('country');
  const address = [...new Set([street, field('district'), field('city'), field('state'), field('postcode'), field('country')].filter(Boolean))]
    .join(', ');
  return databasePlace([name, address, latitude, longitude]);
}

export async function searchPlaces(c: Context<AppEnv>) {
  c.header('Cache-Control', 'no-store');
  const query = c.req.query('q')?.trim() ?? '';
  const lat = c.req.query('lat');
  const lon = c.req.query('lon');
  const reverse = lat !== undefined || lon !== undefined;
  if (reverse ? (!lat?.trim() || !lon?.trim() || !databaseCoordinates(Number(lat), Number(lon)) || !!query)
    : (query.length < 2 || query.length > 160)) return c.json({ error: 'Invalid place search' }, 400);
  const endpoint = new URL(reverse ? '/reverse' : '/api/', 'https://photon.komoot.io');
  if (reverse) {
    endpoint.searchParams.set('lat', String(Number(lat)));
    endpoint.searchParams.set('lon', String(Number(lon)));
  } else endpoint.searchParams.set('q', query);
  endpoint.searchParams.set('limit', reverse ? '1' : '8');
  const language = c.req.query('lang');
  // Photon’s default index uses local names. Search its English names for ASCII queries too.
  if (language === 'en' || (!reverse && /^[\x20-\x7e]+$/.test(query))) endpoint.searchParams.set('lang', 'en');
  try {
    const response = await fetch(endpoint, { signal: AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(5000)]) });
    if (!response.ok) return c.json({ error: 'Place search is unavailable' }, 502);
    const data = await response.json() as { features?: PhotonFeature[] };
    if (!Array.isArray(data.features)) return c.json({ error: 'Place search is unavailable' }, 502);
    const results = data.features.slice(0, 8).flatMap((feature) => {
      const place = feature && photonPlace(feature);
      return place ? [place] : [];
    });
    return c.json(results);
  } catch {
    return c.json({ error: 'Place search is unavailable' }, 502);
  }
}
