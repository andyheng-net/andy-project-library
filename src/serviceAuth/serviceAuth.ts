// Signed-then-encrypted tokens for calls between our own services (internal-service-auth standard).
// Sign: Ed25519 JWS. Encrypt the whole signed token: JWE (ECDH-ES+A256KW + A256GCM, cty "JWT"), to the receiver's key.
// The receiver decrypts, then verifies. Algorithms are pinned here, never read from the token.
// Callers answer 401 with no detail on any failure; this module throws ServiceAuthError with a short internal reason only.
import {
  CompactEncrypt, SignJWT, compactDecrypt, jwtVerify, importJWK, generateKeyPair, exportJWK,
  decodeProtectedHeader, decodeJwt, type JWK,
} from "jose";

export const SIGN_ALG = "EdDSA";
export const KEY_ALG = "ECDH-ES+A256KW";
export const ENC_ALG = "A256GCM";
export const MAX_LIFETIME_SECONDS = 300;
export const CLOCK_TOLERANCE_SECONDS = 30;
const MAX_TOKEN_CHARS = 8192; // a real token is ~1 KB; refuse oversized input before any decryption work
const REQUIRED_CLAIMS = ["iss", "aud", "iat", "exp", "jti"];

export class ServiceAuthError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super("service auth failed");
    this.reason = reason; // the message is safe to show; reason is for our own log only (never a token)
    this.name = "ServiceAuthError";
  }
}

export interface ReplayStore {
  /** Returns false if this jti was already seen. Entries may be dropped after expEpochSeconds. */
  markSeen(jti: string, expEpochSeconds: number): boolean | Promise<boolean>;
}

/** One-process replay memory. Enough for a single service instance; use a shared store if there are several. */
export class InMemoryReplayStore implements ReplayStore {
  private seen = new Map<string, number>();
  markSeen(jti: string, exp: number): boolean {
    const nowSeconds = Math.floor(Date.now() / 1000);
    for (const [id, until] of this.seen) if (until + CLOCK_TOLERANCE_SECONDS < nowSeconds) this.seen.delete(id);
    if (this.seen.has(jti)) return false;
    this.seen.set(jti, exp);
    return true;
  }
}

export interface SignOptions {
  senderPrivateJwk: JWK;      // Ed25519 private key, must carry kid
  issuer: string;             // the sending service's name
  audience: string;           // the receiving service's name
  receiverPublicJwk: JWK;     // P-256 public key of the receiver, must carry kid
  payload?: Record<string, unknown>;
  bodySha256?: string;        // hex hash of the HTTP body, when the body is not inside the token
  lifetimeSeconds?: number;   // at most 300
  now?: Date;
}

export async function signServiceToken(o: SignOptions): Promise<string> {
  const lifetime = o.lifetimeSeconds ?? 60;
  if (!(lifetime > 0 && lifetime <= MAX_LIFETIME_SECONDS)) throw new ServiceAuthError("lifetime");
  if (!o.senderPrivateJwk.kid || !o.receiverPublicJwk.kid) throw new ServiceAuthError("kid-missing");
  const iat = Math.floor((o.now ?? new Date()).getTime() / 1000);
  const claims: Record<string, unknown> = { ...(o.payload ?? {}) };
  if (o.bodySha256) claims.body_sha256 = o.bodySha256;
  const signingKey = await importJWK(o.senderPrivateJwk, SIGN_ALG);
  const jws = await new SignJWT(claims)
    .setProtectedHeader({ alg: SIGN_ALG, kid: o.senderPrivateJwk.kid })
    .setIssuer(o.issuer).setAudience(o.audience)
    .setIssuedAt(iat).setExpirationTime(iat + lifetime).setJti(globalThis.crypto.randomUUID())
    .sign(signingKey);
  const receiverKey = await importJWK(o.receiverPublicJwk, KEY_ALG);
  return new CompactEncrypt(new TextEncoder().encode(jws))
    .setProtectedHeader({ alg: KEY_ALG, enc: ENC_ALG, cty: "JWT", kid: o.receiverPublicJwk.kid })
    .encrypt(receiverKey);
}

