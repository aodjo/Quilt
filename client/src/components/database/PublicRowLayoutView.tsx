import { useI18n } from '../../i18n';
import { usePublicRowLayoutView } from '../../hooks/usePublicRowLayoutTabs';
import { DatabaseSurface } from './DatabaseSurface';

export function PublicRowLayoutView({ hostId, tabId, rowId }: { hostId: string; tabId: string; rowId?: string }) {
  const { t } = useI18n();
  const response = usePublicRowLayoutView(hostId, tabId, rowId);
  if (!response) return <p role="status">{t('common.loading')}</p>;
  const data = 'value' in response ? response.value.data : undefined;
  const view = data?.views.length === 1 ? data.views[0] : undefined;
  if (!data || !view) return <p role="status">{t('dbx.link.unavailable')}</p>;

  return (
    <section data-public-row-layout-view="">
      <DatabaseSurface key={view.id} data={data} view={view} readOnly />
    </section>
  );
}
