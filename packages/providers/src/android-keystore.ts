import { X509Certificate, generateKeyPairSync, randomBytes } from "node:crypto";
import forge from "node-forge";
import { SecretValue, type Check, type ParamSpec, type Provider } from "@secret-desk/core";
import { check } from "./checks.js";
import { ProviderError, optionalString, requireString } from "./http.js";

const ID = "android-upload-keystore";
const ENTRY = "^[a-z0-9][a-z0-9-]*$";
const PASSWORD_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
const PASSWORD_LENGTH = 32;
const VALIDITY_YEARS = 30;

const entryParam = (key: string, label: string, labelEn: string, help: string, helpEn: string): ParamSpec => ({ key, label, labelEn, type: "string", required: true, pattern: ENTRY, help, helpEn });

const specs: ParamSpec[] = [
  entryParam("storePasswordSecret", "Eintrag fuer das Keystore-Passwort", "Entry for the keystore password", "Inventar-Id des Secrets, das das Keystore-Passwort bekommt.", "Inventory id of the secret that receives the keystore password."),
  entryParam("keyAliasSecret", "Eintrag fuer den Schluessel-Alias", "Entry for the key alias", "Inventar-Id des Secrets, das den Alias bekommt.", "Inventory id of the secret that receives the key alias."),
  entryParam("keyPasswordSecret", "Eintrag fuer das Schluessel-Passwort", "Entry for the key password", "Inventar-Id des Secrets, das das Schluessel-Passwort bekommt.", "Inventory id of the secret that receives the key password."),
  entryParam("sha256Variable", "Variable fuer den SHA-256-Fingerabdruck", "Variable for the SHA-256 fingerprint", "Inventar-Id der Variable fuer den Zertifikat-Fingerabdruck (SHA-256, nicht geheim).", "Inventory id of the variable for the certificate fingerprint (SHA-256, not secret)."),
  entryParam("sha1Variable", "Variable fuer den SHA-1-Fingerabdruck", "Variable for the SHA-1 fingerprint", "Inventar-Id der Variable fuer den Zertifikat-Fingerabdruck (SHA-1, nicht geheim).", "Inventory id of the variable for the certificate fingerprint (SHA-1, not secret)."),
  { key: "alias", label: "Schluessel-Alias", labelEn: "Key alias", type: "string", required: false, pattern: "^[a-z][a-z0-9-]{1,30}$", help: "Alias des Schluessels im Keystore, Standard upload.", helpEn: "Alias of the key in the keystore, default upload." },
  { key: "organization", label: "Organisation im Zertifikat", labelEn: "Organization in the certificate", type: "string", required: false, pattern: "^[A-Za-z0-9][A-Za-z0-9 .-]{0,40}$", help: "Standard Example Org.", helpEn: "Default Example Org." },
  { key: "rotate", label: "Rotation bestaetigt", labelEn: "Rotation confirmed", type: "string", required: false, pattern: "^confirmed$", help: "Nur mit dem Wert confirmed erlaubt, einen vorhandenen Upload-Schluessel zu ersetzen. Ein Upload-Schluessel laesst sich nur ueber den Google-Play-Support zuruecksetzen.", helpEn: "Only the value confirmed allows replacing an existing upload key. An upload key can only be reset through Google Play support." },
];

export function randomPassword(length = PASSWORD_LENGTH): string {
  // Rejection sampling keeps every character equally likely.
  const limit = 256 - (256 % PASSWORD_ALPHABET.length);
  let out = "";
  while (out.length < length) {
    for (const b of randomBytes(length * 2)) {
      if (b < limit && out.length < length) out += PASSWORD_ALPHABET[b % PASSWORD_ALPHABET.length];
    }
  }
  return out;
}

export interface GeneratedKeystore {
  keystoreBase64: string;
  password: string;
  alias: string;
  sha256: string;
  sha1: string;
}

/** A PKCS12 keystore with one self-signed RSA 2048 key, readable by Java (keytool, Gradle). Store and key password are the same, as PKCS12 requires. */
export function generateKeystore(options: { alias: string; organization: string; now: Date }): GeneratedKeystore {
  const { privateKey: pem } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  const key = forge.pki.privateKeyFromPem(pem);
  const cert = forge.pki.createCertificate();
  cert.publicKey = forge.pki.setRsaPublicKey(key.n, key.e);
  cert.serialNumber = "01" + randomBytes(15).toString("hex");
  cert.validity.notBefore = new Date(options.now.getTime() - 60_000);
  const notAfter = new Date(options.now.getTime());
  notAfter.setUTCFullYear(notAfter.getUTCFullYear() + VALIDITY_YEARS);
  cert.validity.notAfter = notAfter;
  const subject = [{ shortName: "CN", value: `${options.organization} upload key` }, { shortName: "O", value: options.organization }];
  cert.setSubject(subject);
  cert.setIssuer(subject);
  cert.sign(key, forge.md.sha256.create());
  const password = randomPassword();
  const p12 = forge.pkcs12.toPkcs12Asn1(key, [cert], password, { algorithm: "3des", friendlyName: options.alias, generateLocalKeyId: true });
  const der = forge.asn1.toDer(p12).getBytes();
  const x509 = new X509Certificate(forge.pki.certificateToPem(cert));
  return { keystoreBase64: Buffer.from(der, "binary").toString("base64"), password, alias: options.alias, sha256: x509.fingerprint256, sha1: x509.fingerprint };
}

