import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Minimal ASN.1 DER encoder to generate a valid self-signed X.509 v3 certificate
 * for local HTTPS development (required for smartphone getUserMedia over LAN).
 */
function derLength(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
}

function derInt(bufOrNum: Buffer | number): Buffer {
  let buf = typeof bufOrNum === "number" ? Buffer.from([bufOrNum]) : Buffer.from(bufOrNum);
  while (buf.length > 1 && buf[0] === 0 && (buf[1] & 0x80) === 0) {
    buf = buf.subarray(1);
  }
  if (buf[0] & 0x80) {
    buf = Buffer.concat([Buffer.from([0x00]), buf]);
  }
  return tlv(0x02, buf);
}

function derOid(oid: string): Buffer {
  const parts = oid.split(".").map(Number);
  const out: number[] = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i++) {
    let v = parts[i];
    const enc: number[] = [v & 0x7f];
    while (v >= 0x80) {
      v >>= 7;
      enc.unshift((v & 0x7f) | 0x80);
    }
    out.push(...enc);
  }
  return tlv(0x06, Buffer.from(out));
}

function derBitString(buf: Buffer): Buffer {
  return tlv(0x03, Buffer.from([0x00]), buf);
}

function derOctetString(buf: Buffer): Buffer {
  return tlv(0x04, buf);
}

function derUtf8(str: string): Buffer {
  return tlv(0x0c, Buffer.from(str, "utf8"));
}

function derUtcTime(date: Date): Buffer {
  const pad = (n: number) => String(n).padStart(2, "0");
  const yy = String(date.getUTCFullYear()).slice(-2);
  const s =
    yy +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds()) +
    "Z";
  return tlv(0x17, Buffer.from(s, "ascii"));
}

function ipToBytes(ip: string): Buffer | null {
  if (ip.includes(".")) {
    const parts = ip.split(".").map(Number);
    if (parts.length === 4 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
      return Buffer.from(parts);
    }
  }
  return null;
}

function getLanIps(): string[] {
  const ips = new Set<string>(["127.0.0.1"]);
  const nets = os.networkInterfaces();
  for (const list of Object.values(nets)) {
    for (const net of list ?? []) {
      if (net.family === "IPv4" && !net.internal) {
        ips.add(net.address);
      }
    }
  }
  return Array.from(ips).sort();
}

function createSelfSignedCert(ips: string[]) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "der" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

  // sha256WithRSAEncryption: 1.2.840.113549.1.1.11
  const sigAlg = tlv(0x30, derOid("1.2.840.113549.1.1.11"), tlv(0x05));
  // Common Name = CrowdSense Local Dev
  const name = tlv(
    0x30,
    tlv(0x31, tlv(0x30, derOid("2.5.4.3"), derUtf8("CrowdSense Local Dev"))),
  );

  const now = new Date();
  const notBefore = new Date(now.getTime() - 24 * 3600 * 1000);
  const notAfter = new Date(now.getTime() + 365 * 24 * 3600 * 1000);
  const validity = tlv(0x30, derUtcTime(notBefore), derUtcTime(notAfter));

  const serialBytes = crypto.randomBytes(16);
  serialBytes[0] &= 0x7f;

  // SubjectAltName (2.5.29.17): DNS:localhost + IP entries
  const sanItems: Buffer[] = [tlv(0x82, Buffer.from("localhost", "ascii"))];
  for (const ip of ips) {
    const b = ipToBytes(ip);
    if (b) sanItems.push(tlv(0x87, b));
  }
  const sanExt = tlv(0x30, derOid("2.5.29.17"), derOctetString(tlv(0x30, ...sanItems)));

  // BasicConstraints (2.5.29.19): CA=FALSE
  const basicExt = tlv(0x30, derOid("2.5.29.19"), tlv(0x01, Buffer.from([0xff])), derOctetString(tlv(0x30)));

  // KeyUsage (2.5.29.15): digitalSignature, keyEncipherment
  const kuExt = tlv(
    0x30,
    derOid("2.5.29.15"),
    tlv(0x01, Buffer.from([0xff])),
    derOctetString(Buffer.from([0x03, 0x02, 0x05, 0xa0])),
  );

  // ExtKeyUsage (2.5.29.37): serverAuth (1.3.6.1.5.5.7.3.1)
  const ekuExt = tlv(
    0x30,
    derOid("2.5.29.37"),
    derOctetString(tlv(0x30, derOid("1.3.6.1.5.5.7.3.1"))),
  );

  const extensions = tlv(0xa3, tlv(0x30, basicExt, kuExt, ekuExt, sanExt));

  const tbsCertificate = tlv(
    0x30,
    tlv(0xa0, derInt(2)), // v3
    derInt(serialBytes),
    sigAlg,
    name,
    validity,
    name,
    publicKey,
    extensions,
  );

  const signer = crypto.createSign("RSA-SHA256");
  signer.update(tbsCertificate);
  const signature = signer.sign(privateKey);

  const certDer = tlv(0x30, tbsCertificate, sigAlg, derBitString(signature));
  const b64 = certDer.toString("base64").match(/.{1,64}/g)?.join("\n") ?? "";
  const certPem = `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;

  return { key: privateKey, cert: certPem };
}

export function getDevHttpsConfig(projectRoot: string): { key: Buffer; cert: Buffer } | undefined {
  const envFlag = String(process.env.VITE_HTTPS ?? "true").toLowerCase();
  if (envFlag === "false" || envFlag === "0") {
    return undefined;
  }

  const certDir = path.join(projectRoot, "certs");
  const keyPath = path.join(certDir, "dev.key");
  const certPath = path.join(certDir, "dev.crt");
  const metaPath = path.join(certDir, "dev.meta.json");

  const ips = getLanIps();
  const signature = ips.join(",");

  try {
    if (fs.existsSync(keyPath) && fs.existsSync(certPath) && fs.existsSync(metaPath)) {
      const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      if (meta.ips === signature) {
        return {
          key: fs.readFileSync(keyPath),
          cert: fs.readFileSync(certPath),
        };
      }
    }
  } catch {
    // Regenerate below if cached files are invalid.
  }

  fs.mkdirSync(certDir, { recursive: true });
  const { key, cert } = createSelfSignedCert(ips);
  fs.writeFileSync(keyPath, key, "utf8");
  fs.writeFileSync(certPath, cert, "utf8");
  fs.writeFileSync(metaPath, JSON.stringify({ ips: signature, createdAt: new Date().toISOString() }, null, 2));

  return {
    key: Buffer.from(key),
    cert: Buffer.from(cert),
  };
}
