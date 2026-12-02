import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";

import { command, escapeData, list } from "../src/github.mjs";
import { archiveName, checkRef, checkRepository, parseSums, plan, platformTarget } from "../src/install.mjs";
import { annotations, counts, outcomeOf, splitLocation, summary } from "../src/report.mjs";
import { MAX_DOWNLOAD_BYTES, MAX_ROM_BYTES, checkRom, decodeBase64, fetchRom, prepare, unpack, wipe } from "../src/rom.mjs";
import {
  artifactName,
  checkShard,
  parseEndpoint,
  saveSessionImages,
  sessionFailures,
  sessionRequests,
  testArguments,
} from "../src/run.mjs";

const failing = {
  summary: { total: 2, passed: 1, failed: 1, errors: 0, skipped: 0, duration_ms: 1500 },
  tests: [
    { file: "tests/a.test.lua", name: "a > ok", status: "pass", duration_ms: 10, frames: 3 },
    {
      file: "tests/a.test.lua",
      name: "a > broken, really",
      status: "fail",
      duration_ms: 20,
      frames: 9,
      message: "expected 4\nbut got 5 (100%)",
      location: "tests/a.test.lua:12",
      artifacts: ["cebox-artifacts/a/broken/screenshot.png"],
      output: "printed ``` text",
    },
  ],
};

test("workflow commands escape their data and properties", () => {
  assert.equal(escapeData("50%\r\nnext"), "50%25%0D%0Anext");
  assert.equal(command("error", { file: "a,b:c", line: 3, title: "" }, "x\ny"), "::error file=a%2Cb%3Ac,line=3::x%0Ay");
  assert.deepEqual(list(" a, b\n c  "), ["a", "b", "c"]);
});

test("release assets are named per target and checksums parse", () => {
  assert.equal(platformTarget("linux", "x64"), "x86_64-unknown-linux-gnu");
  assert.equal(platformTarget("win32", "x64"), "x86_64-pc-windows-msvc");
  assert.equal(platformTarget("freebsd", "x64"), undefined);
  assert.equal(archiveName("x86_64-pc-windows-msvc"), "cebox-x86_64-pc-windows-msvc.zip");
  assert.equal(archiveName("aarch64-apple-darwin"), "cebox-aarch64-apple-darwin.tar.gz");
  const sums = parseSums(`${"a".repeat(64)}  cebox-x.tar.gz\n${"B".repeat(64)} *SHA\nnot a line\n`);
  assert.equal(sums.get("cebox-x.tar.gz"), "a".repeat(64));
  assert.equal(sums.get("SHA"), "b".repeat(64));
  assert.equal(sums.size, 2);
});

test("repositories and refs are checked before they reach a URL", () => {
  assert.equal(checkRepository("alessiodam/CEbox"), "alessiodam/CEbox");
  assert.throws(() => checkRepository("alessiodam/CEbox/../x"));
  assert.throws(() => checkRepository("a b/c"));
  assert.equal(checkRef("v1.2.3"), "v1.2.3");
  assert.throws(() => checkRef("--upload-pack=x"));
  assert.throws(() => checkRef("a..b"));
  assert.throws(() => checkRef("a;b"));
});

test("roms are checked for size, encoding and checksum", () => {
  const rom = Buffer.from("rom bytes");
  const hash = "7c8b1b5dc8e9e3bf0dd2bdd1a7d4d81a0e7b7f8a7d2b0f0e2f0c0b5d1e8a4c6f";
  assert.equal(checkRom(rom), rom);
  assert.throws(() => checkRom(Buffer.alloc(0)), /empty/);
  assert.throws(() => checkRom(Buffer.alloc(MAX_ROM_BYTES + 1)), /at most/);
  assert.throws(() => checkRom(rom, hash), /does not match/);
  assert.throws(() => checkRom(rom, "xyz"), /64 hexadecimal/);
  assert.deepEqual(decodeBase64("cm9t\nIGJ5\r\ndGVz"), rom);
  assert.deepEqual(decodeBase64("_-8"), Buffer.from([0xff, 0xef]).subarray(0, 2));
  assert.throws(() => decodeBase64("not base64!"), /not valid/);
});