/** Opens a keystore with its password and returns the alias and the certificate fingerprints, or throws. Nothing is returned that is secret. */
export function inspectKeystore(keystoreBase64: string, password: string): { aliases: string[]; sha256: string; sha1: string; keyBits: number } {
  const p12 = forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(forge.util.createBuffer(Buffer.from(keystoreBase64, "base64").toString("binary"))), password);
  const bagsOf = (oid: string) => p12.getBags({ bagType: oid })[oid] as forge.pkcs12.Bag[];
  const certBags = bagsOf(forge.pki.oids["certBag"] as string);
  const keyBags = bagsOf(forge.pki.oids["pkcs8ShroudedKeyBag"] as string);
  const cert = certBags[0]?.cert;
  const key = keyBags[0]?.key as forge.pki.rsa.PrivateKey | undefined;
  if (!cert || !key) throw new ProviderError(ID, null, "The keystore holds no key or no certificate");
  const x509 = new X509Certificate(forge.pki.certificateToPem(cert));
  const aliases = keyBags.map((b) => String((b.attributes as Record<string, unknown[]> | undefined)?.["friendlyName"]?.[0] ?? ""));
  return { aliases, sha256: x509.fingerprint256, sha1: x509.fingerprint, keyBits: key.n.bitLength() };
}

/** Throws when the reopened keystore does not carry the alias and the fingerprint that were generated. */
export function assertDescribes(ks: GeneratedKeystore, seen: { aliases: string[]; sha256: string }): void {
  if (seen.sha256 !== ks.sha256 || !seen.aliases.includes(ks.alias)) throw new ProviderError(ID, null, "The generated keystore does not match its description");
}

const entries = (p: Record<string, unknown>) => ({
  storePassword: requireString(ID, p, "storePasswordSecret"),
  keyAlias: requireString(ID, p, "keyAliasSecret"),
  keyPassword: requireString(ID, p, "keyPasswordSecret"),
  sha256: requireString(ID, p, "sha256Variable"),
  sha1: requireString(ID, p, "sha1Variable"),
});

export const androidKeystoreProvider: Provider = {
  id: ID,
  label: "Android upload keystore (generated locally, nobody sees it)",
  kind: "automatic",
  params: specs,
  companionParams: ["storePasswordSecret", "keyAliasSecret", "keyPasswordSecret", "sha256Variable", "sha1Variable"],
  async issue(ctx) {
    const target = entries(ctx.params);
    // An upload key cannot be replaced by the app owner: Google Play support has to reset it. An entry that already recorded a
    // keystore (its externalId is the certificate fingerprint) is therefore never regenerated without an explicit rotation.
    if (ctx.secret.externalId && ctx.params["rotate"] !== "confirmed") {
      throw new ProviderError(ID, null, "A keystore was already issued for this entry. An upload key can only be reset through Google Play support: set the parameter rotate to confirmed only after that reset was agreed.");
    }
    const alias = optionalString(ID, ctx.params, "alias") ?? "upload";
    const organization = optionalString(ID, ctx.params, "organization") ?? "Example Org";
    const ks = generateKeystore({ alias, organization, now: ctx.now });
    // Checked before anything is shown: the keystore opens with its password and carries the alias and the fingerprint we report.
    const seen = inspectKeystore(ks.keystoreBase64, ks.password);
    assertDescribes(ks, seen);
    return {
      value: new SecretValue(ks.keystoreBase64),
      expiresAt: null,
      externalId: ks.sha256,
      companions: [
        { entryId: target.storePassword, value: new SecretValue(ks.password), kind: "secret" },
        { entryId: target.keyPassword, value: new SecretValue(ks.password), kind: "secret" },
        { entryId: target.keyAlias, value: new SecretValue(alias), kind: "secret" },
        { entryId: target.sha256, value: new SecretValue(ks.sha256), kind: "variable" },
        { entryId: target.sha1, value: new SecretValue(ks.sha1), kind: "variable" },
      ],
    };
  },
  async verify(ctx) {
    const out: Check[] = [];
    const base64 = ctx.value.reveal();
    const shape = /^[A-Za-z0-9+/]+={0,2}$/.test(base64) && base64.length > 1000;
    out.push(check("shape", "Keystore is base64", shape ? "pass" : "fail", { expected: "base64 PKCS12", actual: `${base64.length} characters` }));
    out.push(check("local", "Origin", "info", { detail: "Generated locally, no provider; the passwords never leave the review" }));
    out.push(check("rotation", "Existing upload key", "warn", { detail: "Replacing an upload key requires a reset through Google Play support" }));
    return out;
  },
  reviewChecklist(secret) {
    const p = secret.params;
    const sha = typeof p["sha256Variable"] === "string" ? p["sha256Variable"] : "the fingerprint variable";
    return [
      `The fingerprints go to ${sha} and the SHA-1 variable, nothing else`,
      "Keystore, store password, key password and alias are written together or not at all",
      "Register the SHA-256 fingerprint as the upload certificate in Play Console (Play App Signing) and in assetlinks.json",
      "An upload key can only be reset through Google Play support: do not discard and regenerate lightly",
    ];
  },
};

export const androidKeystoreProviders: Provider[] = [androidKeystoreProvider];
