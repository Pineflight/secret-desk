import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import forge from "node-forge";
import { describe, expect, it } from "vitest";
import { androidKeystoreProvider as p, assertDescribes, generateKeystore, inspectKeystore, randomPassword } from "../src/android-keystore.js";
import { ProviderError } from "../src/http.js";
import { issueCtx, mockFetch, secretEntry, verifyCtx } from "./helpers.js";

const params = { storePasswordSecret: "android-store-password", keyAliasSecret: "android-key-alias", keyPasswordSecret: "android-key-password", sha256Variable: "android-sha256", sha1Variable: "android-sha1" };
const ctxWith = (extra: Record<string, unknown>, secret: Record<string, unknown> = {}) => ({ ...issueCtx(mockFetch().fetch, { ...params, ...extra }), secret: secretEntry(secret) });

describe("android-upload-keystore", () => {
  it("is automatic, offline and names every companion parameter", () => {
    expect(p).toMatchObject({ kind: "automatic", companionParams: Object.keys(params) });
    expect(p.connection).toBeUndefined();
  });
  it("issues a keystore, two passwords, an alias and two fingerprints as companions", async () => {
    const m = mockFetch();
    const r = await p.issue!({ ...issueCtx(m.fetch, params) });
    const byEntry = Object.fromEntries(r.companions!.map((c) => [c.entryId, c]));
    expect(Object.keys(byEntry).sort()).toEqual(Object.values(params).sort());
    expect(byEntry["android-key-alias"]!.value.reveal()).toBe("upload");
    expect(byEntry["android-sha256"]).toMatchObject({ kind: "variable" });
    expect(byEntry["android-sha1"]).toMatchObject({ kind: "variable" });
    expect(byEntry["android-store-password"]!.kind).toBe("secret");
    const password = byEntry["android-store-password"]!.value.reveal();
    expect(password).toBe(byEntry["android-key-password"]!.value.reveal());
    expect(password).toMatch(/^[A-Za-z0-9]{32}$/);
    const seen = inspectKeystore(r.value.reveal(), password);
    expect(seen).toMatchObject({ aliases: ["upload"], keyBits: 2048 });
    expect(seen.sha256).toBe(byEntry["android-sha256"]!.value.reveal());
    expect(seen.sha1).toBe(byEntry["android-sha1"]!.value.reveal());
    expect(r.externalId).toBe(seen.sha256);
    expect(r.expiresAt).toBeNull();
    expect(m.calls).toHaveLength(0);
  });
  it("honours alias and organization and never repeats", async () => {
    const a = await p.issue!(ctxWith({ alias: "wm-upload", organization: "Acme Ltd" }));
    const b = await p.issue!(ctxWith({}));
    expect(a.companions!.find((c) => c.entryId === "android-key-alias")!.value.reveal()).toBe("wm-upload");
    expect(a.value.reveal()).not.toBe(b.value.reveal());
  });
  it("refuses an entry that already has a keystore unless the rotation is confirmed", async () => {
    await expect(p.issue!(ctxWith({}, { externalId: "AA:BB" }))).rejects.toThrow(/Google Play support/);
    const r = await p.issue!(ctxWith({ rotate: "confirmed" }, { externalId: "AA:BB" }));
    expect(r.externalId).toMatch(/^[0-9A-F]{2}(:[0-9A-F]{2}){31}$/);
  });
  it("needs every companion parameter", async () => {
    for (const k of Object.keys(params)) {
      await expect(p.issue!(issueCtx(mockFetch().fetch, { ...params, [k]: "" }))).rejects.toThrow(ProviderError);
    }
  });
  it("the keystore opens with keytool when Java is installed", async (t) => {
    if (spawnSync("keytool", ["-help"], { stdio: "ignore" }).status !== 0) return t.skip();
    const ks = generateKeystore({ alias: "upload", organization: "Example Org", now: new Date() });
    const dir = mkdtempSync(join(tmpdir(), "ks-"));
    try {
      writeFileSync(join(dir, "k.p12"), Buffer.from(ks.keystoreBase64, "base64"));
      const out = spawnSync("keytool", ["-J-Duser.language=en", "-list", "-v", "-keystore", join(dir, "k.p12"), "-storepass", ks.password, "-storetype", "PKCS12"], { encoding: "utf8" });
      expect(out.status).toBe(0);
      expect(out.stdout).toContain("upload");
      expect(out.stdout).toContain(ks.sha256);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);
  it("inspect rejects a wrong password and a keystore without a key", () => {
    const ks = generateKeystore({ alias: "upload", organization: "Example Org", now: new Date() });
    expect(() => inspectKeystore(ks.keystoreBase64, "wrong")).toThrow();
    const keys = forge.pki.rsa.generateKeyPair(512);
    const cert = forge.pki.createCertificate();
    cert.publicKey = keys.publicKey;
    cert.sign(keys.privateKey);
    const empty = forge.asn1.toDer(forge.pkcs12.toPkcs12Asn1(null, [cert], "pw")).getBytes();
    expect(() => inspectKeystore(Buffer.from(empty, "binary").toString("base64"), "pw")).toThrow(ProviderError);
  });
  it("inspect reports an unnamed alias as empty", () => {
    const keys = forge.pki.rsa.generateKeyPair(512);
    const cert = forge.pki.createCertificate();
    cert.publicKey = keys.publicKey;
    cert.sign(keys.privateKey);
    const der = forge.asn1.toDer(forge.pkcs12.toPkcs12Asn1(keys.privateKey, [cert], "pw", { algorithm: "3des" })).getBytes();
    expect(inspectKeystore(Buffer.from(der, "binary").toString("base64"), "pw").aliases).toEqual([""]);
  });
  it("assertDescribes rejects another fingerprint or alias", () => {
    const ks = generateKeystore({ alias: "upload", organization: "Example Org", now: new Date() });
    expect(() => assertDescribes(ks, { aliases: ["upload"], sha256: ks.sha256 })).not.toThrow();
    expect(() => assertDescribes(ks, { aliases: ["upload"], sha256: "00" })).toThrow(ProviderError);
    expect(() => assertDescribes(ks, { aliases: ["other"], sha256: ks.sha256 })).toThrow(ProviderError);
  });
  it("passwords are the requested length and from the safe alphabet", () => {
    expect(randomPassword()).toMatch(/^[A-Za-z0-9]{32}$/);
    expect(randomPassword(8)).toHaveLength(8);
    expect(randomPassword()).not.toBe(randomPassword());
  });
  it("verify flags a malformed value and always warns about the reset rule", async () => {
    const ks = generateKeystore({ alias: "upload", organization: "Example Org", now: new Date() });
    const good = await p.verify!(verifyCtx(mockFetch().fetch, params, { value: ks.keystoreBase64 }));
    expect(good.find((c) => c.id === "shape")!.status).toBe("pass");
    const bad = await p.verify!(verifyCtx(mockFetch().fetch, params, { value: "not base64!" }));
    expect(bad.find((c) => c.id === "shape")!.status).toBe("fail");
    expect(bad.find((c) => c.id === "rotation")!.status).toBe("warn");
  });
  it("review checklist names the fingerprint variable", () => {
    expect(p.reviewChecklist!(secretEntry({ params }))[0]).toContain("android-sha256");
    expect(p.reviewChecklist!(secretEntry())[0]).toContain("the fingerprint variable");
  });
});
