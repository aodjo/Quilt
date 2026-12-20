import { useI18n } from '../i18n';

interface Props {
  open: boolean;
  onClick: () => void;
}

export function AiButton({ open, onClick }: Props) {
  const { t } = useI18n();

  return (
    <button
      className={`ai-fab${open ? ' ai-fab-active' : ''}`}
      onClick={onClick}
      title={t('aiButton.title')}
    >
      {open ? (
        <svg
          width="22"
          height="22"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
        >
          <line x1="18" y1="6" x2="6" y2="18" />
          <line x1="6" y1="6" x2="18" y2="18" />
        </svg>
      ) : (
        <svg
          width="22"
          height="22"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
        >
          <path
            d="M12 2L9.5 9.5 2 12l7.5 2.5L12 22l2.5-7.5L22 12l-7.5-2.5L12 2z"
            strokeLinejoin="round"
          />
        </svg>
      )}
    </button>
  );
}
