import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { copyFile, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { before, test } from "node:test";

const run = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));
let bundle;
let build;

before(async () => {
  await run(process.execPath, ["release.js"], { cwd: root });
  const manifest = JSON.parse(
    await readFile(join(root, "dist/release/manifest.json"), "utf8"),
  );
  build = manifest.build;
  bundle = join(root, "dist/release", manifest.file);
});

// Serves a manifest naming a different build, with a correct or wrong checksum.
async function setup(t, { checksum = "right", reachable = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "files-update-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cli = join(dir, "files");
  await copyFile(bundle, cli);
  const next = Buffer.from(
    (await readFile(bundle, "utf8")).replaceAll(build, "0123456789ab"),
  );
  const sha256 = createHash("sha256")
    .update(checksum === "right" ? next : Buffer.from("other"))
    .digest("hex");
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    if (req.url === "/files-cli/manifest.json")
      return res.end(
        JSON.stringify({
          build: "0123456789ab",
          file: "files-0123456789ab.mjs",
          sha256,
        }),
      );
    if (req.url === "/files-cli/files-0123456789ab.mjs") return res.end(next);
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const port = reachable ? server.address().port : 9;
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    XDG_CACHE_HOME: join(dir, "cache"),
    FILES_STATE_DIR: join(dir, "state"),
    FILES_UPDATE_URL: `http://127.0.0.1:${port}/files-cli/manifest.json`,
  };
  const files = async (extra = {}) => {
    const result = await run(process.execPath, [cli, "status"], {
      env: { ...env, ...extra },
    });
    return { ...result, contents: await readFile(cli) };
  };
  return { dir, files, next, requests };
}

test("a release build installs a newer build after the command and then waits before rechecking", async (t) => {
  const { dir, files, next, requests } = await setup(t);
  const first = await files();
  assert.equal(first.stdout, '{"authenticated":false}\n');
  assert.match(first.stderr, /updated to build 0123456789ab/);
  assert.deepEqual(first.contents, next);
  assert.deepEqual(
    (await readdir(dir)).filter((name) => name.endsWith(".tmp")),
    [],
  );
  const second = await files();
  assert.equal(second.stderr, "");
  assert.equal(requests.length, 2);
});

test("a checksum mismatch, an unreachable server, or the opt-out leaves the build alone", async (t) => {
  const original = await readFile(bundle);
  const bad = await setup(t, { checksum: "wrong" });
  const mismatch = await bad.files();
  assert.equal(mismatch.stdout, '{"authenticated":false}\n');
  assert.match(mismatch.stderr, /auto-update skipped: .*checksum/);
  assert.deepEqual(mismatch.contents, original);

  const offline = await (await setup(t, { reachable: false })).files();
  assert.equal(offline.stderr, "");
  assert.deepEqual(offline.contents, original);

  const optOut = await setup(t);
  const disabled = await optOut.files({ FILES_NO_UPDATE: "1" });
  assert.deepEqual(disabled.contents, original);
  assert.deepEqual(optOut.requests, []);
});

test("a source checkout never updates itself", async () => {
  const source = join(root, "src/cli.js");
  const env = {
    PATH: process.env.PATH,
    FILES_UPDATE_URL: "http://127.0.0.1:9/",
  };
  const version = await run(process.execPath, [source, "--version"], { env });
  assert.equal(version.stdout, "source\n");
  await assert.rejects(
    run(process.execPath, [source, "update"], { env }),
    (error) => /runs from source/.test(error.stderr),
  );
});
