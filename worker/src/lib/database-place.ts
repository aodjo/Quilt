import type { DbData, DbPlace, DbView } from './database-types';

export const DATABASE_MAP_PIN_LIMIT = 100;

export function databaseMapProperty(data: Pick<DbData, 'schema'>, view: Pick<DbView, 'mapBy'>) {
  const places = data.schema.properties.filter(({ type }) => type === 'place');
  return places.find(({ id }) => id === view.mapBy) ?? places[0];
}

export function databaseCoordinates(latitude: unknown, longitude: unknown): [number, number] | undefined {
  if (typeof latitude !== 'number' || typeof longitude !== 'number' || !Number.isFinite(latitude) || !Number.isFinite(longitude) ||
      Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return;
  return [latitude, longitude];
}

export function databasePlace(value: unknown): DbPlace | undefined {
  if (!Array.isArray(value) || value.length !== 4) return;
  const [name, address, latitude, longitude] = value;
  if (typeof name !== 'string' || !name.trim() || name.length > 300 || typeof address !== 'string' || address.length > 800) return;
  if (latitude === null && longitude === null) return [name.trim(), address.trim(), null, null];
  const coordinates = databaseCoordinates(latitude, longitude);
  if (coordinates) return [name.trim(), address.trim(), ...coordinates];
}

export function databasePlaceText(value: unknown) {
  const place = databasePlace(value);
  if (!place) return '';
  const [name, address] = place;
  return address && address !== name ? `${name}, ${address}` : name;
}

export function databasePlaceMapHref(place: DbPlace) {
  const [, , latitude, longitude] = place;
  if (latitude === null || longitude === null) return;
  const url = new URL('https://www.openstreetmap.org/');
  url.searchParams.set('mlat', String(latitude));
  url.searchParams.set('mlon', String(longitude));
  url.hash = `map=16/${latitude}/${longitude}`;
  return url.toString();
}

export function databasePlacePreviewHref(place: DbPlace) {
  const [, , latitude, longitude] = place;
  if (latitude === null || longitude === null || Math.abs(latitude) > 85) return;
  const url = new URL('https://www.openstreetmap.org/export/embed.html');
  url.searchParams.set('bbox', [Math.max(-180, longitude - 0.005), latitude - 0.003,
    Math.min(180, longitude + 0.005), latitude + 0.003].join(','));
  url.searchParams.set('layer', 'mapnik');
  url.searchParams.set('marker', `${latitude},${longitude}`);
  return url.toString();
}
