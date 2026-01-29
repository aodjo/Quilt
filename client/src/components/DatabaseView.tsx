import { useState, useEffect, useCallback } from 'react';
import * as api from '../lib/api';
import type { DbData, DbProperty, DbRow } from '../lib/api';

interface Props {
  pageId: string;
}

export function DatabaseView({ pageId }: Props) {
  const [data, setData] = useState<DbData | null>(null);
  const [loading, setLoading] = useState(true);
  const [sortBy, setSortBy] = useState<string | null>(null);
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');
  const [filterCol, setFilterCol] = useState<string | null>(null);
  const [filterVal, setFilterVal] = useState('');

  const refresh = useCallback(async () => {
    try {
      const d = await api.fetchDatabase(pageId);
      setData(d);
    } catch (e) {
      console.error('Failed to load database', e);
    } finally {
      setLoading(false);
    }
  }, [pageId]);

  useEffect(() => { refresh(); }, [refresh]);

  const addRow = async () => {
    if (!data) return;
    const result = await api.addDatabaseRow(pageId);
    setData(prev => prev ? { ...prev, rows: [...prev.rows, result.row] } : prev);
  };

  const updateCell = async (rowId: string, propId: string, value: any) => {
    await api.updateDatabaseRow(pageId, rowId, { [propId]: value });
    setData(prev => {
      if (!prev) return prev;
      return {
        ...prev,
        rows: prev.rows.map(r => r.id === rowId ? { ...r, cells: { ...r.cells, [propId]: value } } : r),
      };
    });
  };

  const deleteRow = async (rowId: string) => {
    await api.deleteDatabaseRow(pageId, rowId);
    setData(prev => prev ? { ...prev, rows: prev.rows.filter(r => r.id !== rowId) } : prev);
  };

  const addProperty = async () => {
    if (!data) return;
    const id = 'col_' + Date.now().toString(36);
    const newProp: DbProperty = { id, name: '새 열', type: 'text' };
    const updated = {
      ...data,
      schema: { ...data.schema, properties: [...data.schema.properties, newProp] },
    };
    await api.saveDatabase(pageId, updated);
    setData(updated);
  };

  const updateProperty = async (propId: string, changes: Partial<DbProperty>) => {
    if (!data) return;
    const updated = {
      ...data,
      schema: {
        ...data.schema,
        properties: data.schema.properties.map(p => p.id === propId ? { ...p, ...changes } : p),
      },
    };
    await api.saveDatabase(pageId, updated);
    setData(updated);
  };

  const deleteProperty = async (propId: string) => {
    if (!data) return;
    const updated = {
      ...data,
      schema: {
        ...data.schema,
        properties: data.schema.properties.filter(p => p.id !== propId),
      },
      rows: data.rows.map(r => {
        const cells = { ...r.cells };
        delete cells[propId];
        return { ...r, cells };
      }),
    };
    await api.saveDatabase(pageId, updated);
    setData(updated);
  };

  if (loading) return <div className="loading">로딩 중...</div>;
  if (!data) return <div className="empty">데이터베이스를 불러올 수 없습니다.</div>;

  const { schema, rows } = data;
  const props = schema.properties;

  // Sort rows
  let sortedRows = [...rows];
  if (sortBy) {
    sortedRows.sort((a, b) => {
      const va = a.cells[sortBy] ?? '';
      const vb = b.cells[sortBy] ?? '';
      const cmp = String(va).localeCompare(String(vb), undefined, { numeric: true });
      return sortDir === 'asc' ? cmp : -cmp;
    });
  }

  // Filter rows
  if (filterCol && filterVal) {
    const lv = filterVal.toLowerCase();
    sortedRows = sortedRows.filter(r => {
      const val = String(r.cells[filterCol] ?? '').toLowerCase();
      return val.includes(lv);
    });
  }

  return (
    <div className="db-view">
      <h2 className="db-title">{data.title}</h2>

      {/* Filter bar */}
      <div className="db-toolbar">
        <select
          className="db-filter-select"
          value={filterCol || ''}
          onChange={e => setFilterCol(e.target.value || null)}
        >
          <option value="">필터 없음</option>
          {props.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        {filterCol && (
          <input
            className="db-filter-input"
            placeholder="필터 값..."
            value={filterVal}
            onChange={e => setFilterVal(e.target.value)}
          />
        )}
      </div>

      <div className="db-table-wrap">
        <table className="db-table">
          <thead>
            <tr>
              {props.map(p => (
                <th
                  key={p.id}
                  className="db-th"
                  onClick={() => {
                    if (sortBy === p.id) setSortDir(d => d === 'asc' ? 'desc' : 'asc');
                    else { setSortBy(p.id); setSortDir('asc'); }
                  }}
                >
                  <span className="db-th-name">{p.name}</span>
                  <span className="db-th-type">{p.type}</span>
                  {sortBy === p.id && <span className="db-th-sort">{sortDir === 'asc' ? ' \u25b2' : ' \u25bc'}</span>}
                </th>
              ))}
              <th className="db-th db-th-add" onClick={addProperty}>+</th>
            </tr>
          </thead>
          <tbody>
            {sortedRows.map(row => (
              <tr key={row.id} className="db-row">
                {props.map(p => (
                  <td key={p.id} className="db-cell">
                    <CellEditor
                      property={p}
                      value={row.cells[p.id] ?? ''}
                      onChange={(val) => updateCell(row.id, p.id, val)}
                    />
                  </td>
                ))}
                <td className="db-cell db-cell-actions">
                  <button className="db-row-delete" onClick={() => deleteRow(row.id)} title="삭제">&times;</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <button className="db-add-row" onClick={addRow}>+ 새 행</button>
    </div>
  );
}

/* ── Cell Editor ── */
function CellEditor({ property, value, onChange }: { property: DbProperty; value: any; onChange: (v: any) => void }) {
  switch (property.type) {
    case 'title':
    case 'text':
      return (
        <input
          className="db-cell-input"
          value={value}
          onChange={e => onChange(e.target.value)}
          placeholder={property.type === 'title' ? '제목 없음' : ''}
        />
      );
    case 'number':
      return (
        <input
          className="db-cell-input"
          type="number"
          value={value}
          onChange={e => onChange(e.target.value ? Number(e.target.value) : '')}
        />
      );
    case 'select':
      return (
        <select
          className="db-cell-select"
          value={value}
          onChange={e => onChange(e.target.value)}
        >
          <option value="">선택...</option>
          {(property.options || []).map(opt => (
            <option key={opt} value={opt}>{opt}</option>
          ))}
        </select>
      );
    case 'date':
      return (
        <input
          className="db-cell-input"
          type="date"
          value={value}
          onChange={e => onChange(e.target.value)}
        />
      );
    default:
      return <span>{String(value)}</span>;
  }
}
