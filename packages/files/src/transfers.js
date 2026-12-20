import { constants } from "node:fs";
import { link, lstat, open } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client, NetworkError } from "./http.js";
import { checkDirectory, removeOwned, sameFile } from "./state.js";
import {
  fileMetadata,
  FilesError,
  localName,
  publicUrl,
  requireValue,
  SINGLE_UPLOAD_MAX,
} from "./validation.js";

async function* chunks(handle, signal, position = 0, end = Infinity) {
  while (position < end) {
    signal.throwIfAborted();
    const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, end - position));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
    if (!bytesRead) return;
    position += bytesRead;
    yield buffer.subarray(0, bytesRead);
  }
}

// Retries network failures, server errors, and parts the service reports as
// interrupted (400), with backoff.
async function retrying(action, signal) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await action();
    } catch (error) {
      const transient =
        error instanceof NetworkError ||
        error.status === 400 ||
        error.status === 429 ||
        error.status >= 500;
      if (signal.aborted || !transient || attempt === 5) throw error;
      await delay(1000 * 2 ** attempt, undefined, { signal });
    }
  }
}

function progress(total) {
  if (!process.stderr.isTTY) return () => {};
  const gib = (bytes) => (bytes / 1024 ** 3).toFixed(2);
  return (done) =>
    process.stderr.write(
      `\rfiles: uploaded ${gib(done)} of ${gib(total)} GiB` +
        (done === total ? "\n" : ""),
    );
}

// Sends files over the single-request limit as parts, four at a time, through
// the service's capability upload URL, then publishes them.
async function uploadParts(client, handle, original, fields, signal) {
  const created = await client.request("/api/uploads", {
    method: "POST",
    json: fields,
    statuses: [201],
  });
  const prefix = `${client.server}/u/`;
  const url = created?.uploadUrl;
  requireValue(
    typeof url === "string" &&
      url.startsWith(prefix) &&
      /^[A-Za-z0-9_-]{43}$/.test(url.slice(prefix.length)),
    "Service returned an invalid upload URL.",
  );
  const { partSize, partCount } = created;
  requireValue(
    Number.isSafeInteger(partSize) &&
      partSize > 0 &&
      partCount === Math.ceil(original.size / partSize),
    "Service returned an invalid part layout.",
  );
  const path = url.slice(client.server.length);
  // One failed part stops the others instead of letting them run on.
  const failed = new AbortController();
  const parts = new Client(
    client.server,
    client.accessToken,
    AbortSignal.any([signal, failed.signal]),
  );
  const report = progress(original.size);
  let next = 1;
  let sent = 0;
  async function worker() {
    while (next <= partCount) {
      const part = next++;
      const start = (part - 1) * partSize;
      const end = Math.min(start + partSize, original.size);
      await retrying(
        () =>
          parts.request(`${path}/${part}`, {
            method: "PUT",
            body: chunks(handle, signal, start, end),
            timeout: 120000,
            headers: {
              "content-type": "application/octet-stream",
              "content-length": String(end - start),
            },
          }),
        signal,
      );
      sent += end - start;
      report(sent);
    }
  }
  try {
    await Promise.all(
      Array.from({ length: Math.min(4, partCount) }, () =>
        worker().catch((error) => {
          failed.abort();
          throw error;
        }),
      ),
    );
  } catch (error) {
    if (signal.aborted) throw new FilesError("Cancelled.");
    throw error;
  }
  return { path };
}

async function unchangedUpload(handle, path, original) {
  const current = await handle.stat();
  const named = await lstat(path);
  requireValue(
    sameFile(current, original) &&
      sameFile(named, original) &&
      !named.isSymbolicLink() &&
      current.size === original.size &&
      current.mtimeMs === original.mtimeMs &&
      current.ctimeMs === original.ctimeMs,
    "Upload source changed; no successful upload can be confirmed.",
  );
}

