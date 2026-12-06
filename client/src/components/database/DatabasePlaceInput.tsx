import { useEffect, useRef, useState } from 'react';
import { ExternalLink, LocateFixed, MapPin, X } from 'lucide-react';
import { databasePlace, databasePlaceMapHref, databasePlacePreviewHref } from '../../../../worker/src/lib/database-place';
import type { DbPlace, DbValue } from '../../../../worker/src/lib/database-types';
import { useI18n } from '../../i18n';
import { searchDatabasePlaces } from '../../lib/api';
import './database-place.css';

export function DatabasePlaceInput({ id, value, onChange, publicToken, descriptionId, autoFocus }: {
  id?: string;
  value?: DbValue;
  onChange: (value: DbPlace | null) => void;
  publicToken?: string;
  descriptionId?: string;
  autoFocus?: boolean;
}) {
  const { t, locale } = useI18n();
  const [query, setQuery] = useState('');
  const [replacing, setReplacing] = useState(false);
  const [name, setName] = useState<string>();
  const [showMap, setShowMap] = useState(false);
  const [lookup, setLookup] = useState<{ query: string; places?: DbPlace[] }>();
  const [location, setLocation] = useState<'pending' | 'failed'>();
  const currentLocation = useRef<AbortController>(undefined);
  const place = databasePlace(value);
  const term = query.trim();
  const search = !place || replacing;
  const results = lookup?.query === term ? lookup : undefined;

  useEffect(() => {
    if (!search || term.length < 2) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void searchDatabasePlaces(term, locale, controller.signal, publicToken).then((places) => {
        if (!controller.signal.aborted) setLookup({ query: term, places });
      }, () => {
        if (!controller.signal.aborted) setLookup({ query: term });
      });
    }, 400);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [search, term, locale, publicToken]);
  useEffect(() => () => currentLocation.current?.abort(), []);

  function choose(next: DbPlace) {
    setQuery('');
    setLookup(undefined);
    setReplacing(false);
    setLocation(undefined);
    setName(undefined);
    setShowMap(false);
    onChange(next);
  }

  async function locate() {
    if (!navigator.geolocation) {
      setLocation('failed');
      return;
    }
    currentLocation.current?.abort();
    const controller = new AbortController();
    currentLocation.current = controller;
    setLocation('pending');
    try {
      const { coords } = await new Promise<GeolocationPosition>((resolve, reject) => {
        navigator.geolocation.getCurrentPosition(resolve, reject, { timeout: 9000 });
      });
      if (controller.signal.aborted) return;
      const coordinates: [number, number] = [coords.latitude, coords.longitude];
      const [nearby] = await searchDatabasePlaces(coordinates, locale, controller.signal, publicToken).catch(() => []);
      if (!controller.signal.aborted) choose([nearby?.[0] || t('dbx.place.current'), nearby?.[1] || '', ...coordinates]);
    } catch {
      if (!controller.signal.aborted) setLocation('failed');
    }
  }

  if (place && !replacing) {
    const href = databasePlaceMapHref(place);
    const preview = databasePlacePreviewHref(place);
    return <div className="qdb-place-input">
      <div className="qdb-place-selected">
        <MapPin size={15} aria-hidden="true" />
        <span><strong>{place[0]}</strong>{place[1] && <small>{place[1]}</small>}</span>
      </div>
      <div className="qdb-place-actions">
        <button type="button" id={id} className="modal-btn" aria-label={t('dbx.place.change')} aria-describedby={descriptionId}
          onClick={() => setReplacing(true)}>{t('dbx.place.change')}</button>
        <button type="button" className="modal-btn" onClick={() => setName(place[0])}>{t('dbx.place.rename')}</button>
        {preview && <button type="button" className="modal-btn" aria-expanded={showMap} onClick={() => setShowMap(!showMap)}>{t('dbx.place.preview')}</button>}
        {href && <a href={href} target="_blank" rel="noopener noreferrer" className="modal-btn"><ExternalLink size={14} aria-hidden="true" />{t('dbx.place.map')}</a>}
        <button type="button" className="modal-btn" aria-label={t('dbx.place.clear')} onClick={() => { setName(undefined); setShowMap(false); onChange(null); }}><X size={15} aria-hidden="true" /></button>
      </div>
      {showMap && preview && <iframe className="qdb-place-map" src={preview} title={t('dbx.place.preview')}
        sandbox="allow-scripts allow-same-origin" referrerPolicy="no-referrer" />}
      {name !== undefined && <input autoFocus aria-label={t('dbx.place.rename')} value={name} maxLength={300}
        onChange={(event) => setName(event.target.value)} onBlur={() => {
          const next = name.trim();
          setName(undefined);
          if (next && next !== place[0]) onChange([next, place[1], place[2], place[3]]);
        }} onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); event.currentTarget.blur(); }
        }} />}
    </div>;
  }

  return <div className="qdb-place-input">
    <input id={id} type="search" aria-label={t('dbx.place.search')} placeholder={t('dbx.place.search')} aria-describedby={descriptionId}
      autoFocus={autoFocus || replacing} value={query} maxLength={160} disabled={location === 'pending'} onChange={(event) => setQuery(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
          event.preventDefault();
          if (results?.places?.[0]) choose(results.places[0]);
        }
      }} />
    <div className="qdb-place-actions">
      <button type="button" className="modal-btn" disabled={location === 'pending'} onClick={() => void locate()}>
        <LocateFixed size={15} aria-hidden="true" />{t('dbx.place.current')}
      </button>
      {replacing && <button type="button" className="modal-btn" onClick={() => {
        currentLocation.current?.abort(); setLocation(undefined); setReplacing(false); setQuery('');
      }}>{t('dbx.cancel')}</button>}
    </div>
    {location === 'pending' && <p role="status">{t('dbx.place.locating')}</p>}
    {location === 'failed' && <p role="alert">{t('dbx.place.locationFailed')}</p>}
    {term.length >= 2 && !results && <p role="status">{t('common.loading')}</p>}
    {term.length >= 2 && results && !results.places && <p role="alert">{t('dbx.place.searchFailed')}</p>}
    {results?.places?.length === 0 && <p role="status">{t('dbx.place.noResults')}</p>}
    {!!results?.places?.length && <ul className="qdb-place-results" aria-label={t('dbx.place.results')}>
      {results.places.map((candidate, index) => <li key={`${candidate[2]}:${candidate[3]}:${index}`}>
        <button type="button" className="modal-btn" onClick={() => choose(candidate)}>
          <MapPin size={15} aria-hidden="true" /><span><strong>{candidate[0]}</strong>{candidate[1] && <small>{candidate[1]}</small>}</span>
        </button>
      </li>)}
    </ul>}
    <a className="qdb-place-credit" href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">© OpenStreetMap</a>
  </div>;
}
