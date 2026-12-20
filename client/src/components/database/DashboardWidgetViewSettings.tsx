import type { DbData, DbMutation, DbView } from '../../lib/api';
import { getWorkspaceId } from '../../lib/api';
import { changedViewPatch } from '../../lib/databaseCells';
import { useI18n } from '../../i18n';
import { ViewSettings } from './ViewSettings';
import { useDatabaseChoices } from './useDatabaseChoices';

export type DashboardViewMutation = Extract<DbMutation, { type: 'view.add' | 'view.update' | 'view.conditionalColor' }>;

export function DashboardWidgetViewSettings({ data, view, creating = false, privateTab, mutate, onSaved, onPersonal, onClose }: {
  data: DbData;
  view: DbView;
  creating?: boolean;
  privateTab?: 'filters' | 'sorts';
  mutate?: (action: DashboardViewMutation) => Promise<DbData>;
  onSaved?: (view: DbView) => void;
  onPersonal?: (view: DbView) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const choices = useDatabaseChoices(data, getWorkspaceId());
  return <ViewSettings data={data} view={view} creating={creating} initialTab={privateTab ?? 'layout'}
    allowDashboard={false} allowForm={false} readOnly={!!privateTab} personalView={!!privateTab} choices={choices}
    onConditionalColorsChange={mutate && !creating && !privateTab ? async (operation) => {
      const updated = await mutate({ type: 'view.conditionalColor', id: view.id, operation });
      return updated.views.find(({ id }) => id === view.id)?.conditionalColors ?? [];
    } : undefined}
    onSave={async (next) => {
      if (privateTab) { onPersonal?.(next); return; }
      if (!mutate) return;
      const mapPlaceName = next.type === 'map' && (creating || view.type !== 'map') ? t('dbx.map.defaultProperty') : undefined;
      if (creating) {
        const name = next.name.trim() === t('dbx.newView') ? t(`dbx.layout.${next.type}`) : next.name.trim();
        const saved = await mutate({ type: 'view.add', view: { ...next, name }, mapPlaceName });
        const added = saved.views.find(({ id }) => id === next.id);
        if (!added) throw new Error(t('dbx.saveFailed'));
        onSaved?.(added);
      } else {
        const patch = changedViewPatch(view, next);
        delete patch.conditionalColors;
        if (Object.keys(patch).length) await mutate({ type: 'view.update', id: view.id, patch, mapPlaceName });
      }
    }} onClose={onClose} />;
}
