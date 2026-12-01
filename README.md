# CEbox test action

[![Self test](https://github.com/alessiodam/CEbox-action/actions/workflows/self-test.yml/badge.svg)](https://github.com/alessiodam/CEbox-action/actions/workflows/self-test.yml)

Run Lua tests for TI-84 Plus CE programs in GitHub Actions with [CEbox](https://github.com/alessiodam/CEbox), a headless, deterministic TI-84 Plus CE emulator. The action installs CEbox, prepares your ROM without ever printing it, runs `cebox test`, and turns the results into step outputs, a job summary, annotations on the failing test lines and an artifact with the screenshots, machine states and traces of every failure.

- Linux (x86_64, arm64), macOS and Windows runners
- Release download with SHA-256 verification, or a build from source, cached between runs
- ROM from a URL, a path or base64, decrypted when it is gpg encrypted, wiped when the step ends
- Sharding across a matrix, filters, parallel jobs, time limits
- The built-in NAT with aliases, plus a background service (a test server) the calculator can reach
- JSON lines session scripts through `cebox serve`, with screenshots saved as PNG files

CEbox does not include a ROM. Dump your own calculator's ROM and keep it out of public repositories.

## Quick start

```yaml
name: calculator tests
on: [push, pull_request]

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7

      - name: Build the program
        run: make

      - uses: alessiodam/CEbox-action@v0
        with:
          rom-url: https://example.com/ce.rom.gpg
          rom-passphrase: ${{ secrets.CE_ROM_KEY }}
          paths: tests
```

Each `*.test.lua` file below `tests` runs on a freshly booted calculator. See [testing.md](https://github.com/alessiodam/CEbox/blob/main/docs/testing.md) for the test API.

## The ROM

Encrypt your ROM and put it where the job can download it:

```sh
gpg --symmetric --cipher-algo AES256 -o ce.rom.gpg rom.rom
```

Store the passphrase as the `CE_ROM_KEY` secret. The action downloads the file, decrypts it with `gpg` (every GitHub hosted runner has it), unpacks gzip, checks the size and optionally `rom-sha256`, writes it to a private temporary folder, and overwrites and deletes it when the action ends.

| Input | Use it for |
| --- | --- |
| `rom-url` (+ `rom-passphrase`) | A download, decrypted when a passphrase is given. The URL is masked in logs |
| `rom-encrypted` + `rom-passphrase` | A `gpg --symmetric` file an earlier step put on the runner |
| `rom-path` | A ROM an earlier step already put on the runner. It is used in place and not deleted |
| `rom-base64` | Base64 (optionally of gzip) from an earlier step |
| none | Tests find the ROM through `CEBOX_ROM` or a `cebox.toml` next to them |

`keep-rom: true` keeps the temporary ROM and exports `CEBOX_ROM` for later steps; it is then left on the runner until the job ends.

## Examples

### Shard a large suite

```yaml
jobs:
  test:
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix:
        shard: [1/4, 2/4, 3/4, 4/4]
    steps:
      - uses: actions/checkout@v7
      - uses: alessiodam/CEbox-action@v0
        with:
          rom-url: https://example.com/ce.rom.gpg
          rom-passphrase: ${{ secrets.CE_ROM_KEY }}
          shard: ${{ matrix.shard }}
```

Every shard uploads its own artifact (`cebox-results-2-of-4`) and writes its own summary. A shard with no test files passes.

### Network programs against a local server

lwIP-CE programs reach the runner through CEbox's built-in NAT, which needs no root and no setup. `10.0.2.2` is the runner. `aliases` maps fixed addresses that your program uses to the runner, for every `calc:usb_attach("ethernet")` or `"wifi"` in the run:

```yaml
      - uses: alessiodam/CEbox-action@v0
        with:
          rom-url: https://example.com/ce.rom.gpg
          rom-passphrase: ${{ secrets.CE_ROM_KEY }}
          service: gunicorn -k gthread --threads 8 -b 127.0.0.1:8080 -b 127.0.0.1:8081 httpbin:app
          wait-for: 127.0.0.1:8080, 127.0.0.1:8081
          aliases: 192.168.84.1=127.0.0.1
          timeout: 600
```

The service runs in the background, its output goes to `service.log` in the report folder, and it is stopped when the action ends. Service containers (`services:` in the job) work too on Linux runners, since their ports are published on localhost.

### A JSON lines session

```jsonl
# ci/smoke.jsonl, one request per line
{"id": "keys", "command": "press", "arguments": {"keys": ["2", "add", "3", "enter"]}}
{"id": "text", "command": "wait_for_text", "arguments": {"text": "5"}}
{"id": "shot", "command": "screenshot"}
```

```yaml
      - uses: alessiodam/CEbox-action@v0
        with:
          rom-url: https://example.com/ce.rom.gpg
          rom-passphrase: ${{ secrets.CE_ROM_KEY }}
          run-tests: false
          session-script: ci/smoke.jsonl
          upload-artifacts: always
```

The action opens the ROM first unless the script has its own `open`. Answers are saved as `session.jsonl`, images as `session-<id>.png`, and any `"ok": false` answer fails the step. The commands are listed in [agents.md](https://github.com/alessiodam/CEbox/blob/main/docs/agents.md).

### Only install CEbox

```yaml
      - uses: alessiodam/CEbox-action@v0
        with:
          rom-url: https://example.com/ce.rom.gpg
          rom-passphrase: ${{ secrets.CE_ROM_KEY }}
          keep-rom: true
          run-tests: false
      - run: cebox script tools/explore.lua
```

`cebox` is on `PATH` for the rest of the job, and `CEBOX_ROM` points at the ROM because of `keep-rom`.

### Publish the JUnit report

```yaml
      - uses: alessiodam/CEbox-action@v0
        id: cebox
        with:
          fail-on-failure: false
          # ...
      - uses: mikepenz/action-junit-report@v6
        if: always()
        with:
          report_paths: ${{ steps.cebox.outputs.report-junit }}
      - if: steps.cebox.outputs.outcome != 'passed'
        run: exit 1
```

## Inputs

| Input | Default | Meaning |
| --- | --- | --- |
| `version` | `latest` | CEbox release tag, `latest`, or a branch or commit to build |
| `repository` | `alessiodam/CEbox` | Where CEbox comes from |
| `token` | `github.token` | Token for the GitHub API, release downloads and source checkouts, so they are not rate limited |
| `install` | `auto` | `auto`: release build, else build from source. `release`: only download. `source`: always build (needs a Rust toolchain, which hosted runners have) |
| `source-ref` | `main` | What to build when `version` is `latest` and there is no release build |
| `cebox-path` | | Use this binary instead of installing |
| `cache` | `true` | Cache the installed binary |
| `rom-encrypted` | | gpg encrypted ROM file |
| `rom-passphrase` | | Decrypts the ROM from `rom-encrypted`, `rom-url` or `rom-base64` |
| `rom-url` | | ROM download, masked in logs |
| `rom-path` | | ROM already on the runner |
| `rom-base64` | | ROM as base64 |
| `rom-sha256` | | Expected SHA-256 of the ROM |
| `keep-rom` | `false` | Keep the ROM and export `CEBOX_ROM` |
| `run-tests` | `true` | Run `cebox test` |
| `working-directory` | `.` | Folder the tests run in |
| `paths` | `.` | Test files or folders, separated by spaces or new lines |
| `filter` | | Only tests whose name or file contains this text |
| `jobs` | CPU threads | Test files in parallel |
| `timeout` | `60` | Seconds per test |
| `shard` | | `INDEX/COUNT` |
| `aliases` | | `GUEST=HOST` NAT aliases, separated by commas or new lines |
| `args` | | Extra `cebox test` arguments |
| `report-dir` | `cebox-report` | `report.json`, `junit.xml`, session answers, `service.log` |
| `artifacts-dir` | `cebox-artifacts` | Screenshots, states and traces of failures |
| `fail-on-failure` | `true` | Fail the step when a test fails. Configuration errors (exit code 2) always fail |
| `service` | | Background command started before the tests |
| `wait-for` | | `host:port` list that must accept connections first |
| `wait-timeout` | `60` | Seconds to wait for `wait-for` |
| `session-script` | | JSON lines file for `cebox serve` |
| `session-open-rom` | `true` | Open the ROM first when the script does not |
| `session-fail-on-error` | `true` | Fail on an `"ok": false` answer |
| `upload-artifacts` | `on-failure` | `on-failure`, `always` or `never` |
| `artifact-name` | `cebox-results` | Artifact name, a shard adds `-INDEX-of-COUNT` |
| `artifact-retention-days` | `0` | `0` keeps the repository default |
| `summary` | `true` | Write the job summary |
| `annotations` | `true` | Annotate failing lines |

## Outputs

| Output | Meaning |
| --- | --- |
| `outcome` | `passed`, `failed`, `error` (configuration problem) or `skipped` |
| `exit-code` | Exit code of `cebox test` (0, 1 or 2) |
| `total`, `passed`, `failed`, `errors`, `skipped` | Test counts |
| `duration-ms` | Wall time of the run |
| `report-json`, `report-junit` | Report paths |
| `artifacts-dir` | Failure artifacts path |
| `artifact-url` | URL of the uploaded artifact |
| `session-output` | Path of the session answers |
| `cebox-path`, `cebox-version` | The installed binary |

## Replaying a failure

Download the artifact. Each failing test has `screenshot.png`, `trace.txt` (registers, call stack, the last 256 instructions, console output) and `state.cebox`. Open the state in the desktop app (`cebox-gui state.cebox`) or in `cebox serve` to continue from the exact moment of the failure. Runs are deterministic, so the same ROM, test and CEbox version fail the same way locally.

## Security

- The ROM is never printed. Downloads and decryption happen in Node without a shell, the file is created with mode 600 in a fresh folder under `RUNNER_TEMP` and overwritten with random bytes before it is deleted.
- Release archives are checked against the release's `SHA256SUMS` before they are unpacked.
- Inputs that reach URLs or command lines (repository, version, shard, aliases, endpoints) are validated first, and commands get argument lists, not shell strings. `service` is the exception on purpose: it is a shell command you write.
- Pin the action to a full commit SHA if your policy requires it; `v1` moves with compatible releases.

## Requirements

GitHub hosted runners have everything. Self-hosted runners need `bash`, Node 20 or newer, `tar`, `gpg` for encrypted ROMs; building from source also needs `git` and a Rust toolchain.

## License

GPL-3.0-only, like CEbox.
