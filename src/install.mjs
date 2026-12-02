import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { ActionError, addPath, choice, flag, group, info, input, setOutput } from "./github.mjs";

const API = "https://api.github.com";
const ATTEMPTS = 3;
const RETRY_DELAY_MS = 2000;
const SUMS_ASSET = "SHA256SUMS";

export const TARGETS = {
  "linux-x64": "x86_64-unknown-linux-gnu",
  "linux-arm64": "aarch64-unknown-linux-gnu",
  "darwin-x64": "x86_64-apple-darwin",
  "darwin-arm64": "aarch64-apple-darwin",
  "win32-x64": "x86_64-pc-windows-msvc",
};

export function platformTarget(platform = process.platform, arch = process.arch) {
  return TARGETS[`${platform}-${arch}`];
}

export function archiveName(target) {
  return `cebox-${target}.${target.includes("windows") ? "zip" : "tar.gz"}`;
}

export function binaryName(platform = process.platform) {
  return platform === "win32" ? "cebox.exe" : "cebox";
}

export function parseSums(text) {
  const sums = new Map();
  for (const line of text.split(/\r?\n/)) {
    const match = /^([0-9a-fA-F]{64})\s+\*?(\S+)\s*$/.exec(line);
    if (match) {
      sums.set(match[2], match[1].toLowerCase());
    }
  }
  return sums;
}

export function checkRepository(repository) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    throw new ActionError(`repository must look like owner/name, not ${repository}`);
  }
  return repository;
}

export function checkRef(ref) {
  if (!/^[A-Za-z0-9_./-]+$/.test(ref) || ref.startsWith("-") || ref.includes("..")) {
    throw new ActionError(`${ref} is not a valid tag, branch or commit`);
  }
  return ref;
}

function headers(token, accept = "application/vnd.github+json") {
  const result = { accept, "user-agent": "cebox-action", "x-github-api-version": "2022-11-28" };
  if (token) {
    result.authorization = `Bearer ${token}`;
  }
  return result;
}

async function request(url, options) {
  let failure;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    try {
      const response = await fetch(url, options);
      if (response.status < 500) {
        return response;
      }
      failure = new ActionError(`${url} answered ${response.status}`);
    } catch (error) {
      failure = new ActionError(`could not reach ${url}: ${error.message}`);
    }
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS * attempt));
  }
  throw failure;
}

async function api(route, token, accept) {
  const response = await request(`${API}${route}`, { headers: headers(token, accept) });
  if (response.status === 404) {
    return undefined;
  }
  if (!response.ok) {
    throw new ActionError(`GitHub API ${route} answered ${response.status}: ${await response.text()}`);
  }
  return accept ? response.text() : response.json();
}

async function download(asset, token) {
  const response = await request(asset.url, { headers: headers(token, "application/octet-stream") });
  if (!response.ok) {
    throw new ActionError(`downloading ${asset.name} failed with ${response.status}`);
  }
  return Buffer.from(await response.arrayBuffer());
}

async function findRelease(repository, version, token) {
  const route =
    version === "latest"
      ? `/repos/${repository}/releases/latest`
      : `/repos/${repository}/releases/tags/${encodeURIComponent(version)}`;
  return api(route, token);
}

function denied(repository) {
  return new ActionError(
    `${repository} is not visible with the given token, check the repository input`,
  );
}

export const FLAGS = {
  cache: true,
  "keep-rom": false,
  "run-tests": true,
  "fail-on-failure": true,
  "session-open-rom": true,
  "session-fail-on-error": true,
  summary: true,
  annotations: true,
};

export async function plan() {
  for (const [name, fallback] of Object.entries(FLAGS)) {
    setOutput(name, flag(name, fallback));
  }
  const repository = checkRepository(input("repository", "alessiodam/CEbox"));
  const version = checkRef(input("version", "latest"));
  const mode = choice("install", "auto", ["auto", "release", "source"]);
  const token = input("token");
  const given = input("cebox-path");
  const target = platformTarget();
  const platformKey = target ?? `${process.platform}-${process.arch}`;
  const toolCache = process.env.RUNNER_TOOL_CACHE || tmpdir();
  if (given) {
    setOutput("kind", "path");
    setOutput("install-dir", path.dirname(path.resolve(given)));
    setOutput("cache-key", "");
    return;
  }
  if (mode !== "source" && target) {
    const release = await findRelease(repository, version, token);
    const archive = release?.assets?.find((asset) => asset.name === archiveName(target));
    const sums = release?.assets?.find((asset) => asset.name === SUMS_ASSET);
    if (archive && sums) {
      info(`Using CEbox ${release.tag_name} from ${repository} for ${target}`);
      setOutput("kind", "release");
      setOutput("tag", release.tag_name);
      setOutput("archive-url", archive.url);
      setOutput("sums-url", sums.url);
      setOutput("install-dir", path.join(toolCache, "cebox", release.tag_name, target));
      setOutput("cache-key", `cebox-release-${release.tag_name}-${target}`);
      return;
    }
    if (mode === "release") {
      throw new ActionError(
        release
          ? `release ${release.tag_name} of ${repository} has no ${archiveName(target)} and ${SUMS_ASSET}`
          : `no release ${version} found in ${repository}`,
      );
    }
    info(`No ${version} release with a build for ${target}, building CEbox from source`);
  }
  if (mode === "release") {
    throw new ActionError(`CEbox has no release build for ${process.platform} ${process.arch}, use install: source`);
  }
  const ref = version === "latest" ? checkRef(input("source-ref", "main")) : version;
  const sha = await api(`/repos/${repository}/commits/${encodeURIComponent(ref)}`, token, "application/vnd.github.sha");
  if (!sha) {
    throw denied(repository);
  }
  const commit = sha.trim();
  info(`Building CEbox ${ref} (${commit.slice(0, 12)}) from source`);
  setOutput("kind", "source");
  setOutput("tag", ref);
  setOutput("sha", commit);
  setOutput("install-dir", path.join(toolCache, "cebox", commit.slice(0, 16), platformKey));
  setOutput("cache-key", `cebox-source-${commit}-${platformKey}`);
}

