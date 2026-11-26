import { createServer, type IncomingMessage } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { useState } from "react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { StandardMerkleTree } from "@openzeppelin/merkle-tree";
import {
  BaseError, ContractFunctionRevertedError, createPublicClient, defineChain, getAddress, http,
  parseAbi, type HttpTransportConfig, type PublicClient,
} from "viem";
import packageJson from "../package.json";

// Browser: parse the proof and verify it against the root returned by the server.

export type Hex = `0x${string}`;

/**
 * Proof package pasted into the verifier — exactly what the investor app's
 * "Download proof" and merkle-service's `POST /proofs` produce.
 *
 * Everything that identifies the claim (`wallet`, `isin`, `timestamp`) comes from
 * here, so a valid result proves "this document is anchored", and the result shows
 * which wallet, ISIN and snapshot it describes. The root is never taken from here:
 * it is read from the chain, so nothing in the payload can make a forged balance pass.
 */
export type ProofPayload = {
  isin: string;
  wallet: Hex;
  balance: string; // uint256 as a decimal string
  timestamp: number; // snapshot timestamp (epoch seconds)
  proof: Hex[];
  root?: Hex; // informational
  blockNumber?: number; // informational
  leafEncoding?: string[]; // optional override of LEAF_ENCODING
};

/** Response from POST /api/root. */
export type RootLookupResult =
  | { found: true; root: Hex; blockNumber: number; timestamp: number }
  | { found: false }
  | { error: string };

/** Parse + shape-validate a pasted JSON string into a ProofPayload. Throws on invalid input. */
export function parseProofPayload(raw: string): ProofPayload {
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    throw new Error("Proof payload is not valid JSON.");
  }
  if (typeof obj !== "object" || obj === null) {
    throw new Error("Proof payload must be a JSON object.");
  }
  const p = obj as Record<string, unknown>;

  for (const field of ["isin", "wallet", "balance"]) {
    if (p[field] === undefined || p[field] === null || p[field] === "") {
      throw new Error(`Proof payload is missing "${field}".`);
    }
  }

  // `snapshotTimestamp` is what the merkle-service issues; `timestamp` is also
  // accepted so older saved payloads still verify.
  const rawTimestamp = p.snapshotTimestamp ?? p.timestamp;
  if (rawTimestamp === undefined || rawTimestamp === null) {
    throw new Error('Proof payload is missing "snapshotTimestamp".');
  }
  const timestamp = Number(rawTimestamp);
  if (!Number.isFinite(timestamp) || timestamp < 0) {
    throw new Error('"snapshotTimestamp" must be a non-negative number.');
  }

  if (!Array.isArray(p.proof) || p.proof.some((x) => typeof x !== "string")) {
    throw new Error('Proof payload must contain a "proof" array of hex strings.');
  }

  return {
    isin: String(p.isin),
    wallet: String(p.wallet) as Hex,
    balance: String(p.balance),
    timestamp,
    proof: p.proof as Hex[],
    root: p.root as Hex | undefined,
    blockNumber:
      p.blockNumber === undefined ? undefined : Number(p.blockNumber),
    leafEncoding: p.leafEncoding as string[] | undefined,
  };
}

/**
 * Render a snapshot timestamp as a readable instant.
 *
 * Always UTC, always the same shape. Deliberately not `toLocaleString()`: this is
 * a verification tool, so two people checking the same proof must read the same
 * instant, and a server-rendered locale that disagrees with the browser's would
 * also produce a hydration mismatch.
 *
 * Returns null for anything unparseable, so callers can fall back to showing the
 * raw number rather than printing "Invalid Date".
 */
const pad = (n: number) => String(n).padStart(2, "0");

export function formatSnapshotTime(epochSeconds: number): string | null {
  if (!Number.isFinite(epochSeconds) || epochSeconds < 0) return null;

  const d = new Date(epochSeconds * 1000);
  if (Number.isNaN(d.getTime())) return null;

  return (
    `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} UTC`
  );
}

/** `1790114400 (2026-09-23 17:00:00 UTC)`, or just the number if it will not parse. */
export function withSnapshotTime(epochSeconds: number): string {
  const formatted = formatSnapshotTime(epochSeconds);
  return formatted ? `${epochSeconds} (${formatted})` : String(epochSeconds);
}

