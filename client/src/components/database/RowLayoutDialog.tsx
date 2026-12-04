import { useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import type { DbData, DbMutation } from '../../lib/api';
import { useI18n } from '../../i18n';
import { RowProperties } from './RowProperties';
import { RowLayoutTabsSettings } from './RowLayoutTabsSettings';

interface Props {
  sourceId: string;
  data: DbData;
  theme: 'light' | 'dark';
  onMutation: (action: DbMutation) => Promise<unknown>;
  onClose: () => void;
}

export function RowLayoutDialog({ sourceId, data, theme, onMutation, onClose }: Props) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const origin = document.activeElement;
    element.showModal();
    return () => {
      element.close();
      if (origin instanceof HTMLElement && origin.isConnected) origin.focus({ preventScroll: true });
    };
  }, []);

  return createPortal(
    <dialog
      ref={dialog}
      className="qdb-settings qdb-row-layout-dialog"
      data-row-layout-dialog=""
      data-theme={theme}
      aria-label={t('dbx.row.layoutSettings')}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <header>
        <h2>{t('dbx.row.layoutSettings')}</h2>
        <button type="button" onClick={onClose} aria-label={t('dbx.close')}>
          <X size={17} aria-hidden="true" />
        </button>
      </header>
      <div className="qdb-settings-content">
        <RowLayoutTabsSettings data={data} sourceId={sourceId} onMutation={onMutation} />
        <RowProperties
          data={data}
          settingsOnly
          onVisibilityChange={(propertyId, visibility) =>
            onMutation({ type: 'database.propertyVisibility', propertyId, visibility })}
          onMoveProperty={(propertyId, targetId, position, scope) =>
            onMutation({ type: 'database.rowProperty.move', propertyId, targetId, position, scope })}
          onPinProperty={(propertyId, pinned) => onMutation({ type: 'database.rowProperty.pin', propertyId, pinned })}
          onPropertySectionChange={(operation) => onMutation({ type: 'database.rowProperty.section', operation })}
          onPropertyPlacementChange={(placement) => onMutation({ type: 'database.rowProperty.placement', placement })}
          onRowPageOptionsChange={(patch) => onMutation({ type: 'database.rowPage.options', patch })}
          onPropertyModuleChange={(operation) => onMutation({ type: 'database.rowProperty.module', operation })}
          onResetRowLayout={() => onMutation({ type: 'database.rowLayout.reset' })}
        />
      </div>
    </dialog>,
    document.body,
  );
}