export async function upload(client, path, expires, share, signal) {
  const handle = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const original = await handle.stat();
    requireValue(
      original.isFile(),
      "Upload source must be a regular file, not a symlink or device.",
    );
    const name = basename(path);
    requireValue(
      name.length > 0 && Buffer.byteLength(name) <= 1024,
      "Upload filename is too long.",
    );
    const hash = createHash("sha256");
    let count = 0;
    for await (const chunk of chunks(handle, signal)) {
      count += chunk.length;
      requireValue(count <= original.size, "Upload source changed size.");
      hash.update(chunk);
    }
    requireValue(count === original.size, "Upload source changed size.");
    const sha256 = hash.digest("hex");
    await unchangedUpload(handle, path, original);
    let response;
    if (original.size > SINGLE_UPLOAD_MAX) {
      const parts = await uploadParts(
        client,
        handle,
        original,
        {
          name,
          size: original.size,
          sha256,
          retentionSeconds: expires,
          ...(share ? { public: true } : {}),
        },
        signal,
      );
      await unchangedUpload(handle, path, original);
      response = await retrying(
        () =>
          client.request(`${parts.path}/complete`, {
            method: "POST",
            statuses: [201],
            timeout: 300000,
          }),
        signal,
      );
    } else {
      let complete = original.size === 0;
      async function* body() {
        let sent = 0;
        const sentHash = createHash("sha256");
        for await (const chunk of chunks(handle, signal)) {
          sent += chunk.length;
          requireValue(sent <= original.size, "Upload source changed size.");
          sentHash.update(chunk);
          if (sent === original.size) {
            requireValue(
              sentHash.digest("hex") === sha256,
              "Upload source changed while sending.",
            );
            await unchangedUpload(handle, path, original);
            // Verify before yielding the last bytes: a Content-Length server may
            // respond before fetch resumes the generator after that final yield.
            complete = true;
            yield chunk;
            return;
          }
          yield chunk;
        }
        throw new FilesError("Upload source changed size.");
      }
      response = await client.request("/api/files", {
        method: "POST",
        body: original.size === 0 ? "" : body(),
        timeout: 300000,
        statuses: [201],
        headers: {
          "content-type": "application/octet-stream",
          "content-length": String(original.size),
          "x-file-name": encodeURIComponent(name),
          "x-file-sha256": sha256,
          "x-file-retention-seconds": String(expires),
          ...(share ? { "x-file-public": "1" } : {}),
        },
      });
      requireValue(
        complete,
        "Service responded before upload integrity could be confirmed.",
      );
    }
    await unchangedUpload(handle, path, original);
    const file = fileMetadata(response?.file);
    requireValue(
      file.sha256 === sha256 && file.size === original.size,
      "Upload response does not match the sent file.",
    );
    if (!share) return { file };
    requireValue(
      response?.url !== undefined,
      `Uploaded ${file.id}, but the service returned no public link; it may not support sharing. Use --private.`,
    );
    try {
      return { file, url: publicUrl(response.url, client.server) };
    } catch {
      throw new FilesError(
        `Uploaded ${file.id}, but its public link was invalid; run files unshare ${file.id}.`,
      );
    }
  } finally {
    await handle.close();
  }
}

async function writeAll(handle, chunk) {
  let offset = 0;
  while (offset < chunk.length) {
    const { bytesWritten } = await handle.write(
      chunk,
      offset,
      chunk.length - offset,
    );
    requireValue(bytesWritten > 0, "Could not write download.");
    offset += bytesWritten;
  }
}

export async function download(client, id, destination, signal) {
  const metadata = await client.request(`/api/files/${id}`);
  const file = fileMetadata(metadata?.file, id);
  const output = resolve(destination ?? localName(file.name, file.id));
  const parent = dirname(output);
  const parentIdentity = await checkDirectory(parent);
  try {
    await lstat(output);
    throw new FilesError(
      `Output ${destination === undefined ? `${basename(output)} ` : ""}already exists; refusing to overwrite it.`,
    );
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const temporary = join(parent, `.files-download-${randomUUID()}.tmp`);
  const handle = await open(temporary, "wx", 0o600);
  const identity = await handle.stat();
  try {
    await client.request(
      `/api/files/${id}/content`,
      { timeout: 120000 },
      async (response, requestSignal, touch) => {
        const length = response.headers.get("content-length");
        requireValue(
          length !== null &&
            /^(0|[1-9]\d*)$/.test(length) &&
            Number(length) === file.size,
          "Download length does not match metadata.",
        );
        requireValue(
          response.headers.get("x-file-sha256") === file.sha256,
          "Download checksum header does not match metadata.",
        );
        requireValue(
          !response.headers.get("content-encoding") ||
            response.headers.get("content-encoding") === "identity",
          "Encoded download bodies are not supported.",
        );
        const hash = createHash("sha256");
        let count = 0;
        for await (const chunk of response.body) {
          requestSignal.throwIfAborted();
          touch();
          count += chunk.length;
          requireValue(count <= file.size, "Download exceeds expected length.");
          hash.update(chunk);
          await writeAll(handle, chunk);
        }
        requireValue(
          count === file.size && hash.digest("hex") === file.sha256,
          "Download failed length or SHA-256 verification.",
        );
      },
    );
    await handle.sync();
    requireValue(
      sameFile(await checkDirectory(parent), parentIdentity) &&
        sameFile(await lstat(temporary), identity),
      "Download destination changed during transfer.",
    );
    requireValue(
      (await handle.stat()).nlink === 1,
      "Download temporary file changed during transfer.",
    );
    signal.throwIfAborted();
    // link is atomic and fails if ANY object already occupies the output name.
    // Never unlink output on errors: it might belong to another caller.
    try {
      await link(temporary, output);
    } catch (error) {
      if (error.code === "EEXIST")
        throw new FilesError(
          "Output already exists; refusing to overwrite it.",
        );
      throw error;
    }
    return { file, output };
  } finally {
    await handle.close();
    await removeOwned(temporary, identity);
  }
}
