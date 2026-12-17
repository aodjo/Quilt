import { useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { useI18n } from '../../i18n';
import { useEditorContext } from './EditorContext';
import { contentToText } from './inline-text';
import { focusBlock } from './selection';
import type { Block, QuiltEditorProps } from './types';

export function useChildPageCommand(actions: QuiltEditorProps['childPages'], editor: React.RefObject<HTMLDivElement | null>) {
  const { outline, dispatch, selectedBlockIds, clearSelection } = useEditorContext();
  const { t } = useI18n();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const creating = useRef(false);
  const attempts = useRef(new Map<string, { signature: string; id: string }>());
  const current = useRef<typeof outline | null>(outline);
  useLayoutEffect(() => {
    current.current = outline;
    return () => { current.current = null; };
  }, [outline]);

  const convert = async (roots: Block[], open: boolean) => {
    if (!actions || !roots.length || creating.current) return;
    if (roots.some(block => ['linkedDatabase', 'urlEmbed', 'mathBlock'].includes(block.type))) {
      setError(t('editor.pageTextOnly'));
      return;
    }
    creating.current = true;
    setBusy(true);
    setError('');
    const snapshot = JSON.stringify(roots);
    const ids = roots.map(block => block.id);
    const unchanged = () => {
      const rows = current.current?.rows;
      const first = rows?.find(row => row.block.id === ids[0]);
      if (!first || !current.current) return false;
      const siblings = first.parent?.children ?? current.current.rows.filter(row => !row.parent).map(row => row.block);
      const start = siblings.indexOf(first.block);
      return start >= 0 && JSON.stringify(siblings.slice(start, start + roots.length)) === snapshot;
    };
    try {
      if (!(await actions.save())) {
        setError(t('dbx.create.waitForSave'));
        return;
      }
      const replacements: Block[] = [];
      const pages: Parameters<typeof actions.trash>[0] = [];
      const cancelChanged = async () => {
        const referenced = current.current?.blocks.some(block => block.content.some(
          item => item.type === 'mention' && item.mentionType === 'page' && pages.some(p => p.id === item.id),
        ));
        if (pages.length && referenced === false) {
          try {
            await actions.trash(pages);
            ids.forEach(id => attempts.current.delete(id));
          } catch {
            // Keep independently edited children available for recovery.
            setError(t('editor.pageChanged'));
            return;
          }
        }
        setError(t(referenced ? 'editor.pageChanged' : 'editor.pageCancelled'));
      };
      let firstPage = '';
      for (const block of roots) {
        if (!unchanged()) return await cancelChanged();
        const title = contentToText(block.content).trim();
        // Retry a lost response using the same creation ID, even in a partial batch.
        const pending = attempts.current.get(block.id);
        const signature = JSON.stringify([title, block.children]);
        const id = pending?.signature === signature ? pending.id : crypto.randomUUID();
        attempts.current.set(block.id, { signature, id });
        const page = await actions.create(title, id, block.children);
        pages.push({ id: page.id, title: page.title, content: block.children.length ? JSON.stringify(block.children) : '' });
        firstPage ||= page.id;
        const { textColor, backgroundColor, textAlignment } = block.props;
        replacements.push({
          ...block, children: [], type: 'paragraph', props: { textColor, backgroundColor, textAlignment },
          content: [{ type: 'mention', mentionType: 'page', id: page.id, name: page.title || t('common.untitled') }],
        });
      }
      if (!unchanged()) return await cancelChanged();
      let trashIds: string[] = [];
      const history = async (redo: boolean, apply: () => void) => {
        const element = editor.current;
        if (!element || creating.current) return;
        creating.current = true;
        element.inert = true;
        setError('');
        try {
          if (!(await actions.save())) {
            setError(t('dbx.create.waitForSave'));
            return;
          }
          if (redo) {
            trashIds = (await actions.restore(trashIds)).remainingTrashIds;
            if (trashIds.length) throw new Error('Incomplete page restore');
          } else {
            trashIds = (await actions.trash(pages)).trashIds;
          }
          if (current.current) flushSync(apply);
        } catch {
          setError(t('editor.pageHistoryFailed'));
        } finally {
          element.inert = false;
          creating.current = false;
          actions.refresh();
          if (current.current) focusBlock(ids[ids.length - 1], 'end');
        }
      };
      flushSync(() => {
        clearSelection();
        dispatch({ type: 'REPLACE_BLOCK_RANGE', ids, blocks: replacements, history });
      });
      ids.forEach(id => attempts.current.delete(id));
      if (open) {
        if (await actions.save()) {
          if (current.current) actions.open(firstPage);
        } else setError(t('editor.saveFailed'));
      } else focusBlock(ids[ids.length - 1], 'end');
    } catch {
      if (current.current) setError(t('creation.failed'));
    } finally {
      creating.current = false;
      if (current.current) {
        setBusy(false);
        actions.refresh();
      }
    }
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!actions || event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229 ||
        !(event.ctrlKey || event.metaKey) || !event.altKey || event.shiftKey || event.code !== 'Digit9') return;
    const target = event.target as HTMLElement;
    if (!target.matches('.quilt-selection-input, .quilt-editable') ||
        target.closest('.quilt-editor') !== event.currentTarget) return;
    const roots = target.matches('.quilt-selection-input')
      ? outline.rows.filter(({ block, parent }) => selectedBlockIds.has(block.id) &&
          (!parent || !selectedBlockIds.has(parent.id))).map(row => row.block)
      : outline.blocks.filter(block => block.id === target.closest('.quilt-block')?.getAttribute('data-block-id'));
    event.preventDefault();
    void convert(roots, false);
  };

  const insert = actions ? (blockId: string) => {
    const block = outline.blocks.find(item => item.id === blockId);
    if (block) void convert([block], true);
  } : undefined;
  return { onKeyDown, insert, busy, error };
}
