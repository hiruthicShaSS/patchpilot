import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import { log } from "./log.js";

let key: Buffer | null = null;

/**
 * The encryption key is derived from PATCHPILOT_SECRET. If that is unset we generate a random
 * secret once and keep it in the data dir, so stored keys survive restarts.
 */
function getKey(): Buffer {
  if (key) return key;
  let secret = config.secret;
  if (!secret) {
    const file = path.join(config.dataDir, "secret.key");
    if (fs.existsSync(file)) secret = fs.readFileSync(file, "utf8").trim();
    else {
      secret = crypto.randomBytes(32).toString("hex");
      fs.writeFileSync(file, secret, { mode: 0o600 });
      log.warn("PATCHPILOT_SECRET not set; generated one in the data directory. Set it explicitly in production.");
    }
  }
  key = crypto.scryptSync(secret, "patchpilot-v1", 32);
  return key;
}

export function encrypt(plain: string): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", getKey(), iv);
  const enc = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return ["v1", iv.toString("base64"), c.getAuthTag().toString("base64"), enc.toString("base64")].join(":");
}

export function decrypt(blob: string): string {
  const [v, iv, tag, data] = blob.split(":");
  if (v !== "v1" || !iv || !tag || !data) throw new Error("Unrecognised ciphertext");
  const d = crypto.createDecipheriv("aes-256-gcm", getKey(), Buffer.from(iv, "base64"));
  d.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([d.update(Buffer.from(data, "base64")), d.final()]).toString("utf8");
}

/** HMAC used to sign session cookies. */
export function sign(value: string): string {
  return crypto.createHmac("sha256", getKey()).update(value).digest("base64url");
}