test("temporary roms are wiped with their folder", () => {
  const folder = mkdtempSync(path.join(tmpdir(), "cebox-rom-"));
  const file = path.join(folder, "ce.rom");
  writeFileSync(file, Buffer.alloc(100_000, 7));
  wipe(file);
  assert.throws(() => readFileSync(file));
  wipe(file);
  wipe("");
});

test("test arguments keep paths and skip empty options", () => {
  const args = testArguments({
    paths: ["tests", "more tests"],
    rom: "/tmp/ce.rom",
    filter: "",
    jobs: "4",
    timeout: undefined,
    shard: "2/3",
    json: "r.json",
    junit: "",
    artifacts: "out",
    extra: ["--x"],
  });
  assert.deepEqual(args, ["test", "tests", "more tests", "--rom", "/tmp/ce.rom", "--jobs", "4", "--shard", "2/3", "--json", "r.json", "--artifacts", "out", "--x"]);
  assert.equal(checkShard("2/3"), "2/3");
  assert.equal(checkShard(""), "");
  for (const bad of ["0/2", "3/2", "1", "a/b", "1/2/3"]) {
    assert.throws(() => checkShard(bad), /shard/);
  }
  assert.equal(artifactName("cebox-results", "2/3"), "cebox-results-2-of-3");
  assert.equal(artifactName("cebox-results", ""), "cebox-results");
  assert.deepEqual(parseEndpoint("127.0.0.1:8080"), { host: "127.0.0.1", port: 8080 });
  assert.deepEqual(parseEndpoint("[::1]:80"), { host: "::1", port: 80 });
  assert.throws(() => parseEndpoint("localhost"));
  assert.throws(() => parseEndpoint("localhost:70000"));
});

test("session scripts open the rom first and failures are found", () => {
  const requests = sessionRequests('# comment\n{"id":1,"command":"press","arguments":{"keys":["2"]}}\n\n', "/r.rom", true);
  assert.deepEqual(requests[0], { id: "cebox-action-open", command: "open", arguments: { rom: "/r.rom" } });
  assert.equal(requests.length, 2);
  assert.equal(sessionRequests('{"command":"open","arguments":{"state":"s"}}', "/r.rom", true).length, 1);
  assert.equal(sessionRequests('{"command":"x"}', "/r.rom", false).length, 1);
  assert.throws(() => sessionRequests("{nope", "", true), /line 1 is not JSON/);
  assert.throws(() => sessionRequests("[1]", "", true), /needs a "command"/);
  const output = '{"id":1,"ok":true}\n{"id":2,"ok":false,"error":"bad key"}\ngarbage\n';
  assert.deepEqual(sessionFailures(output), [
    { id: 2, error: "bad key" },
    { id: null, error: "not JSON: garbage" },
  ]);
  const folder = mkdtempSync(path.join(tmpdir(), "cebox-session-"));
  const saved = saveSessionImages('{"id":"shot/1","ok":true,"png_base64":"AAEC"}\n{"id":2,"ok":true}\n', folder);
  assert.deepEqual(saved, ["session-shot_1.png"]);
  assert.deepEqual(readFileSync(path.join(folder, saved[0])), Buffer.from([0, 1, 2]));
});

