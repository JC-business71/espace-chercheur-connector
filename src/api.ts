import { requestUrl, type App } from "obsidian";
import { isStorageUrl } from "./server-url";

// Client de l'API Espace Chercheur (/api/v1/obsidian). Seule exception : le
// contenu des pièces jointes passe directement par le stockage (Supabase), à
// une adresse signée que le serveur donne pour un seul fichier ; aucun jeton
// n'y est envoyé. Jetons rangés dans SecretStorage (trousseau d'Obsidian),
// jamais dans data.json.

export class NotConnectedError extends Error {
  constructor(public readonly reason: "missing" | "expired" | "revoked") {
    super(reason);
  }
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
  ) {
    super(code);
  }
}

export type Tokens = { access_token: string; refresh_token: string; expires_in: number };

type Json = Record<string, unknown>;

/** Identifiants de SecretStorage : minuscules, chiffres et tirets, propres au Vault. */
function secretIds(vaultKey: string) {
  return { access: `espace-chercheur-${vaultKey}-access`, refresh: `espace-chercheur-${vaultKey}-refresh` };
}

export class TokenStore {
  constructor(
    private readonly app: App,
    private readonly vaultKey: () => string,
  ) {}

  get access(): string | null {
    return this.app.secretStorage.getSecret(secretIds(this.vaultKey()).access) || null;
  }
  get refresh(): string | null {
    return this.app.secretStorage.getSecret(secretIds(this.vaultKey()).refresh) || null;
  }
  save(tokens: Tokens) {
    const ids = secretIds(this.vaultKey());
    this.app.secretStorage.setSecret(ids.access, tokens.access_token);
    this.app.secretStorage.setSecret(ids.refresh, tokens.refresh_token);
  }
  /** L'API n'offre pas de suppression : la valeur est vidée. */
  clear() {
    const ids = secretIds(this.vaultKey());
    this.app.secretStorage.setSecret(ids.access, "");
    this.app.secretStorage.setSecret(ids.refresh, "");
  }
}

export class ApiClient {
  constructor(
    private readonly serverUrl: () => string,
    private readonly tokens: TokenStore,
    private readonly onDisconnected: (reason: NotConnectedError["reason"]) => Promise<void>,
  ) {}

  private url(path: string) {
    return `${this.serverUrl()}/api/v1/obsidian${path}`;
  }

  /** Requête sans jeton (échange du code, renouvellement). */
  async publicPost(path: string, body: Json): Promise<{ status: number; json: Json }> {
    const response = await requestUrl({
      url: this.url(path),
      method: "POST",
      contentType: "application/json",
      body: JSON.stringify(body),
      throw: false,
    });
    return { status: response.status, json: parseJson(response.text) };
  }

  private async renew(): Promise<boolean> {
    const refresh = this.tokens.refresh;
    if (!refresh) return false;
    const { status, json } = await this.publicPost("/token", { grant_type: "refresh_token", refresh_token: refresh });
    if (status !== 200 || typeof json.access_token !== "string" || typeof json.refresh_token !== "string") return false;
    this.tokens.save(json as unknown as Tokens);
    return true;
  }

  private async disconnect(reason: NotConnectedError["reason"]): Promise<never> {
    this.tokens.clear();
    await this.onDisconnected(reason);
    throw new NotConnectedError(reason);
  }

  /** Requête authentifiée ; renouvelle le jeton une fois s'il a expiré. */
  async call(method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: Json): Promise<{ status: number; json: Json }> {
    const send = async (token: string) => {
      const response = await requestUrl({
        url: this.url(path),
        method,
        headers: { Authorization: `Bearer ${token}`, "X-Plugin-Version": "0.4.0" },
        contentType: body === undefined ? undefined : "application/json",
        body: body === undefined ? undefined : JSON.stringify(body),
        throw: false,
      });
      return { status: response.status, json: parseJson(response.text) };
    };

    const access = this.tokens.access;
    if (!access) throw new NotConnectedError("missing");
    let result = await send(access);
    if (result.status === 401) {
      if (!(await this.renew())) return this.disconnect("expired");
      result = await send(this.tokens.access ?? "");
    }
    if (result.status === 401) return this.disconnect("expired");
    if (result.status === 403 && result.json.error === "connection_revoked") return this.disconnect("revoked");
    if (result.status >= 400) throw new ApiError(result.status, typeof result.json.error === "string" ? result.json.error : "server_error");
    return result;
  }
}

/** Dépose un fichier à l'adresse signée (sans jeton). */
export async function putFile(url: unknown, contentType: string, bytes: ArrayBuffer): Promise<void> {
  if (!isStorageUrl(url)) throw new ApiError(500, "server_error");
  const response = await requestUrl({ url, method: "PUT", contentType, body: bytes, throw: false });
  if (response.status >= 400) throw new ApiError(response.status, "upload_failed");
}

/** Lit un fichier à l'adresse signée (sans jeton). */
export async function getFile(url: unknown): Promise<ArrayBuffer> {
  if (!isStorageUrl(url)) throw new ApiError(500, "server_error");
  const response = await requestUrl({ url, method: "GET", throw: false });
  if (response.status >= 400) throw new ApiError(response.status, "download_failed");
  return response.arrayBuffer;
}

function parseJson(text: string): Json {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" ? (value as Json) : {};
  } catch {
    return {};
  }
}
