import { projectFiles } from './runnerProject';

export type OpenProjectFolder = {
  root: string;
  texts: Map<string, string>;
  handles?: Map<string, FileSystemFileHandle>;
};

export function canLinkFolder(): boolean {
  return typeof window !== 'undefined' && typeof (window as FolderWindow).showDirectoryPicker === 'function';
}

type FolderWindow = Window & {
  showDirectoryPicker?: (options: { mode: 'readwrite' }) => Promise<FileSystemDirectoryHandle>;
};

async function readProject(read: (path: string) => Promise<string | undefined>): Promise<OpenProjectFolder> {
  const candidates = await Promise.all(['runner.yaml', 'runner.yml'].map(async (file) => [file, await read(file)] as const));
  const roots = candidates.filter((entry): entry is readonly [string, string] => entry[1] !== undefined);
  if (roots.length !== 1) throw new Error('The folder must contain exactly one runner.yaml or runner.yml.');
  const [root, rootText] = roots[0];
  const texts = new Map([[root, rootText]]);
  for (const path of projectFiles(rootText)) {
    if (path === root) throw new Error('A project cannot include its root in files.');
    const contents = await read(path);
    if (contents === undefined) throw new Error(`Project file is missing: ${path}`);
    texts.set(path, contents);
  }
  return { root, texts };
}

export async function linkProjectFolder(): Promise<OpenProjectFolder> {
  const directory = await (window as FolderWindow).showDirectoryPicker!({ mode: 'readwrite' });
  const handles = new Map<string, FileSystemFileHandle>();
  const project = await readProject(async (path) => {
    const parts = path.split('/');
    const name = parts.pop()!;
    let parent = directory;
    try {
      for (const part of parts) parent = await parent.getDirectoryHandle(part);
      const handle = await parent.getFileHandle(name);
      const text = await (await handle.getFile()).text();
      handles.set(path, handle);
      return text;
    } catch (error) {
      if (error instanceof DOMException && error.name === 'NotFoundError') return undefined;
      throw error;
    }
  });
  return { ...project, handles };
}

export async function importProjectFolder(files: FileList): Promise<OpenProjectFolder> {
  const byPath = new Map(Array.from(files, (file) => [
    file.webkitRelativePath.split('/').slice(1).join('/'), file,
  ]));
  return readProject((path) => Promise.resolve(byPath.get(path)?.text()));
}

export async function saveProjectFolder(
  handles: Map<string, FileSystemFileHandle>,
  original: Map<string, string>,
  changed: Map<string, string>,
): Promise<void> {
  if (!changed.size) return;
  for (const file of handles.keys()) {
    if (await (await handles.get(file)!.getFile()).text() !== original.get(file)) {
      throw new Error(`${file} changed on disk. Reopen the folder before saving.`);
    }
  }
  const saved: string[] = [];
  for (const [file, text] of changed) {
    try {
      const writer = await handles.get(file)!.createWritable();
      try {
        await writer.write(text);
        await writer.close();
      } catch (error) {
        await writer.abort().catch(() => undefined);
        throw error;
      }
      original.set(file, text);
      saved.push(file);
    } catch (error) {
      const details = saved.length ? ` Already written: ${saved.join(', ')}.` : '';
      throw new Error(`Could not save ${file}: ${(error as Error).message}.${details}`);
    }
  }
}
