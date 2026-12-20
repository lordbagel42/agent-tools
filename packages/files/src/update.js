/* global FILES_BUILD, FILES_MANIFEST_URL */
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  mkdir,
  readFile,
  realpath,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { FilesError, requireValue } from "./validation.js";

// Release bundles define FILES_BUILD; source checkouts and `tools install` copies
// have no build and never replace themselves.
export const BUILD = typeof FILES_BUILD === "string" ? FILES_BUILD : null;
const MANIFEST =
  process.env.FILES_UPDATE_URL ||
  (typeof FILES_MANIFEST_URL === "string" ? FILES_MANIFEST_URL : null);
const RECHECK_MS = 5 * 60_000;
const MAX_SIZE = 8 * 1024 * 1024;

function cachePath() {
  const xdg = process.env.XDG_CACHE_HOME;
  const base =
    process.platform === "darwin"
      ? join(homedir(), "Library", "Caches")
      : xdg && isAbsolute(xdg)
        ? xdg
        : join(homedir(), ".cache");
  return join(base, "agent-tools", "files", "update.json");
}

async function fetchBytes(url, signal, timeout, limit) {
  const response = await fetch(url, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
    headers: { "cache-control": "no-cache" },
  });
  if (!response.ok) throw new Error("unexpected status");
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw new Error("too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function latest(signal) {
  let manifest;
  try {
    manifest = JSON.parse(
      (await fetchBytes(MANIFEST, signal, 3000, 4096)).toString(),
    );
  } catch {
    throw Object.assign(
      new FilesError("Could not fetch the update manifest."),
      { offline: true },
    );
  }
  requireValue(
    /^[0-9a-f]{12}$/.test(manifest?.build) &&
      manifest.file === `files-${manifest.build}.mjs` &&
      /^[0-9a-f]{64}$/.test(manifest.sha256),
    "the update manifest is malformed.",
  );
  return manifest;
}

async function install(manifest, signal) {
  // The running bundle itself, never a wrapper that imported it.
  const target = await realpath(fileURLToPath(import.meta.url));
  try {
    await access(dirname(target), constants.W_OK);
  } catch {
    throw new FilesError("cannot write to the install directory.");
  }
  let body;
  try {
    body = await fetchBytes(
      new URL(manifest.file, MANIFEST),
      signal,
      15_000,
      MAX_SIZE,
    );
  } catch {
    throw new FilesError("could not download the new build.");
  }
  requireValue(
    createHash("sha256").update(body).digest("hex") === manifest.sha256,
    "the download did not match its checksum.",
  );
  // Rename over the old file so the running copy and concurrent runs stay intact.
  const temp = join(dirname(target), `.files-${randomUUID()}.tmp`);
  try {
    await writeFile(temp, body, { mode: 0o755, flag: "wx" });
    await rename(temp, target);
  } catch {
    await unlink(temp).catch(() => {});
    throw new FilesError("cannot replace the installed file.");
  }
}

async function remember(build) {
  const path = cachePath();
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, JSON.stringify({ build, checkedAt: Date.now() }));
}

// Runs alongside a command. Network failures stay silent; failures to install
// a build that exists are reported once per check interval.
export async function autoUpdate(signal) {
  if (!BUILD || process.env.FILES_NO_UPDATE) return;
  try {
    const last = JSON.parse(await readFile(cachePath(), "utf8"));
    if (last.build === BUILD && Date.now() - last.checkedAt < RECHECK_MS)
      return;
  } catch {
    // No usable cache: check now.
  }
  let build = BUILD;
  try {
    const manifest = await latest(signal);
    if (manifest.build !== BUILD) {
      process.stderr.write(`files: updating to build ${manifest.build}...\n`);
      await install(manifest, signal);
      build = manifest.build;
      process.stderr.write(
        `files: updated to build ${build}; your next command uses it.\n`,
      );
    }
  } catch (error) {
    if (signal.aborted) return;
    if (!error.offline)
      process.stderr.write(
        `files: auto-update skipped: ${error instanceof FilesError ? error.message : "unexpected error."}\n`,
      );
  }
  await remember(build).catch(() => {});
}

export async function update(signal) {
  requireValue(
    BUILD,
    "This copy runs from source; update it with git or tools update.",
  );
  const manifest = await latest(signal);
  if (manifest.build !== BUILD) await install(manifest, signal);
  await remember(manifest.build).catch(() => {});
  return {
    build: manifest.build,
    previous: BUILD,
    updated: manifest.build !== BUILD,
  };
}