test("reports become counts, annotations and a summary", () => {
  assert.equal(outcomeOf("0"), "passed");
  assert.equal(outcomeOf("1"), "failed");
  assert.equal(outcomeOf("2"), "error");
  assert.equal(outcomeOf(""), "skipped");
  assert.deepEqual(counts(failing), { total: 2, passed: 1, failed: 1, errors: 0, skipped: 0, duration_ms: 1500 });
  assert.deepEqual(counts(undefined).total, 0);
  assert.deepEqual(splitLocation("C:/x/a.lua:12"), { file: "C:/x/a.lua", line: 12 });
  assert.equal(splitLocation("nowhere"), undefined);
  const base = path.resolve("/work/repo/sub");
  const lines = annotations(failing, base, path.resolve("/work/repo"));
  assert.deepEqual(lines, [
    "::error file=sub/tests/a.test.lua,line=12,title=CEbox failure%3A a > broken%2C really::expected 4%0Abut got 5 (100%25)",
  ]);
  const text = summary({ report: failing, outcome: "failed", exitCode: "1", shard: "1/2", version: "0.1.0" });
  assert.match(text, /## CEbox tests, shard 1\/2: failed/);
  assert.match(text, /\| 2 \| 1 \| 1 \| 0 \| 0 \| 1\.50 s \|/);
  assert.match(text, /````text\nprinted ``` text\n````/);
  assert.match(text, /Slowest tests/);
  const early = summary({ report: undefined, outcome: "error", exitCode: "2", shard: "", version: "" });
  assert.match(early, /exited with code 2 before writing a report/);
});

test("gzip compressed roms are unpacked and bounded", () => {
  const rom = Buffer.alloc(1000, 0xff);
  assert.deepEqual(unpack(gzipSync(rom)), rom);
  assert.equal(unpack(rom), rom);
  assert.throws(() => unpack(gzipSync(Buffer.alloc(MAX_ROM_BYTES + 10))), /larger than/);
});

test("an encrypted base64 rom is decrypted into a private temporary file", { skip: spawnSync("gpg", ["--version"]).status !== 0 }, async () => {
  const folder = mkdtempSync(path.join(tmpdir(), "cebox-gpg-"));
  const plain = path.join(folder, "rom.gz");
  writeFileSync(plain, gzipSync(Buffer.from("secret rom")));
  const encrypted = spawnSync("gpg", ["--batch", "--quiet", "--pinentry-mode", "loopback", "--passphrase", "pass", "--symmetric", "-o", "-", plain]);
  assert.equal(encrypted.status, 0);
  const outputs = path.join(folder, "outputs");
  writeFileSync(outputs, "");
  const saved = { ...process.env };
  Object.assign(process.env, {
    GITHUB_OUTPUT: outputs,
    RUNNER_TEMP: folder,
    INPUT_ROM_BASE64: encrypted.stdout.toString("base64"),
    INPUT_ROM_PASSPHRASE: "pass",
  });
  try {
    await prepare();
  } finally {
    process.env = saved;
  }
  const file = /path<<(\S+)\n(.*)\n/.exec(readFileSync(outputs, "utf8"))[2];
  assert.equal(readFileSync(file, "utf8"), "secret rom");
  wipe(file);
});

test("rom downloads may carry encryption overhead but not more than twice a rom", async () => {
  const { createServer } = await import("node:http");
  const server = createServer((request, response) => {
    const size = request.url === "/encrypted" ? MAX_ROM_BYTES + 89 : MAX_DOWNLOAD_BYTES + 1;
    response.writeHead(200, { "content-length": size });
    response.end(Buffer.alloc(size));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetchRom(`${base}/encrypted`)).length, MAX_ROM_BYTES + 89);
    await assert.rejects(fetchRom(`${base}/huge`), /more than/);
  } finally {
    server.close();
  }
});

test("rom urls must use https except on the local machine", async () => {
  await assert.rejects(fetchRom("http://example.com/ce.rom.gpg"), /must use https/);
  await assert.rejects(fetchRom("ftp://127.0.0.1/ce.rom"), /must use https/);
});

test("plan normalizes boolean inputs so the workflow steps see true or false", async () => {
  const outputs = path.join(mkdtempSync(path.join(tmpdir(), "cebox-plan-")), "outputs");
  writeFileSync(outputs, "");
  const saved = { ...process.env };
  Object.assign(process.env, {
    GITHUB_OUTPUT: outputs,
    INPUT_CEBOX_PATH: "/usr/bin/cebox",
    INPUT_KEEP_ROM: "Yes",
    INPUT_FAIL_ON_FAILURE: "on",
    INPUT_CACHE: "0",
  });
  try {
    await plan();
    process.env.INPUT_SUMMARY = "maybe";
    await assert.rejects(plan(), /summary must be true or false/);
  } finally {
    process.env = saved;
  }
  const values = Object.fromEntries(
    [...readFileSync(outputs, "utf8").matchAll(/^(\S+)<<(\S+)\n(.*)\n\2$/gm)].map((match) => [match[1], match[3]]),
  );
  assert.equal(values["keep-rom"], "true");
  assert.equal(values["fail-on-failure"], "true");
  assert.equal(values.cache, "false");
  assert.equal(values["session-fail-on-error"], "true");
});
