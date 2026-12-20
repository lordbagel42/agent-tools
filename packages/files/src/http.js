import { FilesError, requireValue } from "./validation.js";

export class NetworkError extends FilesError {}

export class Client {
  constructor(server, accessToken, signal) {
    this.server = server;
    this.accessToken = accessToken;
    this.signal = signal;
  }

  async request(
    path,
    {
      method = "GET",
      json,
      body,
      headers = {},
      timeout = 30000,
      statuses = [200],
    } = {},
    consume = readJson,
  ) {
    // Paths are constructed locally or validated upload capabilities (/u/).
    const url = new URL(path, this.server);
    requireValue(
      url.origin === this.server &&
        (path.startsWith("/api/") || path.startsWith("/u/")),
      "Refusing an off-origin request.",
    );
    const controller = new AbortController();
    // The timeout measures inactivity: streamed bodies reset it on every chunk,
    // so large transfers run as long as bytes keep moving.
    let timer;
    const touch = () => {
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort(), Math.max(1, timeout));
    };
    touch();
    const signal = AbortSignal.any([this.signal, controller.signal]);
    const requestHeaders = {
      ...headers,
      origin: this.server,
      "accept-encoding": "identity",
    };
    if (this.accessToken)
      requestHeaders.authorization = `Bearer ${this.accessToken}`;
    if (json !== undefined) {
      requestHeaders["content-type"] = "application/json";
      body = JSON.stringify(json);
    } else if (body && typeof body !== "string") body = touching(body, touch);
    let response;
    try {
      response = await fetch(url, {
        method,
        headers: requestHeaders,
        body,
        signal,
        redirect: "manual",
        ...(body && typeof body !== "string" ? { duplex: "half" } : {}),
      });
      requireValue(
        response.status < 300 || response.status >= 400,
        "Service redirects are not allowed.",
      );
      if (!statuses.includes(response.status))
        throw Object.assign(
          new FilesError(`Service request failed (HTTP ${response.status}).`),
          { status: response.status },
        );
      return await consume(response, signal, touch);
    } catch (error) {
      if (this.signal.aborted) throw new FilesError("Cancelled.");
      if (controller.signal.aborted)
        throw new NetworkError("Service request timed out.");
      if (error instanceof FilesError) throw error;
      throw new NetworkError(
        "Service request failed; check connectivity and TLS configuration.",
      );
    } finally {
      clearTimeout(timer);
      controller.abort();
      if (response?.body && !response.body.locked)
        await response.body.cancel().catch(() => {});
    }
  }
}

async function* touching(source, touch) {
  for await (const chunk of source) {
    touch();
    yield chunk;
  }
}

export async function readJson(response) {
  requireValue(
    response.headers.get("content-type")?.split(";")[0].trim() ===
      "application/json",
  );
  let size = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    size += chunk.length;
    requireValue(size <= 1024 * 1024, "Service response is too large.");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new FilesError("Invalid JSON service response.");
  }
}
