// Obsidian simulé, en mémoire, pour la porte F : juste ce que le plugin
// utilise. Les requêtes réseau, elles, sont réelles (serveur local).

export class TFile {
  stat: { mtime: number; size: number; ctime: number };
  constructor(public path: string, public bytes: Uint8Array) {
    this.stat = { mtime: ++clock, size: bytes.byteLength, ctime: clock };
  }
  get extension() { return /\.([^./]+)$/.exec(this.path)?.[1] ?? ""; }
  get name() { return this.path.split("/").at(-1)!; }
}
export class TFolder { constructor(public path: string) {} }
export type TAbstractFile = TFile | TFolder;
let clock = Date.now();

type Handler = (...args: never[]) => void;
const copyOf = (data: string | ArrayBuffer | Uint8Array) =>
  typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data instanceof Uint8Array ? data : new Uint8Array(data)).slice();

export class Vault {
  readonly configDir = ".obsidian";
  readonly adapter = {};
  readonly items = new Map<string, TAbstractFile>();
  readonly trashed: string[] = [];
  private readonly handlers: [string, Handler][] = [];
  on(name: string, handler: Handler) { this.handlers.push([name, handler]); return {}; }
  private emit(name: string, ...args: unknown[]) { for (const [n, h] of this.handlers) if (n === name) (h as (...a: unknown[]) => void)(...args); }
  getName() { return "Vault fictif"; }
  getFiles() { return [...this.items.values()].filter((f): f is TFile => f instanceof TFile); }
  getAllLoadedFiles() { return [...this.items.values()]; }
  getAbstractFileByPath(path: string) { return this.items.get(path) ?? null; }
  async createFolder(path: string) { this.items.set(path, new TFolder(path)); }
  async create(path: string, data: string) { return this.put(path, data); }
  async createBinary(path: string, data: ArrayBuffer) { return this.put(path, data); }
  private put(path: string, data: string | ArrayBuffer) {
    if (this.items.has(path)) throw new Error("File already exists.");
    const file = new TFile(path, copyOf(data));
    this.items.set(path, file);
    this.emit("create", file);
    return file;
  }
  async modifyBinary(file: TFile, data: ArrayBuffer | string) {
    file.bytes = copyOf(data);
    file.stat = { mtime: ++clock, size: file.bytes.byteLength, ctime: file.stat.ctime };
    this.emit("modify", file);
  }
  async process(file: TFile, change: (text: string) => string) {
    const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(file.bytes);
    const next = change(text);
    if (next !== text) await this.modifyBinary(file, next);
    return next;
  }
  async readBinary(file: TFile) { return copyOf(file.bytes).buffer; }
  async rename(file: TFile, to: string) {
    if (this.items.has(to)) throw new Error("Destination file already exists!");
    const from = file.path;
    this.items.delete(from);
    file.path = to;
    this.items.set(to, file);
    this.emit("rename", file, from);
  }
  async trash(file: TFile) {
    this.items.delete(file.path);
    this.trashed.push(file.path);
    this.emit("delete", file);
  }
}

export class App {
  readonly vault = new Vault();
  private readonly secrets = new Map<string, string>();
  readonly secretStorage = { getSecret: (id: string) => this.secrets.get(id) ?? null, setSecret: (id: string, v: string) => void this.secrets.set(id, v) };
  readonly workspace = { onLayoutReady: (run: () => void) => run() };
  readonly metadataCache = {
    on: () => ({}),
    // Comme Obsidian : liens vers des fichiers qui existent, retrouvés par chemin ou par nom.
    get resolvedLinks() { return {} as Record<string, Record<string, number>>; },
  };
  constructor() {
    const vault = this.vault;
    Object.defineProperty(this.metadataCache, "resolvedLinks", {
      get() {
        const files = vault.getFiles();
        const links: Record<string, Record<string, number>> = {};
        for (const note of files) {
          if (note.extension !== "md") continue;
          const targets: Record<string, number> = {};
          for (const match of new TextDecoder().decode(note.bytes).matchAll(/\[\[([^\]|#]+)/g)) {
            const target = files.find((f) => f.path === match[1]) ?? files.find((f) => f.name === match[1]);
            if (target) targets[target.path] = 1;
          }
          links[note.path] = targets;
        }
        return links;
      },
    });
  }
}

export const notices: string[] = [];
export class Notice { constructor(message: string) { notices.push(message); } setMessage() { return this; } hide() {} }
export const modals: Modal[] = [];
export class Modal { contentEl = element(); constructor(public app: App) {} setTitle() { return this; } open() { modals.push(this); } close() {} }
const element = (): never => ({ createEl: element, createSpan: element, empty() {}, setText() {}, addClass() {}, setAttr() {} }) as never;
export class Setting {}
export class PluginSettingTab { containerEl = { isConnected: false }; constructor(public app: App) {} }
export class FileSystemAdapter {}
export const Platform = { isMobile: false, isDesktopApp: false };
export const normalizePath = (path: string) => path;
export const debounce = () => Object.assign(() => {}, { cancel() {} });

export class Plugin {
  saved: unknown = null;
  constructor(public app: App) {}
  async loadData() { return this.saved === null ? null : JSON.parse(JSON.stringify(this.saved)); }
  async saveData(data: unknown) { this.saved = JSON.parse(JSON.stringify(data)); }
  addCommand() {} addSettingTab() {} registerObsidianProtocolHandler() {} registerDomEvent() {} registerEvent() {} registerInterval() {}
  addStatusBarItem() { return element(); }
}

/** Panne simulée : renvoie true pour couper la requête avant (ou après) son envoi. */
export const network: { cut: ((url: string, method: string) => "before" | "after" | null) | null; count: number } = { cut: null, count: 0 };
export async function requestUrl(o: { url: string; method?: string; headers?: Record<string, string>; contentType?: string; body?: string | ArrayBuffer }) {
  const cut = network.cut?.(o.url, o.method ?? "GET") ?? null;
  if (cut === "before") throw new Error("net::ERR_INTERNET_DISCONNECTED");
  network.count += 1;
  const response = await fetch(o.url, { method: o.method, headers: { ...o.headers, ...(o.contentType ? { "Content-Type": o.contentType } : {}) }, body: o.body });
  const arrayBuffer = await response.arrayBuffer();
  if (cut === "after") throw new Error("net::ERR_CONNECTION_RESET");
  return { status: response.status, arrayBuffer, get text() { return new TextDecoder().decode(arrayBuffer); } };
}