export interface VerifyOptions {
  receiverPrivateJwks: JWK[];                    // current and, during rotation, the previous key; each with kid
  senderPublicJwks: Record<string, JWK[]>;       // allowed issuers -> their public keys (each with kid)
  audience: string;                              // this service's name
  replayStore: ReplayStore;
  now?: Date;
}

export interface VerifiedToken {
  issuer: string;
  jti: string;
  payload: Record<string, unknown>;
  bodySha256?: string;
}

export async function verifyServiceToken(token: string, o: VerifyOptions): Promise<VerifiedToken> {
  try {
    return await verifyInner(token, o);
  } catch (e) {
    throw e instanceof ServiceAuthError ? e : new ServiceAuthError("invalid");
  }
}

async function verifyInner(token: string, o: VerifyOptions): Promise<VerifiedToken> {
  if (typeof token !== "string" || token.length > MAX_TOKEN_CHARS) throw new ServiceAuthError("size");
  const outer = decodeProtectedHeader(token);
  if (outer.alg !== KEY_ALG || outer.enc !== ENC_ALG || outer.cty !== "JWT" || !outer.kid) {
    throw new ServiceAuthError("outer-header");
  }
  const receiverJwk = o.receiverPrivateJwks.find((k) => k.kid === outer.kid);
  if (!receiverJwk) throw new ServiceAuthError("unknown-receiver-kid");
  const { plaintext } = await compactDecrypt(token, await importJWK(receiverJwk, KEY_ALG), {
    keyManagementAlgorithms: [KEY_ALG],
    contentEncryptionAlgorithms: [ENC_ALG],
  });
  const jws = new TextDecoder().decode(plaintext);
  const inner = decodeProtectedHeader(jws);
  if (inner.alg !== SIGN_ALG || !inner.kid) throw new ServiceAuthError("inner-header");
  const issuer = decodeJwt(jws).iss; // only used to pick the key; trusted after the signature check below
  if (typeof issuer !== "string" || !Object.hasOwn(o.senderPublicJwks, issuer)) throw new ServiceAuthError("issuer");
  const senderJwk = o.senderPublicJwks[issuer].find((k) => k.kid === inner.kid);
  if (!senderJwk) throw new ServiceAuthError("unknown-sender-kid");
  const { payload } = await jwtVerify(jws, await importJWK(senderJwk, SIGN_ALG), {
    algorithms: [SIGN_ALG],
    issuer,
    audience: o.audience,
    requiredClaims: REQUIRED_CLAIMS,
    maxTokenAge: `${MAX_LIFETIME_SECONDS}s`,
    clockTolerance: CLOCK_TOLERANCE_SECONDS,
    currentDate: o.now,
  });
  const { iat, exp, jti } = payload as { iat: number; exp: number; jti: string };
  if (exp - iat > MAX_LIFETIME_SECONDS) throw new ServiceAuthError("lifetime");
  if (!(await o.replayStore.markSeen(jti, exp))) throw new ServiceAuthError("replay");
  return {
    issuer, jti, payload: payload as Record<string, unknown>,
    bodySha256: typeof payload.body_sha256 === "string" ? payload.body_sha256 : undefined,
  };
}

/** Makes a key pair for a sender ("sign") or a receiver ("encrypt"), both as JWKs with a kid. */
export async function generateServiceKeyPair(kind: "sign" | "encrypt", kid: string): Promise<{ publicJwk: JWK; privateJwk: JWK }> {
  const { publicKey, privateKey } = kind === "sign"
    ? await generateKeyPair(SIGN_ALG, { crv: "Ed25519", extractable: true })
    : await generateKeyPair(KEY_ALG, { crv: "P-256", extractable: true });
  const alg = kind === "sign" ? SIGN_ALG : KEY_ALG;
  return {
    publicJwk: { ...(await exportJWK(publicKey)), kid, alg, use: kind === "sign" ? "sig" : "enc" },
    privateJwk: { ...(await exportJWK(privateKey)), kid, alg, use: kind === "sign" ? "sig" : "enc" },
  };
}
