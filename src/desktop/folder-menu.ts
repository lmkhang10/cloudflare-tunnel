import type { MenuItemConstructorOptions } from 'electron';

interface FolderProject {
  folder?: string;
  status: string;
}

export function folderMenuItems<T extends FolderProject>(
  projects: T[],
  projectItem: (project: T) => MenuItemConstructorOptions,
  actions: { start: string; stop: string; run: (folder: string, command: 'start' | 'stop') => unknown },
): MenuItemConstructorOptions[] {
  const folders = new Map<string, T[]>();
  const ungrouped: T[] = [];
  for (const project of projects) {
    if (!project.folder) {
      ungrouped.push(project);
      continue;
    }
    const members = folders.get(project.folder) ?? [];
    members.push(project);
    folders.set(project.folder, members);
  }
  const items = [...folders].sort(([a], [b]) => a.localeCompare(b)).map(([folder, members]): MenuItemConstructorOptions => {
    const running = members.filter(project => project.status === 'Running').length;
    return {
      label: `${folder} (${running}/${members.length})`,
      submenu: [
        { label: actions.start, enabled: members.some(project => !['Running', 'Starting'].includes(project.status)), click: () => { void actions.run(folder, 'start'); } },
        { label: actions.stop, enabled: running > 0, click: () => { void actions.run(folder, 'stop'); } },
        { type: 'separator' },
        ...members.map(projectItem),
      ],
    };
  });
  return [...items, ...ungrouped.map(projectItem)];
}
