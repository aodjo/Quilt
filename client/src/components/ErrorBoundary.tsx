import { Component } from 'react';
import type { CSSProperties, ErrorInfo, ReactNode } from 'react';
import { useI18n } from '../i18n';

// ── Fallback styles ──
// Inline so the boundary never depends on a stylesheet that may itself be part
// of whatever broke. Values come from the existing theme custom properties.

const containerStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  justifyContent: 'center',
  gap: '12px',
  minHeight: '240px',
  height: '100%',
  padding: '40px 24px',
  textAlign: 'center',
  background: 'var(--bg-primary)',
  color: 'var(--text-primary)',
};

const messageStyle: CSSProperties = {
  fontSize: '14px',
  color: 'var(--text-secondary)',
};

const detailStyle: CSSProperties = {
  maxWidth: '480px',
  fontSize: '12px',
  color: 'var(--text-muted)',
  wordBreak: 'break-word',
};

const buttonStyle: CSSProperties = {
  padding: '6px 14px',
  fontSize: '13px',
  borderRadius: '6px',
  border: '1px solid var(--border-color)',
  background: 'var(--bg-primary)',
  color: 'var(--text-primary)',
  cursor: 'pointer',
};

interface Props {
  children: ReactNode;
  message: string;
  retryLabel: string;
}

interface State {
  error: Error | null;
}

/**
 * Catches render and lifecycle errors from its subtree so one broken component
 * cannot blank the whole app. React 19 still offers no hook equivalent, so this
 * has to remain a class component.
 */
class ErrorBoundaryInner extends Component<Props, State> {
  state: State = { error: null };

  /**
   * Derives the fallback state from an error thrown by a descendant.
   *
   * @param error Error thrown while rendering the subtree
   * @return Next boundary state
   */
  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  /**
   * Logs the error together with the React component stack.
   *
   * @param error Error thrown while rendering the subtree
   * @param info React-supplied component stack information
   * @return Nothing
   */
  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Unhandled UI error', error, info.componentStack);
  }

  /**
   * Clears the captured error so the subtree gets another render attempt.
   *
   * @return Nothing
   */
  handleRetry = () => {
    this.setState({ error: null });
  };

  /**
   * Renders the children, or the themed fallback once an error was captured.
   *
   * @return Rendered node
   */
  render() {
    const { error } = this.state;
    if (!error) return this.props.children;

    return (
      <div className="error-boundary" style={containerStyle} role="alert">
        <div style={messageStyle}>{this.props.message}</div>
        {error.message && <div style={detailStyle}>{error.message}</div>}
        <button type="button" style={buttonStyle} onClick={this.handleRetry}>
          {this.props.retryLabel}
        </button>
      </div>
    );
  }
}

/**
 * Error boundary wired to the app translator.
 * Reuses existing message keys so no new translations are required.
 *
 * @param props Subtree to protect
 * @return Boundary element wrapping the children
 */
export function ErrorBoundary({ children }: { children: ReactNode }) {
  const { t } = useI18n();

  return (
    <ErrorBoundaryInner message={t('login.errorGeneric')} retryLabel={t('admin.refresh')}>
      {children}
    </ErrorBoundaryInner>
  );
}
