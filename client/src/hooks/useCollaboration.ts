import { useEffect, useState } from 'react';
import { CollaborationClient, type CollaborationState } from '../lib/editor/collaboration';

export function useCollaboration(pageId: string, eligible: boolean, publicLink = false) {
  const [mode, setMode] = useState<'checking' | 'legacy' | 'live'>('checking');
  const [client, setClient] = useState<CollaborationClient | null>(null);
  const [state, setState] = useState<CollaborationState | null>(null);
  const [publishing, setPublishing] = useState(false);
  useEffect(() => {
    let cancelled = false,
      connection: CollaborationClient | undefined,
      unsubscribe: (() => void) | undefined;
    setMode('checking');
    setClient(null);
    setState(null);
    fetch('/api/auth/host-capabilities', { credentials: 'include' })
      .then(async (response) => {
        const capabilities = response.ok ? await response.json() : null;
        if (cancelled) return;
        setPublishing(!!capabilities?.publishing);
        if (!capabilities?.collaboration || !eligible) {
          setMode('legacy');
          return;
        }
        connection = new CollaborationClient(pageId, publicLink);
        unsubscribe = connection.onState(setState);
        setClient(connection);
        setMode('live');
      })
      .catch(() => {
        if (!cancelled) setMode('legacy');
      });
    return () => {
      cancelled = true;
      unsubscribe?.();
      connection?.release();
    };
  }, [pageId, eligible, publicLink]);
  return { mode, client, state, publishing };
}