/**
 * THE cross-component leaf convention.
 *
 * A leaf is `(ISIN, wallet, balance)` encoded as `(string, address, uint256)`
 * and hashed with OpenZeppelin's StandardMerkleTree scheme (double keccak256).
 *
 * The Merkle Service that publishes roots MUST build its tree with exactly this
 * encoding and value ordering, otherwise proofs will not verify here. This is
 * the single source of truth for that convention in the PoC.
 */
export const LEAF_ENCODING = ["string", "address", "uint256"] as const;

export type LeafValues = [isin: string, wallet: string, balance: string];

export function buildLeaf(isin: string, wallet: string, balance: string): LeafValues {
  return [isin, wallet, balance];
}

/**
 * Verify a proof against a root using the standard leaf encoding.
 * Runs entirely locally (no network) so verification is independent of any service.
 */
export function verifyProof(
  root: Hex,
  isin: string,
  wallet: string,
  balance: string,
  proof: Hex[],
  encoding: readonly string[] = LEAF_ENCODING,
): boolean {
  return StandardMerkleTree.verify(
    root,
    encoding as string[],
    buildLeaf(isin, wallet, balance),
    proof,
  );
}

/**
 * Best-effort computation of the standard leaf hash, for display/inspection only.
 * Returns null if it cannot be computed (never throws).
 */
export function computeLeafHash(
  isin: string,
  wallet: string,
  balance: string,
  encoding: readonly string[] = LEAF_ENCODING,
): Hex | null {
  try {
    const value = buildLeaf(isin, wallet, balance);
    const tree = StandardMerkleTree.of([value], encoding as string[]);
    return tree.leafHash(value) as Hex;
  } catch {
    return null;
  }
}

type Outcome = {
  ok: boolean;
  title: string;
  reason?: string;
  warnings: string[];
  details: Record<string, string>;
};

const SAMPLE = `{
  "isin": "PLABCD0000015",
  "wallet": "0x...",
  "balance": "1000",
  "snapshotTimestamp": 1735680000,
  "proof": ["0x...", "0x..."]
}`;

