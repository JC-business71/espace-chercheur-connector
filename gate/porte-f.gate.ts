import { createHash, randomBytes } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import ConnectorPlugin from "../src/main";
import type { ConnectorData } from "../src/settings";
import { App, modals, network, notices, TFile } from "./obsidian";

// Porte F (audit 09) : scénarios de panne et de concurrence, en local, avec
// des données fictives et un utilisateur supprimé à la fin.

const SERVER = "http://localhost:3000";
const url = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const admin = createClient(url, process.env.SUPABASE_SECRET_KEY!, { auth: { persistSession: false } });
const run = Date.now().toString(36);
const users: string[] = [];
const b64 = (b: Buffer) => b.toString("base64url");
const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
const png = (label: string, size = 0) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(label), Buffer.alloc(size, 7)]);

type Account = { id: string; web: SupabaseClient };
async function account(name: string): Promise<Account> {
  const email = `porte-f-${name}-${run}@exemple.test`;
  const password = `PorteF${run}Aa9`;
  const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (error) throw error;
  users.push(data.user.id);
  const web = createClient(url, process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!, { auth: { persistSession: false } });
  const signed = await web.auth.signInWithPassword({ email, password });
  if (signed.error) throw signed.error;
  return { id: data.user.id, web };
}

/** Association réelle d'un appareil (OAuth + ticket), par les routes du site. */
async function tokensFor(user: Account, label: string) {
  const verifier = b64(randomBytes(32));
  const start = await fetch(`${SERVER}/api/v1/obsidian/authorize?state=${b64(randomBytes(24))}&code_challenge=${b64(createHash("sha256").update(verifier).digest())}`, { redirect: "manual" });
  const step = await fetch(start.headers.get("location")!, { redirect: "manual" });
  const id = new URL(step.headers.get("location")!).searchParams.get("authorization_id")!;
  const ticket = b64(randomBytes(32));
  await user.web.from("obsidian_pairing_tickets").insert({ secret_hash: sha(ticket) });
  const details = await user.web.auth.oauth.getAuthorizationDetails(id);
  const back = details.data && "client" in details.data ? (await user.web.auth.oauth.approveAuthorization(id, { skipBrowserRedirect: true })).data!.redirect_url : (details.data as { redirect_url: string }).redirect_url;
  const post = (path: string, body: unknown, token?: string) =>
    fetch(`${SERVER}/api/v1/obsidian${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  const tokens = (await (await post("/token", { grant_type: "authorization_code", code: new URL(back).searchParams.get("code"), code_verifier: verifier })).json()) as { access_token: string; refresh_token: string };
  const connected = await post("/connections", { device_label: label, pairing_ticket: ticket }, tokens.access_token);
  expect(connected.status).toBe(201);
  return { tokens, connectionId: ((await connected.json()) as { connection: { id: string } }).connection.id };
}

type Device = { app: App; plugin: ConnectorPlugin; sync(): Promise<void>; write(path: string, data: string | Uint8Array): Promise<void>; remove(path: string): Promise<void>; move(from: string, to: string): Promise<void>; text(path: string): string | null; hash(path: string): string | null; paths(): string[] };

async function device(user: Account, label: string, vaultKey: string, extra: Partial<ConnectorData> = {}): Promise<Device> {
  const app = new App();
  const plugin = new ConnectorPlugin(app as never, {} as never);
  const { tokens, connectionId } = await tokensFor(user, label);
  for (const kind of ["access", "refresh"] as const) app.secretStorage.setSecret(`espace-chercheur-${vaultKey}-${kind}`, tokens[`${kind}_token`]);
  (plugin as unknown as { saved: unknown }).saved = { serverUrl: SERVER, vaultKey, deviceLabel: label, connectionId, folders: ["R"], autoSync: true, receive: true, attachments: true, deletePolicy: "trash_remote", ...extra };
  await plugin.onload();
  const file = (path: string) => { const f = app.vault.getAbstractFileByPath(path); return f instanceof TFile ? f : null; };
  return {
    app, plugin,
    sync: () => plugin.syncNow(),
    async write(path, data) {
      const buffer = typeof data === "string" ? data : (new Uint8Array(data).buffer as ArrayBuffer);
      const existing = file(path);
      if (existing) await app.vault.modifyBinary(existing, buffer);
      else await app.vault.createBinary(path, buffer as ArrayBuffer);
    },
    remove: async (path) => { await app.vault.trash(file(path)!); },
    move: (from, to) => app.vault.rename(file(from)!, to),
    text: (path) => { const f = file(path); return f ? new TextDecoder().decode(f.bytes) : null; },
    hash: (path) => { const f = file(path); return f ? sha(f.bytes) : null; },
    paths: () => app.vault.getFiles().map((f) => f.path).sort(),
  };
}

const notesOf = async (user: Account) => (await user.web.from("obsidian_notes").select("id, relative_path, content, version, deleted_at").order("relative_path")).data!;
const filesOf = async (user: Account) => (await user.web.from("obsidian_attachments").select("id, relative_path, content_hash, version, deleted_at").order("relative_path")).data!;
const live = <T extends { relative_path: string; deleted_at: string | null }>(rows: T[]) => rows.filter((r) => !r.deleted_at).map((r) => r.relative_path);

beforeAll(() => {
  (globalThis as { window?: unknown }).window = { setInterval: () => 0, open: () => null };
});
afterEach(() => { network.cut = null; modals.length = 0; });
afterAll(async () => {
  const paths: string[] = [];
  for (const id of users) {
    const { data } = await admin.from("obsidian_attachments").select("storage_path").eq("owner_id", id);
    paths.push(...(data ?? []).map((row) => row.storage_path as string));
    await admin.auth.admin.deleteUser(id);
  }
  if (paths.length > 0) await admin.storage.from("obsidian-attachments").remove(paths);
});

describe("porte F", () => {
  it("envoi, seconds contenus identiques ignorés, fichiers hors dossier ou non cités jamais envoyés", async () => {
    const user = await account("envoi");
    const pc = await device(user, "PC", crypto.randomUUID());
    await pc.write("R/Note.md", "# Note\n![[schéma.png]] [[rapport.pdf]] ![[secret.png]] ![[film.mp4]]\n");
    await pc.write("R/schéma.png", png("schéma"));
    await pc.write("R/jamais cité.png", png("x"));
    await pc.write("R/rapport.pdf", Buffer.from("%PDF-1.7\nfictif\n%%EOF\n"));
    await pc.write("R/film.mp4", Buffer.from("film"));
    await pc.write("Privé/secret.png", png("secret"));
    await pc.sync();
    expect(live(await filesOf(user))).toEqual(["R/rapport.pdf", "R/schéma.png"]);
    const before = network.count;
    await pc.sync();
    // Rien ne change : deux lectures de réception, leurs accusés éventuels, aucun envoi.
    expect(network.count - before).toBeLessThanOrEqual(3);
    expect((await filesOf(user)).map((f) => f.version)).toEqual([1, 1]);
    // Faux contenu : refusé par le serveur, une seule fois.
    await pc.write("R/schéma.png", Buffer.from("MZ faux"));
    await pc.sync();
    expect((await filesOf(user)).find((f) => f.relative_path === "R/schéma.png")?.content_hash).toBe(sha(png("schéma")));
    expect(notices.some((n) => n.includes("type de fichier non pris en charge"))).toBe(true);
  });

  it("deux appareils : réception, renommage et modification, conflit de fichier sans écrasement", async () => {
    const user = await account("deux");
    const key = crypto.randomUUID();
    const pc = await device(user, "PC", key);
    const tel = await device(user, "Téléphone", key);
    await pc.write("R/A.md", "# A\n![[a.png]]\n");
    await pc.write("R/a.png", png("1"));
    await pc.sync();
    await tel.sync();
    expect(tel.paths()).toEqual(["R/A.md", "R/a.png"]);
    expect(tel.hash("R/a.png")).toBe(sha(png("1")));

    // Renommer et modifier, note et fichier : même identité, suivis sur l'autre appareil.
    const [idNote, idFile] = [(await notesOf(user))[0]!.id, (await filesOf(user))[0]!.id];
    await pc.move("R/a.png", "R/figures/a.png");
    await pc.write("R/figures/a.png", png("2"));
    await pc.move("R/A.md", "R/B.md");
    await pc.write("R/B.md", "# B\n![[figures/a.png]] ![[a.png]]\n");
    await pc.sync();
    expect((await notesOf(user)).map((n) => [n.id, n.relative_path, n.version])).toEqual([[idNote, "R/B.md", 2]]);
    expect((await filesOf(user)).map((f) => [f.id, f.relative_path, f.version])).toEqual([[idFile, "R/figures/a.png", 2]]);
    await tel.sync();
    expect(tel.paths()).toEqual(["R/B.md", "R/figures/a.png"]);
    expect(tel.hash("R/figures/a.png")).toBe(sha(png("2")));

    // Les deux changent le même fichier.
    await pc.write("R/figures/a.png", png("pc"));
    await tel.write("R/figures/a.png", png("tel"));
    await pc.sync();
    await tel.sync();
    expect(tel.hash("R/figures/a.png")).toBe(sha(png("tel")));
    const copy = tel.paths().find((p) => p.includes("conflit Espace Chercheur"))!;
    expect(tel.hash(copy)).toBe(sha(png("pc")));
    expect((await filesOf(user)).map((f) => f.content_hash)).toEqual([sha(png("pc"))]);
    const requests = network.count;
    await tel.sync();
    expect(network.count - requests).toBeLessThanOrEqual(4); // Pas de renvoi en boucle.
    // Choix sur le site : garder Espace Chercheur ; l'ancien fichier reste à côté.
    const open = async () => (await user.web.from("obsidian_attachment_conflicts").select("id").eq("status", "open")).data!;
    const resolve = async (choice: string) => expect((await admin.rpc("obsidian_resolve_attachment_conflict", { p_owner: user.id, p_conflict: (await open())[0]!.id, p_choice: choice })).data).toBe("ok");
    expect(await open()).toHaveLength(1);
    await resolve("keep_espace_chercheur");
    await tel.sync();
    expect(tel.hash("R/figures/a.png")).toBe(sha(png("pc")));
    expect(tel.hash(tel.paths().find((p) => p.includes("version Obsidian"))!)).toBe(sha(png("tel")));
    expect(tel.plugin.data.fileConflictHashes).toEqual({});

    // Puis « garder Obsidian » : l'autre appareil reçoit la version retenue.
    await pc.write("R/figures/a.png", png("pc2"));
    await tel.write("R/figures/a.png", png("tel2"));
    await pc.sync();
    await tel.sync();
    await resolve("keep_obsidian");
    await tel.sync();
    await pc.sync();
    expect([pc, tel].map((d) => d.hash("R/figures/a.png"))).toEqual([sha(png("tel2")), sha(png("tel2"))]);
    expect(live(await filesOf(user))).toEqual(["R/figures/a.png"]); // Copies jamais envoyées.
  });

  it("hors ligne des deux côtés, puis supprimer contre modifier", async () => {
    const user = await account("horsligne");
    const key = crypto.randomUUID();
    const pc = await device(user, "PC", key);
    const tel = await device(user, "Téléphone", key);
    for (const n of [1, 2]) { await pc.write(`R/N${n}.md`, `# ${n}\n![[f${n}.png]]\n`); await pc.write(`R/f${n}.png`, png(`f${n}`)); }
    await pc.sync();
    await tel.sync();

    network.cut = () => "before";
    await pc.write("R/N1.md", "# 1 pc\n![[f1.png]]\n");
    await tel.write("R/N2.md", "# 2 tel\n![[f2.png]]\n");
    await pc.sync();
    await tel.sync();
    expect(pc.plugin.data.lastError).toBe("serveur injoignable");
    network.cut = null;
    for (const d of [pc, tel, pc]) await d.sync();
    for (const d of [pc, tel]) expect([d.text("R/N1.md"), d.text("R/N2.md")]).toEqual(["# 1 pc\n![[f1.png]]\n", "# 2 tel\n![[f2.png]]\n"]);

    // PC supprime, téléphone modifie (envoyé d'abord) : rien n'est perdu.
    await tel.write("R/N1.md", "# 1 à garder\n![[f1.png]]\n");
    await tel.write("R/f1.png", png("f1 à garder"));
    await tel.sync();
    await pc.remove("R/N1.md");
    await pc.remove("R/f1.png");
    await pc.sync();
    await pc.sync();
    expect(live(await notesOf(user))).toEqual(["R/N1.md", "R/N2.md"]);
    expect(live(await filesOf(user))).toEqual(["R/f1.png", "R/f2.png"]);
    expect(pc.text("R/N1.md")).toBe("# 1 à garder\n![[f1.png]]\n");
    expect(pc.hash("R/f1.png")).toBe(sha(png("f1 à garder")));

    // PC supprime (envoyé d'abord), téléphone a modifié : son fichier reste.
    await pc.remove("R/N2.md");
    await pc.remove("R/f2.png");
    await tel.write("R/N2.md", "# 2 encore\n![[f2.png]]\n");
    await tel.write("R/f2.png", png("f2 encore"));
    await pc.sync();
    await tel.sync();
    await tel.sync();
    expect(tel.text("R/N2.md")).toBe("# 2 encore\n![[f2.png]]\n");
    expect(tel.hash("R/f2.png")).toBe(sha(png("f2 encore")));

    // Suppression simple : propagée à la corbeille de l'autre Vault.
    await tel.remove("R/f1.png");
    await tel.sync();
    await pc.sync();
    expect(pc.app.vault.trashed).toContain("R/f1.png");
  });

  it("coupures en plein lot : reprise sans perte ni doublon", async () => {
    const user = await account("coupure");
    const pc = await device(user, "PC", crypto.randomUUID());
    const N = 12;
    for (let i = 0; i < N; i += 1) { await pc.write(`R/n${i}.md`, `# ${i}\n![[i${i}.png]]\n`); await pc.write(`R/i${i}.png`, png(`image ${i}`, 50_000)); }
    // Une requête sur trois échoue, avant l'envoi ou après (réponse perdue).
    let n = 0;
    network.cut = () => ((n += 1) % 3 === 0 ? (n % 2 === 0 ? "before" : "after") : null);
    for (let i = 0; i < 40; i += 1) await pc.sync();
    network.cut = null;
    await pc.sync();
    const files = await filesOf(user);
    expect(files.map((f) => f.relative_path)).toHaveLength(N);
    expect(files.every((f) => f.version === 1)).toBe(true);
    for (const f of files) expect(f.content_hash).toBe(pc.hash(f.relative_path));
    expect((await notesOf(user)).every((note) => note.version === 1)).toBe(true);
    expect(pc.plugin.data.fileQueue).toEqual([]);
    expect((await user.web.from("obsidian_attachment_conflicts").select("id")).data).toEqual([]);
  });

  it("garde-fou : notes et fichiers supprimés comptés ensemble", async () => {
    const user = await account("masse");
    const pc = await device(user, "PC", crypto.randomUUID());
    for (let i = 0; i < 11; i += 1) { await pc.write(`R/n${i}.md`, `![[i${i}.png]]\n`); await pc.write(`R/i${i}.png`, png(`${i}`)); }
    await pc.sync();
    for (let i = 0; i < 11; i += 1) { await pc.remove(`R/n${i}.md`); await pc.remove(`R/i${i}.png`); }
    await pc.sync();
    expect(modals).toHaveLength(1);
    expect([live(await notesOf(user)).length, live(await filesOf(user)).length]).toEqual([11, 11]);
    (modals[0] as unknown as { onConfirm(): void }).onConfirm();
    await expect.poll(async () => [live(await notesOf(user)).length, live(await filesOf(user)).length], { timeout: 30_000 }).toEqual([0, 0]);
  });

  it("changement de version : données de la 0.3.1 reprises, pièces jointes toujours coupées", async () => {
    const user = await account("version");
    const pc = await device(user, "PC", crypto.randomUUID(), { attachments: undefined });
    await pc.write("R/A.md", "![[a.png]]\n");
    await pc.write("R/a.png", png("a"));
    await pc.sync();
    const old = { ...(pc.plugin.data as unknown as Record<string, unknown>) };
    for (const name of Object.keys(old)) if (name.startsWith("file") || name === "attachments") delete old[name];
    old.foldersSent = JSON.stringify([["R"], "trash_remote", "two_way"]); // Clé de la 0.3.1.
    (pc.plugin as unknown as { saved: unknown }).saved = old;
    await pc.plugin.onload();
    await pc.sync();
    expect(pc.plugin.data.attachments).toBe(false);
    expect(await filesOf(user)).toEqual([]);
    expect((await notesOf(user)).map((note) => note.version)).toEqual([1]);
    await pc.plugin.setAttachments(true);
    await pc.sync();
    await expect.poll(async () => live(await filesOf(user)), { timeout: 20_000 }).toEqual(["R/a.png"]);
  });

  it("reconnexion à un autre compte : suivi repris à zéro, Vault local intact", async () => {
    const first = await account("compte-a");
    const key = crypto.randomUUID();
    const pc = await device(first, "PC", key);
    await pc.write("R/A.md", "![[a.png]]\n");
    await pc.write("R/a.png", png("a"));
    await pc.sync();
    const known = { ...(pc.plugin.data as unknown as Record<string, unknown>) };
    const second = await account("compte-b");
    const { tokens, connectionId } = await tokensFor(second, "PC");
    for (const kind of ["access", "refresh"] as const) pc.app.secretStorage.setSecret(`espace-chercheur-${key}-${kind}`, tokens[`${kind}_token`]);
    (pc.plugin as unknown as { saved: unknown }).saved = { ...known, connectionId };
    await pc.plugin.onload();
    await pc.sync();
    expect(pc.plugin.data.lastError).toBeNull();
    expect(pc.plugin.data.vaultId).not.toBe(known.vaultId);
    expect([live(await notesOf(second)), live(await filesOf(second))]).toEqual([["R/A.md"], ["R/a.png"]]);
    expect([live(await notesOf(first)), live(await filesOf(first))]).toEqual([["R/A.md"], ["R/a.png"]]);
    expect(pc.paths()).toEqual(["R/A.md", "R/a.png"]);
  });

  it("Vault de 5 000 notes et 100 fichiers", async () => {
    const user = await account("5000");
    const pc = await device(user, "PC", crypto.randomUUID());
    for (let i = 0; i < 5000; i += 1) await pc.write(`R/d${i % 50}/note ${i}.md`, `---\ntags: [t${i % 7}]\n---\n# Note ${i}\n${i < 100 ? `![[fig ${i}.png]]` : "texte"}\n${"Contenu fictif. ".repeat(40)}`);
    for (let i = 0; i < 100; i += 1) await pc.write(`R/fig ${i}.png`, png(`${i}`, 20_000));
    let started = Date.now();
    for (let i = 0; i < 5 && pc.plugin.data.lastSyncAt === null; i += 1) await pc.sync();
    console.info(`[porte F] 5 000 notes et 100 fichiers envoyés en ${Math.round((Date.now() - started) / 1000)} s`);
    expect(pc.plugin.data.lastError).toBeNull();
    const count = async (table: string) => (await user.web.from(table).select("id", { count: "exact", head: true })).count;
    expect([await count("obsidian_notes"), await count("obsidian_attachments")]).toEqual([5000, 100]);
    started = Date.now();
    const requests = network.count;
    await pc.write("R/d1/note 1.md", "# modifiée\n");
    await pc.sync();
    console.info(`[porte F] synchronisation suivante : ${((Date.now() - started) / 1000).toFixed(1)} s, ${network.count - requests} requêtes`);
    expect((await user.web.from("obsidian_notes").select("version").eq("relative_path", "R/d1/note 1.md").single()).data?.version).toBe(2);
  });
});
