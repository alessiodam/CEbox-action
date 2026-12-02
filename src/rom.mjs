import { spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";

import { ActionError, exportVariable, flag, info, input, mask, setOutput } from "./github.mjs";

const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];
export const MAX_ROM_BYTES = 4 * 1024 * 1024;
export const MAX_DOWNLOAD_BYTES = MAX_ROM_BYTES * 2;
const WIPE_CHUNK = 64 * 1024;
const GZIP_MAGIC = [0x1f, 0x8b];

export function checkRom(bytes, expectedSha256) {
  if (bytes.length === 0) {
    throw new ActionError("the ROM is empty");
  }
  if (bytes.length > MAX_ROM_BYTES) {
    throw new ActionError(`the ROM is ${bytes.length} bytes, a TI-84 Plus CE ROM is at most ${MAX_ROM_BYTES} bytes`);
  }
  if (expectedSha256) {
    const wanted = expectedSha256.toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(wanted)) {
      throw new ActionError("rom-sha256 must be 64 hexadecimal digits");
    }
    const actual = createHash("sha256").update(bytes).digest("hex");
    if (actual !== wanted) {
      throw new ActionError("the ROM does not match rom-sha256");
    }
  }
  return bytes;
}

export function unpack(bytes) {
  if (bytes[0] !== GZIP_MAGIC[0] || bytes[1] !== GZIP_MAGIC[1]) {
    return bytes;
  }
  try {
    return gunzipSync(bytes, { maxOutputLength: MAX_ROM_BYTES + 1 });
  } catch {
    throw new ActionError(`the gzip compressed ROM is damaged or larger than ${MAX_ROM_BYTES} bytes`);
  }
}

function decrypt(file, passphrase) {
  if (!passphrase) {
    throw new ActionError("an encrypted ROM needs rom-passphrase");
  }
  const result = spawnSync(
    "gpg",
    ["--batch", "--quiet", "--no-tty", "--pinentry-mode", "loopback", "--passphrase-fd", "0", "--decrypt", file],
    { input: `${passphrase}\n`, maxBuffer: MAX_DOWNLOAD_BYTES },
  );
  if (result.error) {
    throw new ActionError(`could not run gpg to decrypt the ROM: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new ActionError("gpg could not decrypt rom-encrypted, check rom-passphrase");
  }
  return result.stdout;
}

export function decodeBase64(text) {
  const compact = text.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(compact) || compact.length % 4 === 1) {
    throw new ActionError("rom-base64 is not valid base64");
  }
  return Buffer.from(compact.replaceAll("-", "+").replaceAll("_", "/"), "base64");
}

function decryptBytes(bytes, passphrase) {
  const folder = mkdtempSync(path.join(process.env.RUNNER_TEMP || tmpdir(), "cebox-encrypted-"));
  try {
    const file = path.join(folder, "rom.gpg");
    writeFileSync(file, bytes, { mode: 0o600 });
    return decrypt(file, passphrase);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

export async function fetchRom(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new ActionError("rom-url is not a valid URL");
  }
  const loopback = LOOPBACK_HOSTS.includes(parsed.hostname);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) {
    throw new ActionError("rom-url must use https, or http to localhost");
  }
  const headers = { "user-agent": "cebox-action" };
  const response = await fetch(parsed, { headers });
  if (!response.ok) {
    throw new ActionError(`downloading the ROM failed with ${response.status}`);
  }
  const tooLarge = (size) =>
    new ActionError(`the ROM download is ${size} bytes, more than ${MAX_DOWNLOAD_BYTES} bytes even for an encrypted or compressed ROM`);
  const length = Number(response.headers.get("content-length") ?? 0);
  if (length > MAX_DOWNLOAD_BYTES) {
    throw tooLarge(length);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > MAX_DOWNLOAD_BYTES) {
    throw tooLarge(bytes.length);
  }
  return bytes;
}

function writePrivate(bytes) {
  const folder = path.join(process.env.RUNNER_TEMP || tmpdir(), `cebox-rom-${randomUUID()}`);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const file = path.join(folder, "ce.rom");
  const handle = openSync(file, "wx", 0o600);
  try {
    writeSync(handle, bytes);
  } finally {
    closeSync(handle);
  }
  bytes.fill(0);
  return file;
}

export async function prepare() {
  const base64 = input("rom-base64");
  const given = input("rom-path");
  const url = input("rom-url");
  const encrypted = input("rom-encrypted");
  const sources = [base64, given, url, encrypted].filter((value) => value !== "");
  if (sources.length > 1) {
    throw new ActionError("give only one of rom-base64, rom-path, rom-url and rom-encrypted");
  }
  const expected = input("rom-sha256");
  setOutput("temporary", "false");
  if (sources.length === 0) {
    setOutput("path", "");
    info("No ROM given: tests find it through CEBOX_ROM or cebox.toml");
    return;
  }
  let file;
  if (given) {
    file = path.resolve(input("working-directory", "."), given);
    if (!existsSync(file) || !statSync(file).isFile()) {
      throw new ActionError(`rom-path ${given} is not a file`);
    }
    checkRom(readFileSync(file), expected);
  } else {
    if (url) {
      mask(url);
    }
    let packed;
    const passphrase = input("rom-passphrase");
    if (base64) {
      packed = decodeBase64(base64);
    } else if (url) {
      packed = await fetchRom(url);
    }
    if (packed && passphrase) {
      packed = decryptBytes(packed, passphrase);
    } else if (!packed) {
      const source = path.resolve(input("working-directory", "."), encrypted);
      if (!existsSync(source)) {
        throw new ActionError(`rom-encrypted ${encrypted} is not a file`);
      }
      packed = decrypt(source, passphrase);
    }
    const bytes = checkRom(unpack(packed), expected);
    file = writePrivate(bytes);
    setOutput("temporary", "true");
  }
  info(`ROM ready (${statSync(file).size} bytes)`);
  setOutput("path", file);
  if (flag("keep-rom", false)) {
    exportVariable("CEBOX_ROM", file);
  }
}

export function wipe(file) {
  if (!file || !existsSync(file)) {
    return;
  }
  try {
    const handle = openSync(file, "r+");
    try {
      const size = fstatSync(handle).size;
      for (let offset = 0; offset < size; offset += WIPE_CHUNK) {
        writeSync(handle, randomBytes(Math.min(WIPE_CHUNK, size - offset)), 0, undefined, offset);
      }
    } finally {
      closeSync(handle);
    }
  } finally {
    rmSync(path.dirname(file), { recursive: true, force: true });
  }
}
