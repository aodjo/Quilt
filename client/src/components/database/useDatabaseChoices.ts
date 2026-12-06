import { useEffect, useState } from 'react';
import { useAppContext } from '../../App';
import { fetchWorkspace, type DbData } from '../../lib/api';
import type { CellChoice } from './CellValue';

export function useDatabaseChoices(data: Pick<DbData, 'schema' | 'relationOptions'> | null, workspaceId: string | null) {
  const { user } = useAppContext();
  const [members, setMembers] = useState<{ workspaceId: string; people: CellChoice[] }>();
  useEffect(() => {
    if (!workspaceId) return;
    let active = true;
    void fetchWorkspace(workspaceId)
      .then((workspace) => {
        if (active)
          setMembers({
            workspaceId,
            people: workspace.members.map((member) => ({
              id: member.id,
              title: member.name || member.username,
            })),
          });
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [workspaceId]);
  const people = members?.workspaceId === workspaceId ? members.people : [];
  const choices: Record<string, CellChoice[]> = { ...data?.relationOptions };
  for (const property of data?.schema.properties ?? []) {
    if (['person', 'created_by', 'last_edited_by'].includes(property.type))
      choices[property.id] = [
        ...people,
        ...(user && !people.some((person) => person.id === user.id)
          ? [{ id: user.id, title: user.name || user.username }]
          : []),
      ];
  }
  return choices;
}
