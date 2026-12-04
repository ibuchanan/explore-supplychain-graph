import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { kvs } from "@forge/kvs";

const secretKey = "peer-connection:v1:cursor-key";

async function key(): Promise<Buffer> {
  const existing = await kvs.getSecret<string>(secretKey);
  if (existing === undefined) {
    const created = randomBytes(32);
    try {
      await kvs.setSecret(secretKey, created.toString("base64"), {
        keyPolicy: "FAIL_IF_EXISTS",
      });
      return created;
    } catch {
      // A concurrent invocation might have provisioned the key first.
    }
  }
  const encoded = existing ?? (await kvs.getSecret<string>(secretKey));
  if (typeof encoded !== "string") throw new Error("Cursor key unavailable");
  const decoded = Buffer.from(encoded, "base64");
  if (decoded.length !== 32 || decoded.toString("base64") !== encoded)
    throw new Error("Cursor key unavailable");
  return decoded;
}

export async function sealConnectionCursor(
  binding: string,
  limit: number,
  cursor: string,
) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", await key(), iv);
  cipher.setAAD(Buffer.from(binding));
  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify({ limit, cursor }), "utf8"),
    cipher.final(),
  ]);
  const token = Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString(
    "base64url",
  );
  if (token.length > 8192) throw new Error("Cursor exceeds limit");
  return token;
}

export async function openConnectionCursor(binding: string, token: string) {
  if (!/^[A-Za-z0-9_-]{1,8192}$/.test(token)) return undefined;
  const data = Buffer.from(token, "base64url");
  if (data.length <= 28 || data.toString("base64url") !== token)
    return undefined;
  const secret = await key();
  try {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      secret,
      data.subarray(0, 12),
    );
    decipher.setAAD(Buffer.from(binding));
    decipher.setAuthTag(data.subarray(12, 28));
    const value = JSON.parse(
      Buffer.concat([
        decipher.update(data.subarray(28)),
        decipher.final(),
      ]).toString("utf8"),
    ) as { limit: number; cursor: string };
    if (
      !Number.isInteger(value.limit) ||
      value.limit < 1 ||
      value.limit > 20 ||
      typeof value.cursor !== "string" ||
      !value.cursor
    )
      return undefined;
    return value;
  } catch {
    return undefined;
  }
}
