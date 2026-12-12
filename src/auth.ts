import type { ObsidianProtocolData } from "obsidian";
import type { ApiClient, TokenStore, Tokens } from "./api";
import { codeChallenge, randomToken, sameSecret } from "./pkce";

// Association OAuth 2.1 avec PKCE (OB-1). Le vérificateur et l'état restent
// en mémoire, jamais écrits sur disque. Le navigateur passe par Espace
// Chercheur (consentement, double authentification), puis la page relais
// renvoie vers obsidian://espace-chercheur-auth avec le code, l'état et le
// ticket d'association (OB-6).

export const PROTOCOL_ACTION = "espace-chercheur-auth";
const PENDING_TTL_MS = 10 * 60 * 1000;
const TICKET = /^[A-Za-z0-9_-]{43}$/;

type Pending = { state: string; verifier: string; startedAt: number };

export type AssociationResult =
  | { status: "connected"; connectionId: string }
  | { status: "refused" }
  | { status: "error"; message: string };

export class Association {
  private pending: Pending | null = null;

  constructor(
    private readonly api: ApiClient,
    private readonly tokens: TokenStore,
    private readonly serverUrl: () => string,
  ) {}

  /** Adresse à ouvrir dans le navigateur. */
  async start(): Promise<string> {
    const verifier = randomToken(32);
    const state = randomToken(24);
    this.pending = { state, verifier, startedAt: Date.now() };
    const url = new URL(`${this.serverUrl()}/api/v1/obsidian/authorize`);
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", await codeChallenge(verifier));
    return url.toString();
  }

  /** Retour obsidian://espace-chercheur-auth?state=…&code=…&ticket=… */
  async complete(params: ObsidianProtocolData, deviceLabel: string): Promise<AssociationResult> {
    const pending = this.pending;
    this.pending = null;
    if (!pending || Date.now() - pending.startedAt > PENDING_TTL_MS) {
      return { status: "error", message: "Aucune connexion en cours, ou demande expirée. Cliquez de nouveau sur « Connecter »." };
    }
    if (typeof params.state !== "string" || !sameSecret(params.state, pending.state)) {
      return { status: "error", message: "Ce retour ne correspond pas à la demande en cours. Relancez la connexion." };
    }
    if (params.error) return { status: "refused" };
    if (typeof params.code !== "string" || typeof params.ticket !== "string" || !TICKET.test(params.ticket)) {
      return { status: "error", message: "Le lien de retour est incomplet. Relancez la connexion." };
    }

    const exchange = await this.api.publicPost("/token", { grant_type: "authorization_code", code: params.code, code_verifier: pending.verifier });
    if (exchange.status !== 200 || typeof exchange.json.access_token !== "string") {
      return { status: "error", message: "L'autorisation a expiré ou a déjà servi. Relancez la connexion." };
    }
    this.tokens.save(exchange.json as unknown as Tokens);

    try {
      const { json } = await this.api.call("POST", "/connections", { device_label: deviceLabel, pairing_ticket: params.ticket });
      const connection = json.connection as { id?: unknown } | undefined;
      if (typeof connection?.id !== "string") throw new Error("réponse inattendue");
      return { status: "connected", connectionId: connection.id };
    } catch {
      this.tokens.clear();
      return { status: "error", message: "L'appareil n'a pas pu être enregistré (ticket expiré ou déjà utilisé). Relancez la connexion." };
    }
  }
}
