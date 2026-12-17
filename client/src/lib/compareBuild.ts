// The release version can stay unchanged across multiple self-hosted builds.
export function compareBuild(
  manifest: unknown,
  current: string,
  loaded: ReadonlySet<string | null>,
) {
  if (!manifest || typeof manifest !== 'object' ||
      !('version' in manifest) || !('assets' in manifest)) {
    throw new Error('Missing update manifest');
  }
  const { version, assets } = manifest;
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version) ||
      !Array.isArray(assets) || !assets.length ||
      !assets.every(asset => typeof asset === 'string' && asset.startsWith('assets/'))) {
    throw new Error('Invalid update manifest');
  }
  const order = version.localeCompare(current, 'en', { numeric: true });
  if (order < 0 || (!order && assets.every(asset => loaded.has('/' + asset)))) return null;
  return { version, id: JSON.stringify([version, ...assets]) };
}
