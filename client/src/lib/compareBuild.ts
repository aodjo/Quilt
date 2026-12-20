// A compact display ID. Use the complete asset list for update decisions.
export function buildLabel(files: string[]) {
  let hash = 2166136261;
  for (const char of [...files].sort().join('|')) {
    hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function loadedBuildLabel(loaded: ReadonlySet<string | null>) {
  return buildLabel([...loaded].filter((path): path is string => !!path?.startsWith('/assets/'))
    .map(path => path.slice(1)));
}

export function releaseNotes(manifest: unknown, locale: 'ko' | 'en'): string[] {
  if (!manifest || typeof manifest !== 'object' || !('notes' in manifest)) return [];
  const notes = manifest.notes;
  if (!notes || typeof notes !== 'object' || !('ko' in notes) || !('en' in notes)) return [];
  const lines = notes[locale];
  return Array.isArray(lines)
    ? lines.filter((line): line is string => typeof line === 'string' && !!line.trim()).slice(0, 6)
    : [];
}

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
  const changed = assets.filter(asset => !loaded.has('/' + asset));
  const date = 'builtAt' in manifest && typeof manifest.builtAt === 'string'
    ? Date.parse(manifest.builtAt) : NaN;
  return {
    version, id: JSON.stringify([version, ...assets]),
    from: loadedBuildLabel(loaded), to: buildLabel(assets),
    builtAt: Number.isFinite(date) ? date : null,
    styles: changed.some(asset => asset.endsWith('.css')),
    scripts: changed.some(asset => asset.endsWith('.js')),
  };
}
