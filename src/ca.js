import { execSync } from "child_process";
import fs from "fs";
import path from "path";
import os from "os";

const CA_DIR = path.join(os.homedir(), ".cc_wrapper");
const CA_CERT = path.join(CA_DIR, "ca.crt");
const CA_KEY = path.join(CA_DIR, "ca.key");
const CA_SERIAL = path.join(CA_DIR, "ca.srl");

// In-memory cache of dynamically generated host certs
const certCache = new Map();

export function ensureCA() {
  fs.mkdirSync(CA_DIR, { recursive: true });

  if (fs.existsSync(CA_CERT) && fs.existsSync(CA_KEY)) {
    console.log("[cc_wrapper] CA certificate already exists, reusing: " + CA_CERT);
    return;
  }

  console.log("[cc_wrapper] Generating Root CA certificate...");

  execSync(
    `openssl req -x509 -newkey rsa:2048 -nodes ` +
      `-keyout "${CA_KEY}" -out "${CA_CERT}" ` +
      `-days 3650 -subj "/CN=cc_wrapper CA/O=cc_wrapper"`,
    { stdio: "pipe" }
  );

  // Initialize serial file
  fs.writeFileSync(CA_SERIAL, "01\n");

  console.log("[cc_wrapper] CA certificate generated: " + CA_CERT);
}

/**
 * Generate a TLS certificate for the given hostname, signed by our CA.
 * Returns { cert, key } file paths. Cached per hostname.
 */
export function getCertForHost(hostname) {
  if (certCache.has(hostname)) {
    return certCache.get(hostname);
  }

  const hostDir = path.join(CA_DIR, "certs", hostname);
  fs.mkdirSync(hostDir, { recursive: true });

  const hostKey = path.join(hostDir, "host.key");
  const hostCsr = path.join(hostDir, "host.csr");
  const hostCert = path.join(hostDir, "host.crt");

  if (fs.existsSync(hostCert) && fs.existsSync(hostKey)) {
    const result = { cert: hostCert, key: hostKey };
    certCache.set(hostname, result);
    return result;
  }

  // Generate private key and CSR
  execSync(
    `openssl req -newkey rsa:2048 -nodes ` +
      `-keyout "${hostKey}" -out "${hostCsr}" ` +
      `-subj "/CN=${hostname}"`,
    { stdio: "pipe" }
  );

  // Sign with our CA
  execSync(
    `openssl x509 -req -in "${hostCsr}" ` +
      `-CA "${CA_CERT}" -CAkey "${CA_KEY}" ` +
      `-CAserial "${CA_SERIAL}" -CAcreateserial ` +
      `-out "${hostCert}" -days 365 ` +
      `-extfile <(echo "subjectAltName=DNS:${hostname},DNS:*.${hostname}")`,
    { stdio: "pipe", shell: "/bin/bash" }
  );

  const result = { cert: hostCert, key: hostKey };
  certCache.set(hostname, result);
  return result;
}

export function getCaCertPath() {
  return CA_CERT;
}
