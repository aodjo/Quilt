import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Plus, X } from 'lucide-react';
import * as leaflet from 'leaflet';
import type { DbData, DbRow, DbValue, DbView } from '../../../../worker/src/lib/database-types';
import { DATABASE_MAP_PIN_LIMIT, databaseMapProperty, databasePlace } from '../../../../worker/src/lib/database-place';
import { useI18n } from '../../i18n';
import { searchDatabasePlaces } from '../../lib/api';
import { rowValue } from '../../lib/databaseView';
import { normalizeSearch } from '../../lib/searchText';
import 'leaflet/dist/leaflet.css';
import './database-map.css';

interface Pin {
  latitude: number;
  longitude: number;
  row: DbRow;
}

function markerLabel(text: string) {
  const element = document.createElement('span');
  element.textContent = text;
  return element;
}

function fitPins(map: leaflet.Map, pins: readonly Pin[]) {
  if (pins.length) map.fitBounds(pins.map(({ latitude, longitude }) => [latitude, longitude]), { padding: [42, 42], maxZoom: 13, animate: false });
  else map.setView([20, 0], 2, { animate: false });
}

export function DatabaseMap({ data, view, rows, rowTitle, onOpenRow, onAdd }: {
  data: DbData;
  view: DbView;
  rows: DbRow[];
  rowTitle: (row: DbRow) => string;
  onOpenRow?: (row: DbRow) => void;
  onAdd?: (cells: Record<string, DbValue>, mode: 'page') => Promise<DbRow | undefined>;
}) {
  const { t, locale } = useI18n();
  const mapElement = useRef<HTMLDivElement>(null);
  const map = useRef<leaflet.Map>(null);
  const lastFit = useRef('');
  const operation = useRef<AbortController>(undefined);
  const [placing, setPlacing] = useState(false);
  const [adding, setAdding] = useState(false);
  const [query, setQuery] = useState('');
  const property = databaseMapProperty(data, view);

  const { pins, unmapped, total } = useMemo(() => {
    const pins: Pin[] = [];
    const unmapped: DbRow[] = [];
    let total = 0;
    for (const row of rows) {
      const place = property && databasePlace(rowValue(data, row, property));
      const latitude = place?.[2], longitude = place?.[3];
      if (latitude == null || longitude == null || Math.abs(latitude) > 85) {
        unmapped.push(row);
      } else {
        total++;
        if (pins.length < DATABASE_MAP_PIN_LIMIT) pins.push({ latitude, longitude, row });
      }
    }
    return { pins, unmapped, total };
  }, [data, property, rows]);

  useLayoutEffect(() => {
    if (!mapElement.current) return;
    const instance = leaflet.map(mapElement.current, { zoomControl: false, worldCopyJump: true, minZoom: 1, maxZoom: 19 });
    map.current = instance;
    instance.setView([20, 0], 2);
    leaflet.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a> contributors',
      referrerPolicy: 'origin',
      maxZoom: 19,
    }).addTo(instance);
    leaflet.control.zoom({ position: 'bottomright' }).addTo(instance);
    const resize = new ResizeObserver(() => instance.invalidateSize({ pan: false }));
    resize.observe(mapElement.current);
    return () => {
      resize.disconnect();
      operation.current?.abort();
      instance.remove();
      map.current = null;
      lastFit.current = '';
    };
  }, []);

  useEffect(() => {
    const instance = map.current;
    if (!instance) return;
    const markers = leaflet.layerGroup().addTo(instance);
    const groups = new Map<string, Pin[]>();
    for (const pin of pins) {
      const key = `${pin.latitude}:${pin.longitude}`;
      const group = groups.get(key);
      if (group) group.push(pin);
      else groups.set(key, [pin]);
    }
    for (const group of groups.values()) {
      const { latitude, longitude, row } = group[0];
      const label = group.length === 1 ? rowTitle(row) : t('dbx.map.sharedLocation', { count: group.length });
      const icon = leaflet.divIcon({
        className: `qdb-map-marker${group.length > 1 ? ' qdb-map-marker-stack' : ''}`,
        html: group.length > 1 ? markerLabel(String(group.length)) : '',
        iconSize: [24, 24],
        iconAnchor: [12, 20],
        tooltipAnchor: [0, -16],
      });
      const marker = leaflet.marker([latitude, longitude], { icon, title: label, alt: label }).addTo(markers);
      marker.getElement()?.setAttribute('aria-label', label);
      marker.bindTooltip(markerLabel(label));
      if (group.length === 1 && onOpenRow) marker.on('click', () => onOpenRow(row));
      if (group.length > 1 && onOpenRow) {
        const list = document.createElement('div');
        list.className = 'qdb-map-pin-list';
        for (const { row } of group) {
          const button = document.createElement('button');
          button.type = 'button';
          button.textContent = rowTitle(row);
          button.onclick = () => { marker.closePopup(); onOpenRow(row); };
          list.appendChild(button);
        }
        marker.bindPopup(list);
      }
    }
    const key = [...groups.keys()].sort().join(';');
    if (key !== lastFit.current) {
      fitPins(instance, pins);
      lastFit.current = key;
    }
    return () => { markers.remove(); };
  }, [pins, onOpenRow, rowTitle, t]);

  useEffect(() => {
    const instance = map.current;
    if (!instance || !placing || !property || !onAdd) return;
    async function placePin(event: leaflet.LeafletMouseEvent) {
      if (operation.current || !property || !onAdd) return;
      const controller = new AbortController();
      operation.current = controller;
      setPlacing(false);
      setAdding(true);
      const point = event.latlng.wrap();
      const latitude = Number(point.lat.toFixed(6));
      const longitude = Number(point.lng.toFixed(6));
      try {
        const [place] = await searchDatabasePlaces([latitude, longitude], locale, controller.signal).catch(() => []);
        if (!controller.signal.aborted) await onAdd({ [property.id]: [place?.[0] || `${latitude}, ${longitude}`, place?.[1] || '', latitude, longitude] }, 'page');
      } finally {
        operation.current = undefined;
        if (!controller.signal.aborted) setAdding(false);
      }
    }
    const click = (event: leaflet.LeafletMouseEvent) => void placePin(event);
    instance.on('click', click);
    return () => { instance.off('click', click); };
  }, [placing, property, onAdd, locale]);

  const matchingRows = unmapped.filter((row) => normalizeSearch(rowTitle(row)).includes(normalizeSearch(query)));
  return <section className="qdb-map" aria-label={t('dbx.layout.map')}>
    <div className="qdb-map-tools">
      {!!unmapped.length && property && <details className="qdb-map-unmapped" onToggle={(event) => {
        if (event.currentTarget.open) event.currentTarget.querySelector('input')?.focus(); else setQuery('');
      }}>
        <summary className="modal-btn">{t('dbx.map.unplaced', { count: String(unmapped.length) })}</summary>
        <div className="qdb-map-pin-list">
          <input type="search" aria-label={t('dbx.map.searchRows')} placeholder={t('dbx.map.searchRows')} value={query}
            onChange={(event) => setQuery(event.target.value)} />
          {matchingRows.map((row) => <button key={row.id} type="button" disabled={!onOpenRow} onClick={(event) => {
            const details = event.currentTarget.closest('details');
            if (details) details.open = false;
            onOpenRow?.(row);
          }}>{rowTitle(row)}</button>)}
          {!matchingRows.length && <p>{t('dbx.map.noMatchingRows')}</p>}
        </div>
      </details>}
      {onAdd && property && <button type="button" className="modal-btn" aria-pressed={placing} disabled={adding} onClick={() => setPlacing(!placing)}>
        {placing ? <X size={15} aria-hidden="true" /> : <Plus size={15} aria-hidden="true" />}{t(placing ? 'dbx.map.cancelPin' : 'dbx.map.addPin')}
      </button>}
    </div>
    {!property && <p className="qdb-map-status">{t('dbx.map.noProperty')}</p>}
    {placing && <p role="status" className="qdb-map-status">{t('dbx.map.clickLocation')}</p>}
    {adding && <p role="status" className="qdb-map-status">{t('dbx.map.adding')}</p>}
    {total > pins.length && <p className="qdb-map-status">{t('dbx.map.pinLimit', { count: String(pins.length), total: String(total) })}</p>}
    <div ref={mapElement} className="qdb-map-canvas" data-placing={placing || undefined} />
  </section>;
}