function VerifierForm() {
  const [payloadText, setPayloadText] = useState("");
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);

  async function onVerify(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setOutcome(null);
    try {
      setOutcome(await verify(payloadText));
    } catch (err) {
      setOutcome({
        ok: false,
        title: "Could not verify",
        reason: err instanceof Error ? err.message : String(err),
        warnings: [],
        details: {},
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="panel" onSubmit={onVerify}>
      <label htmlFor="payload">Proof payload (JSON)</label>
      <textarea
        id="payload"
        placeholder={SAMPLE}
        value={payloadText}
        onChange={(e) => setPayloadText(e.target.value)}
      />
      <p className="hint">
        Paste the proof exactly as downloaded. The wallet, ISIN, balance and snapshot
        come from it; the root is read from the chain. Check that the result shows the
        wallet, ISIN and snapshot you expect.
      </p>

      <button type="submit" disabled={busy}>
        {busy ? "Verifying…" : "Verify"}
      </button>

      {outcome ? <Result outcome={outcome} /> : null}
    </form>
  );
}

function Result({ outcome }: { outcome: Outcome }) {
  return (
    <div className={`result ${outcome.ok ? "ok" : "err"}`}>
      <h2>
        {outcome.ok ? "✅ " : "❌ "}
        {outcome.title}
      </h2>
      {outcome.reason ? <div>{outcome.reason}</div> : null}
      {Object.keys(outcome.details).length > 0 ? (
        <dl className="kv">
          {Object.entries(outcome.details).map(([k, v]) => (
            <div style={{ display: "contents" }} key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {outcome.warnings.map((w, i) => (
        <div className="warn" key={i}>
          ⚠ {w}
        </div>
      ))}
    </div>
  );
}

async function verify(payloadText: string): Promise<Outcome> {
  const warnings: string[] = [];

  // 1. Parse payload. It names the claim: wallet, ISIN, balance and snapshot.
  const payload = parseProofPayload(payloadText);
  const { wallet, isin, timestamp } = payload;

  // 2. Read the anchored root from the chain (server-side).
  const res = await fetch("/api/root", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ timestamp }),
  });
  const lookup = (await res.json()) as RootLookupResult;

  if ("error" in lookup) {
    throw new Error(`Chain read failed: ${lookup.error}`);
  }
  if (!lookup.found) {
    return {
      ok: false,
      title: "No root anchored at that timestamp",
      reason: `The registry has no root published for timestamp ${withSnapshotTime(timestamp)}. The payload's snapshotTimestamp must match a published snapshot exactly.`,
      warnings,
      details: {},
    };
  }

  const onChainRoot = lookup.root as Hex;

  // 3. Verify the proof locally against the on-chain root.
  const leafHash = computeLeafHash(isin, wallet, payload.balance, payload.leafEncoding);
  const valid = verifyProof(
    onChainRoot,
    isin,
    wallet,
    payload.balance,
    payload.proof,
    payload.leafEncoding,
  );

  if (payload.root && payload.root.toLowerCase() !== onChainRoot.toLowerCase()) {
    warnings.push(
      "The payload's 'root' differs from the on-chain root; verification uses the on-chain root.",
    );
  }

  const details: Record<string, string> = {
    "On-chain root": onChainRoot,
    "Snapshot timestamp": withSnapshotTime(lookup.timestamp),
    "Snapshot block": String(lookup.blockNumber),
    Leaf: `("${isin}", ${wallet}, ${payload.balance})`,
  };
  if (leafHash) details["Leaf hash"] = leafHash;

  if (valid) {
    return {
      ok: true,
      title: "Proof is valid",
      reason: `Confirmed: wallet ${wallet} held ${payload.balance} of ${isin} at the anchored snapshot.`,
      warnings,
      details,
    };
  }
  return {
    ok: false,
    title: "Proof does NOT match the on-chain root",
    reason:
      "The leaf and proof do not reproduce the anchored root. The balance, wallet, ISIN, proof or timestamp may be wrong or tampered with.",
    warnings,
    details,
  };
}

export function mountVerifier() {
  hydrateRoot(document.getElementById("verifier-form")!, <VerifierForm />);
}

// Server: read configuration, render the page and look up the anchored root.

const registryAbi = /* @__PURE__ */ parseAbi([
  "struct RootEntry { uint256 timestamp; uint256 blockNumber; bytes32 root; }",
  "function getRootAt(uint256 timestamp) view returns (RootEntry)",
  "error RootNotFound()",
]);

/** Deployed registry address for the target chain (from deployments/<network>/MerkleRootRegistry.json). */
export function getRegistryAddress(): Hex {
  const raw = process.env.MERKLE_REGISTRY_ADDRESS;
  if (!raw) {
    throw new Error("Missing required env var: MERKLE_REGISTRY_ADDRESS");
  }
  return getAddress(raw); // checksums + validates
}

/**
 * `fetch` for a private Besu RPC that sits behind a username/password login.
 *
 * `POST <rpcUrl>/login` returns a JWT that expires within minutes, so a token
 * fetched once (or pasted into RPC_AUTH_HEADER) stops working long before a
 * long-running server does. This keeps one token per process, renews it shortly
 * before its `exp`, and on a 401 logs in again and retries the request once.
 *
 * A failed login is not fatal: the request goes out without a token, as it
 * always has, so a node without authentication keeps working even when
 * credentials happen to be configured. A node that does require them answers
 * 401, which is what the caller then sees.
 *
 * Duplicated in merkle-service/src/besuAuth.ts — separate repos, same behaviour.
 */

/** Renew this long before `exp`, so a request never leaves with a dying token. */
const REFRESH_MARGIN_MS = 30_000;
/** Lifetime assumed when the token carries no readable `exp`. */
const FALLBACK_LIFETIME_MS = 60_000;
/** After a failed login, wait this long before trying again. */
const LOGIN_RETRY_MS = 60_000;

type Token = { value: string; expiresAtMs: number };

export type BesuAuthOptions = {
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Called once per failed login attempt. */
  onLoginFailed?: (error: Error) => void;
};

export function besuAuthFetch(
  rpcUrl: string,
  username: string,
  password: string,
  { fetchImpl = fetch, now = Date.now, onLoginFailed }: BesuAuthOptions = {},
): typeof fetch {
  const loginUrl = `${rpcUrl.replace(/\/+$/, "")}/login`;
  let token: Token | undefined;
  let pending: Promise<Token | undefined> | undefined;
  let lastFailureMs: number | undefined;

  async function login(): Promise<Token> {
    const res = await fetchImpl(loginUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password }),
    });
    if (!res.ok) throw new Error(`Besu login failed: HTTP ${res.status}`);
    const { token: value } = (await res.json().catch(() => ({}))) as { token?: string };
    if (!value) throw new Error("Besu login failed: no token in response");
    const exp = jwtExpiryMs(value);
    return { value, expiresAtMs: exp ?? now() + FALLBACK_LIFETIME_MS };
  }

  /** A usable token, or undefined while logins are failing. */
  function currentToken(force = false): Promise<Token | undefined> {
    if (!force && token && now() < token.expiresAtMs - REFRESH_MARGIN_MS) {
      return Promise.resolve(token);
    }
    if (lastFailureMs !== undefined && now() - lastFailureMs < LOGIN_RETRY_MS) {
      return Promise.resolve(undefined);
    }
    // Concurrent requests share one login rather than each starting their own.
    pending ??= login()
      .then((t) => {
        lastFailureMs = undefined;
        return (token = t);
      })
      .catch((e: unknown) => {
        lastFailureMs = now();
        token = undefined;
        onLoginFailed?.(e instanceof Error ? e : new Error(String(e)));
        return undefined;
      })
      .finally(() => (pending = undefined));
    return pending;
  }

  function withAuth(init: RequestInit | undefined, t: Token | undefined): RequestInit | undefined {
    if (!t) return init;
    const headers = new Headers(init?.headers);
    headers.set("Authorization", `Bearer ${t.value}`);
    return { ...init, headers };
  }

  return async (input, init) => {
    const res = await fetchImpl(input, withAuth(init, await currentToken()));
    if (res.status !== 401) return res;
    // Revoked early, or the clocks disagree: one fresh login, one retry.
    const fresh = await currentToken(true);
    return fresh ? fetchImpl(input, withAuth(init, fresh)) : res;
  };
}

/** `exp` of a JWT in epoch ms, or undefined if it cannot be read. */
function jwtExpiryMs(jwt: string): number | undefined {
  try {
    const payload = JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString("utf8"));
    return typeof payload.exp === "number" ? payload.exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Server-only chain client. The RPC URL (and any credentials for a private Besu
 * node) never reaches the browser — the verifier reads the root through the
 * /api/root route, which uses this client.
 *
 * Configured per deployment via env (target is Besu OR Sepolia):
 *   RPC_URL, CHAIN_ID, CHAIN_NAME,
 *   BESU_USERNAME + BESU_PASSWORD (optional, private Besu: renewing login), or
 *   RPC_AUTH_HEADER (optional, a static header that does not expire)
 */
function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) {
    throw new Error(`Missing required env var: ${name}`);
  }
  return v;
}

