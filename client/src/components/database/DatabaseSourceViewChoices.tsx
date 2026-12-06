import { useEffect, useState } from 'react';
import { Table2 } from 'lucide-react';
import { useI18n } from '../../i18n';
import { fetchSourceViewCopies } from '../../lib/api';
import { databaseViewIcons } from './database-view-icons';

export function DatabaseSourceViewChoices({ linkId, busy, onKeep, onCopy }: {
  linkId: string;
  busy: boolean;
  onKeep: () => void;
  onCopy: (viewId: string, viewRevision: string) => void;
}) {
  const { t } = useI18n();
  const [choices, setChoices] = useState<Awaited<ReturnType<typeof fetchSourceViewCopies>>>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void fetchSourceViewCopies(linkId, controller.signal).then((result) => {
      if (!controller.signal.aborted) setChoices(result);
    }, () => {
      if (!controller.signal.aborted) setFailed(true);
    });
    return () => controller.abort();
  }, [linkId]);

  return <div className="quilt-linked-picker-options">
    <button type="button" autoFocus disabled={busy} onClick={onKeep}>
      <Table2 size={15} aria-hidden="true" />{t('dbx.dataSources.newTableView')}
    </button>
    {failed && <p role="status">{t('dbx.dataSources.copyViewsUnavailable')}</p>}
    {!choices && !failed && <p role="status">{t('common.loading')}</p>}
    {choices?.views.map((view) => {
      const Icon = databaseViewIcons[view.type];
      const name = view.id === 'default' && view.name === 'Table' ? t('dbx.layout.table') : view.name;
      return <button key={view.id} type="button" disabled={busy} onClick={() => onCopy(view.id, choices.viewRevision)}>
        <Icon size={15} aria-hidden="true" />{name || t('dbx.layout.' + view.type)}
      </button>;
    })}
  </div>;
}
