import { useContext } from 'react';
import { Menu } from 'lucide-react';
import { useI18n } from '../i18n';
import { workspaceNavigationId, WorkspaceNavigationContext } from '../hooks/useWorkspaceNavigation';

export function WorkspaceNavigationButton({ fallback = false }: { fallback?: boolean }) {
  const navigation = useContext(WorkspaceNavigationContext);
  const { t } = useI18n();
  return navigation && (
    <button
      type="button"
      className="qdb-mobile-nav"
      data-workspace-navigation-trigger=""
      data-workspace-navigation-primary={!fallback || undefined}
      aria-label={t('dbx.navigation')}
      aria-controls={workspaceNavigationId}
      aria-expanded={navigation.open}
      onClick={(event) => navigation.openFrom(event.currentTarget)}
    >
      <Menu size={18} aria-hidden="true" />
    </button>
  );
}