export function getChain() {
  const id = Number(requireEnv("CHAIN_ID"));
  const name = process.env.CHAIN_NAME || `chain-${id}`;
  const rpcUrl = requireEnv("RPC_URL");
  return defineChain({
    id,
    name,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  });
}

let cached: PublicClient | undefined;

export function getPublicClient(): PublicClient {
  if (cached) return cached;

  const rpcUrl = requireEnv("RPC_URL");
  cached = createPublicClient({
    chain: getChain(),
    transport: http(rpcUrl, transportAuth(rpcUrl)),
  });
  return cached;
}

/**
 * Same precedence as merkle-service: an explicit header wins, else a Besu login.
 * The login renews itself because the client is cached for the life of the
 * process, and Besu tokens expire within minutes.
 */
function transportAuth(rpcUrl: string): HttpTransportConfig | undefined {
  const authHeader = process.env.RPC_AUTH_HEADER;
  if (authHeader) return { fetchOptions: { headers: { Authorization: authHeader } } };
  const username = process.env.BESU_USERNAME;
  const password = process.env.BESU_PASSWORD;
  if (!username || !password) return undefined;
  return {
    fetchFn: besuAuthFetch(rpcUrl, username, password, {
      onLoginFailed: (e) => console.warn(`${e.message}; continuing without a token`),
    }),
  };
}

/**
 * What the page states about where the root comes from, for the "Verification
 * context" panel.
 *
 * Read per request from the runtime env, like `CHAIN_LABEL`, so one image serves
 * any deployment. Every value is optional: a missing one hides its row rather than
 * failing the page — the verifier must still render to say what is misconfigured.
 */
export type VerificationContext = {
  sourceNetwork?: string;
  rootNetwork?: string;
  registryAddress?: Hex;
  registryUrl?: string;
  verifier: string;
  sourceCodeUrl?: string;
};

