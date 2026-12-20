export type DatabaseHistoryDirection = 'undo' | 'redo';

export interface DatabaseHistoryAction {
  id: string;
  carryTo?: readonly string[];
  canApply?: (direction: DatabaseHistoryDirection) => boolean;
  apply: (direction: DatabaseHistoryDirection) => Promise<void>;
}

/** Orders acknowledged database edits and moves in the active page. */
export class DatabaseActionHistory {
  private path: string;
  private stacks: Record<DatabaseHistoryDirection, DatabaseHistoryAction[]> = { undo: [], redo: [] };
  private listeners = new Set<() => void>();
  private writes = new Set<Promise<void>>();
  private transitions = 0;
  private queue: Promise<void> = Promise.resolve();
  private flags = { canUndo: false, canRedo: false, busy: false };

  constructor(path: string) { this.path = path; }

  snapshot = () => this.flags;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private publish() {
    const canUndo = this.stacks.undo.length > 0;
    const canRedo = this.stacks.redo.length > 0;
    const busy = this.transitions > 0 || this.writes.size > 0;
    if (canUndo === this.flags.canUndo && canRedo === this.flags.canRedo && busy === this.flags.busy) return;
    this.flags = { canUndo, canRedo, busy };
    for (const listener of this.listeners) listener();
  }

  switchPath(path: string) {
    if (this.path === path) return;
    this.path = path;
    this.stacks.undo = this.stacks.undo.filter(({ carryTo }) => carryTo?.includes(path));
    this.stacks.redo = this.stacks.redo.filter(({ carryTo }) => carryTo?.includes(path));
    this.publish();
  }

  record(path: string, action: DatabaseHistoryAction) {
    if (this.path !== path && !action.carryTo?.includes(this.path)) return;
    if (this.stacks.undo.some(({ id }) => id === action.id) || this.stacks.redo.some(({ id }) => id === action.id)) return;
    this.stacks.undo.push(action);
    this.stacks.redo = [];
    this.publish();
  }

  clear(path: string) {
    if (this.path !== path) return;
    this.stacks = { undo: [], redo: [] };
    this.publish();
  }

  trackWrite(write: Promise<unknown>) {
    const settled = write.then(() => {}, () => {});
    this.writes.add(settled);
    this.publish();
    void settled.then(() => { this.writes.delete(settled); this.publish(); });
  }

  writeBarrier() { return this.transitions ? this.queue : undefined; }

  run = (direction: DatabaseHistoryDirection, named?: DatabaseHistoryAction): Promise<boolean> => {
    const path = this.path;
    const before = Promise.all([this.queue, ...this.writes]);
    this.transitions++;
    this.publish();
    const operation = before.then(async () => {
      if (!named && path !== this.path) return false;
      const entry = named ?? this.stacks[direction].at(-1);
      if (!entry || entry.canApply?.(direction) === false) return false;
      await entry.apply(direction);
      const index = this.stacks[direction].indexOf(entry);
      if (index !== -1) {
        this.stacks[direction].splice(index, 1);
        const inverse = direction === 'undo' ? 'redo' : 'undo';
        if (entry.canApply?.(inverse) !== false) this.stacks[inverse].push(entry);
      }
      return true;
    }).finally(() => {
      this.transitions--;
      this.publish();
    });
    this.queue = operation.then(() => {}, () => {});
    return operation;
  };
}
