/**
 * DragHandle - Visual handle for dragging blocks.
 *
 * Displays a grip icon that users can click and drag to reorder blocks.
 * Visibility is controlled by parent component based on hover state.
 */
import { memo } from 'react';

/**
 * Props for the DragHandle component.
 *
 * @property visible - Whether the handle should be visible
 * @property onMouseDown - Handler for initiating drag operations
 */
interface Props {
  visible: boolean;
  onMouseDown: (e: React.MouseEvent) => void;
}

/**
 * Renders a draggable handle icon.
 *
 * Uses a 6-dot grip SVG icon. The handle is always in the DOM
 * but only visible when the visible prop is true.
 *
 * @param props - DragHandle props
 * @returns React element for the drag handle
 */
export const DragHandle = memo(function DragHandle({ visible, onMouseDown }: Props) {
  return (
    <div
      className={`quilt-drag-handle ${visible ? 'visible' : ''}`}
      onMouseDown={onMouseDown}
      draggable={false}
    >
      <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
        <path d="M11 18c0 1.1-.9 2-2 2s-2-.9-2-2 .9-2 2-2 2 .9 2 2zm-2-8c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm0-6c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm6 4c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zm0 2c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm0 6c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2z" />
      </svg>
    </div>
  );
});