/**
 * An operator-supplied URL, or undefined unless it is http(s). It ends up in an
 * `href`, so a `javascript:` value must never get through.
 */
export function httpUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const { protocol } = new URL(raw);
    return protocol === "http:" || protocol === "https:" ? raw : undefined;
  } catch {
    return undefined;
  }
}

const ADDRESS_PLACEHOLDER = "{address}";

/**
 * `EXPLORER_ADDRESS_URL` with `{address}` filled in. The operator writes the whole
 * path, since explorers disagree on it (`/address/…` on Etherscan and Blockscout,
 * `/accounts/…` on Chainlens). No placeholder means no link — a typo must not
 * produce a link to the wrong page.
 */
export function explorerAddressUrl(
  template: string | undefined,
  address: Hex,
): string | undefined {
  if (!template?.includes(ADDRESS_PLACEHOLDER)) return undefined;
  return httpUrl(template.replaceAll(ADDRESS_PLACEHOLDER, address));
}

/** `v1.0.1 · 3bd5788`; just the version when the image was built without GIT_SHA. */
export function verifierVersion(gitSha: string | undefined): string {
  const sha = gitSha?.trim().slice(0, 7);
  return sha ? `v${packageJson.version} · ${sha}` : `v${packageJson.version}`;
}

function registryAddressOrUndefined(): Hex | undefined {
  try {
    return getRegistryAddress();
  } catch {
    return undefined;
  }
}

export function readVerificationContext(): VerificationContext {
  const registryAddress = registryAddressOrUndefined();
  return {
    sourceNetwork: process.env.SOURCE_NETWORK_LABEL || undefined,
    rootNetwork: process.env.CHAIN_LABEL || undefined,
    registryAddress,
    registryUrl: registryAddress
      ? explorerAddressUrl(process.env.EXPLORER_ADDRESS_URL, registryAddress)
      : undefined,
    verifier: verifierVersion(process.env.GIT_SHA),
    sourceCodeUrl: httpUrl(process.env.SOURCE_CODE_URL),
  };
}

/**
 * POST /api/root  { timestamp: number }
 * Reads the anchored root for the exact snapshot timestamp from MerkleRootRegistry.
 * Returns { found:false } when the contract reverts RootNotFound.
 */
async function lookupRoot(request: IncomingMessage): Promise<{ status: number; body: RootLookupResult }> {
  let timestamp: number;
  try {
    const body = await readJson(request);
    timestamp = Number(body?.timestamp);
    if (!Number.isFinite(timestamp) || timestamp < 0) {
      throw new Error("invalid timestamp");
    }
  } catch {
    return { status: 400, body: { error: "Request must be JSON with a numeric 'timestamp'." } };
  }

  try {
    const client = getPublicClient();
    const entry = await client.readContract({
      address: getRegistryAddress(),
      abi: registryAbi,
      functionName: "getRootAt",
      args: [BigInt(timestamp)],
    });

    const result: RootLookupResult = {
      found: true,
      root: entry.root,
      blockNumber: Number(entry.blockNumber),
      timestamp: Number(entry.timestamp),
    };
    return { status: 200, body: result };
  } catch (err) {
    // A RootNotFound revert means "no root anchored at that timestamp" — not an error.
    if (err instanceof BaseError) {
      const revert = err.walk((e) => e instanceof ContractFunctionRevertedError);
      if (
        revert instanceof ContractFunctionRevertedError &&
        revert.data?.errorName === "RootNotFound"
      ) {
        return { status: 200, body: { found: false } };
      }
    }
    console.error("Failed to read root from chain:", err);
    return { status: 502, body: { error: "Failed to read root from chain." } };
  }
}

const CSDONDLT_URL = "https://www.csdondlt.kdpw.pl/en/index.html";
const KDPW_URL = "https://www.kdpw.pl/en/index.html";

