import { test } from "node:test";
import assert from "node:assert/strict";
import { CompactEncrypt, SignJWT, importJWK } from "jose";
import {
  signServiceToken, verifyServiceToken, generateServiceKeyPair, InMemoryReplayStore, ServiceAuthError,
} from "./serviceAuth.ts";

async function setup() {
  const sender = await generateServiceKeyPair("sign", "supabase-2026-12");
  const receiver = await generateServiceKeyPair("encrypt", "trader-2026-12");
  const sign = (extra: object = {}) => signServiceToken({
    senderPrivateJwk: sender.privateJwk, issuer: "trader-scheduler", audience: "trader-alert",
    receiverPublicJwk: receiver.publicJwk, payload: { run: "now" }, ...extra,
  });
  const verify = (token: string, extra: object = {}) => verifyServiceToken(token, {
    receiverPrivateJwks: [receiver.privateJwk], senderPublicJwks: { "trader-scheduler": [sender.publicJwk] },
    audience: "trader-alert", replayStore: new InMemoryReplayStore(), ...extra,
  });
  return { sender, receiver, sign, verify };
}
const rejects = (p: Promise<unknown>) => assert.rejects(p, (e: unknown) => e instanceof ServiceAuthError && e.message === "service auth failed");

test("round trip returns issuer, claims and body hash", async () => {
  const { sign, verify } = await setup();
  const out = await verify(await sign({ bodySha256: "ab12" }));
  assert.equal(out.issuer, "trader-scheduler");
  assert.equal(out.payload.run, "now");
  assert.equal(out.bodySha256, "ab12");
});

test("token is encrypted: payload text is not visible", async () => {
  const { sign } = await setup();
  const t = await sign({ payload: { secretword: "hunter2" } });
  const parts = t.split(".");
  assert.equal(parts.length, 5);
  for (const part of parts) assert.ok(!Buffer.from(part, "base64url").toString("latin1").includes("hunter2"));
});

test("replay of the same token is rejected", async () => {
  const { sign, verify } = await setup();
  const store = new InMemoryReplayStore();
  const t = await sign();
  await verify(t, { replayStore: store });
  await rejects(verify(t, { replayStore: store }));
});

test("tampered token, wrong audience and unknown issuer are rejected", async () => {
  const { sign, verify } = await setup();
  const t = await sign();
  const parts = t.split(".");
  parts[3] = parts[3].slice(0, -2) + (parts[3].endsWith("AA") ? "BB" : "AA");
  await rejects(verify(parts.join(".")));
  await rejects(verify(await sign(), { audience: "someone-else" }));
  await rejects(verify(await sign(), { senderPublicJwks: {} }));
  await rejects(verify(await sign(), { senderPublicJwks: { "trader-scheduler": [] } }));
});

test("expired and too-long-lived tokens are rejected", async () => {
  const { sign, verify } = await setup();
  const old = await sign({ now: new Date(Date.now() - 10 * 60 * 1000) });
  await rejects(verify(old));
  await rejects(sign({ lifetimeSeconds: 301 }));
  await rejects(sign({ lifetimeSeconds: 0 }));
});

test("wrong receiver key and unknown kid are rejected", async () => {
  const { sign, verify } = await setup();
  const other = await generateServiceKeyPair("encrypt", "trader-2026-12");
  await rejects(verify(await sign(), { receiverPrivateJwks: [other.privateJwk] }));
  await rejects(verify(await sign(), { receiverPrivateJwks: [] }));
});

test("rotation: old and new receiver keys both accepted during the overlap", async () => {
  const { sign, verify, receiver } = await setup();
  const next = await generateServiceKeyPair("encrypt", "trader-2027-01");
  await verify(await sign(), { receiverPrivateJwks: [next.privateJwk, receiver.privateJwk] });
});

test("a token encrypted with an unpinned algorithm is rejected", async () => {
  const { sender, receiver, verify } = await setup();
  const jws = await new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: sender.privateJwk.kid! })
    .setIssuer("trader-scheduler").setAudience("trader-alert").setIssuedAt().setExpirationTime("1m").setJti("x")
    .sign(await importJWK(sender.privateJwk, "EdDSA"));
  const direct = await new CompactEncrypt(new TextEncoder().encode(jws))
    .setProtectedHeader({ alg: "ECDH-ES", enc: "A256GCM", cty: "JWT", kid: receiver.publicJwk.kid! })
    .encrypt(await importJWK(receiver.publicJwk, "ECDH-ES"));
  await rejects(verify(direct));
});

test("signed by a key the receiver does not trust is rejected", async () => {
  const { receiver, verify } = await setup();
  const rogue = await generateServiceKeyPair("sign", "supabase-2026-12");
  const t = await signServiceToken({ senderPrivateJwk: rogue.privateJwk, issuer: "trader-scheduler",
    audience: "trader-alert", receiverPublicJwk: receiver.publicJwk });
  await rejects(verify(t));
});

test("garbage input is rejected with the generic error", async () => {
  const { verify } = await setup();
  for (const bad of ["", "a.b.c.d.e", "not a token"]) await rejects(verify(bad));
});

test("a signed token missing a required claim (jti) is rejected", async () => {
  const { sender, receiver, verify } = await setup();
  const jws = await new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: sender.privateJwk.kid! })
    .setIssuer("trader-scheduler").setAudience("trader-alert").setIssuedAt().setExpirationTime("1m")
    .sign(await importJWK(sender.privateJwk, "EdDSA"));
  const t = await new CompactEncrypt(new TextEncoder().encode(jws))
    .setProtectedHeader({ alg: "ECDH-ES+A256KW", enc: "A256GCM", cty: "JWT", kid: receiver.publicJwk.kid! })
    .encrypt(await importJWK(receiver.publicJwk, "ECDH-ES+A256KW"));
  await rejects(verify(t));
});

test("oversized input is refused", async () => {
  const { verify } = await setup();
  await rejects(verify("a".repeat(9000)));
});