function run(program, args, options = {}) {
  const result = spawnSync(program, args, { stdio: "inherit", ...options });
  if (result.error) {
    throw new ActionError(`could not run ${program}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new ActionError(`${program} ${args[0] ?? ""} failed with exit code ${result.status}`);
  }
}

function tarProgram() {
  if (process.platform === "win32") {
    return path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
  }
  return "tar";
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function installRelease(installDir, token) {
  const target = platformTarget();
  const name = archiveName(target);
  const sums = parseSums((await download({ url: process.env.PLAN_SUMS_URL, name: SUMS_ASSET }, token)).toString("utf8"));
  const expected = sums.get(name);
  if (!expected) {
    throw new ActionError(`${SUMS_ASSET} does not list ${name}`);
  }
  const archive = await download({ url: process.env.PLAN_ARCHIVE_URL, name }, token);
  const actual = sha256(archive);
  if (actual !== expected) {
    throw new ActionError(`checksum mismatch for ${name}: expected ${expected}, got ${actual}`);
  }
  info(`Verified ${name} (sha256 ${actual})`);
  const scratch = mkdtempSync(path.join(process.env.RUNNER_TEMP || tmpdir(), "cebox-download-"));
  try {
    const file = path.join(scratch, name);
    writeFileSync(file, archive);
    mkdirSync(installDir, { recursive: true });
    run(tarProgram(), ["-xf", file, "-C", installDir, "--strip-components=1"]);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function installSource(installDir, repository, sha, token) {
  const scratch = mkdtempSync(path.join(process.env.RUNNER_TEMP || tmpdir(), "cebox-source-"));
  try {
    const source = path.join(scratch, "CEbox");
    const auth = token ? ["-c", `http.extraheader=AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`] : [];
    run("git", [...auth, "clone", "--quiet", "--filter=blob:none", "--no-checkout", `https://github.com/${repository}.git`, source]);
    run("git", ["-C", source, "checkout", "--quiet", sha]);
    if (spawnSync("rustup", ["--version"], { stdio: "ignore" }).status === 0) {
      run("rustup", ["toolchain", "install", "stable", "--profile", "minimal", "--no-self-update"]);
    }
    run("cargo", ["build", "--release", "--locked", "-p", "cebox", "--target-dir", path.join(scratch, "target")], {
      cwd: source,
      env: { ...process.env, RUSTUP_TOOLCHAIN: "stable" },
    });
    mkdirSync(installDir, { recursive: true });
    copyFileSync(path.join(scratch, "target", "release", binaryName()), path.join(installDir, binaryName()));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export async function install() {
  const kind = process.env.PLAN_KIND;
  const installDir = process.env.PLAN_INSTALL_DIR;
  const token = input("token");
  const binary = kind === "path" ? path.resolve(input("cebox-path")) : path.join(installDir, binaryName());
  if (kind !== "path" && !existsSync(binary)) {
    await group(`Install CEbox (${kind})`, () =>
      kind === "release"
        ? installRelease(installDir, token)
        : installSource(installDir, checkRepository(input("repository", "alessiodam/CEbox")), process.env.PLAN_SHA, token),
    );
  }
  if (!existsSync(binary)) {
    throw new ActionError(`${binary} does not exist`);
  }
  if (process.platform !== "win32") {
    chmodSync(binary, 0o755);
  }
  const probe = spawnSync(binary, ["--version"], { encoding: "utf8" });
  if (probe.status !== 0) {
    throw new ActionError(`${binary} --version failed: ${probe.stderr || probe.error?.message}`);
  }
  const version = probe.stdout.trim().replace(/^cebox\s+/, "");
  info(`cebox ${version} at ${binary}`);
  addPath(path.dirname(binary));
  setOutput("path", binary);
  setOutput("version", version);
}