function ExternalLink({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}

function Home() {
  const context = readVerificationContext();

  return (
    <main className="container">
      <h1>
        CSDonDLT | Merkle Proof Verifier
        {context.rootNetwork ? <span className="chip">{context.rootNetwork}</span> : null}
      </h1>

      <div className="intro">
        <p>
          This open-source dApp enables independent verification of securities holdings
          recorded in CSDonDLT, KDPW’s EVM-compatible blockchain network. Merkle roots,
          which are cryptographic fingerprints of CSDonDLT holdings datasets, are published
          in a publicly accessible on-chain registry.
        </p>
        <p>
          The verifier checks a holdings record comprising a wallet address, an ISIN and a
          securities balance against the relevant published root. It retrieves that root
          from the registry contract on the public network identified in the Verification
          context section and verifies the supplied Merkle proof locally in your browser.
        </p>
        <p>
          A valid proof confirms that the specified record is included in the dataset
          represented by the referenced Merkle root. This enables participants to build
          their own applications and services on independently verifiable CSDonDLT holdings
          attestations, without private network access or full dataset disclosure.
        </p>
      </div>

      <div className="workspace">
        <div id="verifier-form"><VerifierForm /></div>
        <aside className="panel context">
          <h2>Verification context</h2>
          <dl className="kv">
            {context.sourceNetwork ? (
              <>
                <dt>Source network</dt>
                <dd>{context.sourceNetwork}</dd>
              </>
            ) : null}
            {context.rootNetwork ? (
              <>
                <dt>Root network</dt>
                <dd>{context.rootNetwork}</dd>
              </>
            ) : null}
            <dt>Root registry</dt>
            <dd>
              {context.registryAddress && context.registryUrl ? (
                <ExternalLink href={context.registryUrl}>{context.registryAddress}</ExternalLink>
              ) : (
                (context.registryAddress ?? "Not configured")
              )}
            </dd>
            <dt>Verifier</dt>
            <dd>{context.verifier}</dd>
            {context.sourceCodeUrl ? (
              <>
                <dt>Source code</dt>
                <dd>
                  <ExternalLink href={context.sourceCodeUrl}>View repository</ExternalLink>
                </dd>
              </>
            ) : null}
          </dl>
        </aside>
      </div>

      <section className="about">
        <h2>About CSDonDLT</h2>
        <p>
          CSDonDLT is KDPW’s private, permissioned, EVM-compatible blockchain network built
          on Hyperledger Besu. It extends KDPW’s depository and settlement infrastructure
          with an integrated DLT layer, supporting seamless securities transfers between the
          traditional and DLT layers and the settlement of OTC transactions within the DLT
          layer. <ExternalLink href={CSDONDLT_URL}>Learn more</ExternalLink>
        </p>

        <h2>About KDPW</h2>
        <p>
          KDPW (Krajowy Depozyt Papierów Wartościowych S.A.) is Poland’s central securities
          depository and a key institution of the Polish capital market infrastructure. It
          provides securities registration, safekeeping and settlement services, supporting
          financial institutions and issuers throughout the securities lifecycle.{" "}
          <ExternalLink href={KDPW_URL}>Learn more</ExternalLink>
        </p>
      </section>
    </main>
  );
}

const styles = `
:root {
  --bg: #0f1420;
  --panel: #171e2e;
  --border: #2a3550;
  --text: #e6e9f0;
  --muted: #9aa4bd;
  --accent: #4f7cff;
  --ok-bg: #10331f;
  --ok-border: #1f7a44;
  --ok-text: #7be0a3;
  --err-bg: #37161a;
  --err-border: #a13340;
  --err-text: #ff9aa6;
  --warn-text: #f0c674;
}

* {
  box-sizing: border-box;
}

body {
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  line-height: 1.5;
}

.container {
  max-width: 1120px;
  margin: 0 auto;
  padding: 2.5rem 1.25rem 4rem;
}

h1 {
  font-size: 1.6rem;
  margin: 0 0 0.25rem;
}

a {
  color: var(--accent);
}

/* Prose keeps a readable line length; only the form + context row uses the full width. */
.intro,
.about {
  max-width: 820px;
}

.intro {
  color: var(--muted);
  font-size: 0.95rem;
  margin: 0.75rem 0 1.5rem;
}

.intro p {
  margin: 0 0 0.75rem;
}

.workspace {
  display: grid;
  /* The context column sizes to its content, so the registry address stays on one line. */
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 1.25rem;
  /* Default stretch: the context panel grows with the form, result included. */
}

#verifier-form {
  display: contents;
}

.context {
  max-width: 440px;
}

/* Too narrow for label and value side by side: stack them. */
.context dl.kv {
  grid-template-columns: minmax(0, 1fr);
  gap: 0;
}

.context dl.kv dd {
  margin-bottom: 0.6rem;
  word-break: normal;
}

@media (max-width: 900px) {
  .workspace {
    grid-template-columns: minmax(0, 1fr);
  }

  .context {
    max-width: none;
  }

  /* A phone is narrower than the address. */
  .context dl.kv dd {
    word-break: break-all;
  }
}

.context h2,
.about h2 {
  font-size: 1rem;
  margin: 0;
}

.about {
  margin-top: 2.5rem;
  color: var(--muted);
  font-size: 0.9rem;
}

.about h2 {
  color: var(--text);
  margin-top: 1.5rem;
}

.about p {
  margin: 0.4rem 0 0;
}

.chip {
  display: inline-block;
  border: 1px solid var(--border);
  border-radius: 999px;
  padding: 0.1rem 0.6rem;
  font-size: 0.8rem;
  color: var(--muted);
  margin-left: 0.5rem;
}

.panel {
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 1.25rem;
}

label {
  display: block;
  font-size: 0.85rem;
  color: var(--muted);
  margin: 0.9rem 0 0.3rem;
}

input,
textarea {
  width: 100%;
  background: #0d1220;
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 0.6rem 0.7rem;
  font-size: 0.95rem;
  font-family: inherit;
}

textarea {
  min-height: 190px;
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  font-size: 0.85rem;
  resize: vertical;
}

.row {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 0.75rem;
}

button {
  margin-top: 1.25rem;
  background: var(--accent);
  color: white;
  border: none;
  border-radius: 8px;
  padding: 0.7rem 1.3rem;
  font-size: 0.95rem;
  font-weight: 600;
  cursor: pointer;
}

button:disabled {
  opacity: 0.55;
  cursor: default;
}

.result {
  margin-top: 1.5rem;
  border-radius: 10px;
  padding: 1rem 1.1rem;
  border: 1px solid var(--border);
}

.result.ok {
  background: var(--ok-bg);
  border-color: var(--ok-border);
}

.result.err {
  background: var(--err-bg);
  border-color: var(--err-border);
}

.result h2 {
  margin: 0 0 0.5rem;
  font-size: 1.15rem;
}

.result.ok h2 {
  color: var(--ok-text);
}

.result.err h2 {
  color: var(--err-text);
}

.warn {
  color: var(--warn-text);
  font-size: 0.88rem;
  margin-top: 0.6rem;
}

dl.kv {
  display: grid;
  grid-template-columns: max-content 1fr;
  gap: 0.3rem 0.9rem;
  margin: 0.75rem 0 0;
  font-size: 0.85rem;
}

dl.kv dt {
  color: var(--muted);
}

dl.kv dd {
  margin: 0;
  font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  word-break: break-all;
}

.hint {
  /* Also used on <small>, which is inline: without this its margin is ignored
     and the Verify button flows onto the same line. */
  display: block;
  color: var(--muted);
  font-size: 0.82rem;
  margin-top: 0.35rem;
}
`;

async function readJson(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    if ((size += chunk.length) <= 1024 * 1024) chunks.push(chunk);
  }
  if (size > 1024 * 1024) throw new Error("Request body too large");
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export function startServer() {
  try {
    process.loadEnvFile(".env");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const browserScript = readFileSync(join(__dirname, "browser.js"));
  const server = createServer(async (request, response) => {
    const path = request.url?.split("?", 1)[0];
    response.setHeader("Cache-Control", "no-store");

    if (path === "/api/root" && request.method === "POST") {
      const { status, body } = await lookupRoot(request);
      response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      response.end(JSON.stringify(body));
      return;
    }

    if ((request.method === "GET" || request.method === "HEAD") && path === "/") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>CSDonDLT | Merkle Proof Verifier</title>
  <meta name="description" content="Independently verify securities holdings recorded in CSDonDLT.">
  <style>${styles}</style>
  <script defer src="/browser.js"></script>
</head>
<body>${renderToString(<Home />)}</body>
</html>`);
      return;
    }

    if ((request.method === "GET" || request.method === "HEAD") && path === "/browser.js") {
      response.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
      response.end(browserScript);
      return;
    }

    if (path === "/api/root") response.setHeader("Allow", "POST");
    response.writeHead(path === "/api/root" ? 405 : 404);
    response.end();
  });

  const port = Number(process.env.PORT || 5273);
  server.listen(port, () => console.log(`Verifier listening on port ${port}`));
}
