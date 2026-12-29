import http from "node:http";
import https from "node:https";
import { pipeline, type Readable } from "node:stream";
import zlib from "node:zlib";

const MAX_REDIRECTS = 20;

export interface UpstreamRequest {
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

export interface UpstreamResponse {
  status: number;
  ok: boolean;
  headers: http.IncomingHttpHeaders;
  body: Readable;
}

/** Connection errors to a name with several addresses have no message of their own. */
function describeConnectionError(err: Error): string {
  if (err.message !== "") {
    return err.message;
  }
  const { errors, code } = err as Error & { errors?: Error[]; code?: string };
  return errors?.map((e) => e.message).join(", ") || code || err.name;
}

function send(url: URL, request: UpstreamRequest): Promise<http.IncomingMessage> {
  const { method = "GET", headers, body, signal } = request;
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`unsupported upstream URL: ${url.protocol}//${url.host}`);
  }
  return new Promise((resolve, reject) => {
    const req = (url.protocol === "https:" ? https : http).request(url, {
      method,
      headers: {
        accept: "*/*",
        "accept-encoding": "identity",
        "user-agent": "node",
        ...headers,
      },
      signal,
    });
    req.on("response", resolve);
    req.on("error", (err) => {
      reject(
        signal?.aborted ? signal.reason : new Error(describeConnectionError(err), { cause: err }),
      );
    });
    req.end(body);
  });
}

/** The request that follows a redirect, as `fetch` makes it, or null if there is none to follow. */
function redirected(
  url: URL,
  request: UpstreamRequest,
  response: http.IncomingMessage,
): { url: URL; request: UpstreamRequest } | null {
  const status = response.statusCode ?? 0;
  const { location } = response.headers;
  if (![301, 302, 303, 307, 308].includes(status) || location === undefined) {
    return null;
  }
  const target = new URL(location, url);
  const headers = { ...request.headers };
  if (target.origin !== url.origin) {
    delete headers.authorization;
  }
  if (request.method === "POST" && status < 307) {
    delete headers["content-type"];
    return { url: target, request: { headers, signal: request.signal } };
  }
  return { url: target, request: { ...request, headers } };
}

/** Upstreams are asked for plain replies, but some compress them anyway. */
function decoded(response: http.IncomingMessage): Readable {
  const encoding = response.headers["content-encoding"]?.trim().toLowerCase();
  const decoder =
    encoding === "gzip" || encoding === "x-gzip"
      ? zlib.createGunzip({ flush: zlib.constants.Z_SYNC_FLUSH })
      : encoding === "deflate"
        ? zlib.createInflate({ flush: zlib.constants.Z_SYNC_FLUSH })
        : encoding === "br"
          ? zlib.createBrotliDecompress({ flush: zlib.constants.BROTLI_OPERATION_FLUSH })
          : null;
  // Errors of the response reach the reader through the decoder.
  return decoder ? pipeline(response, decoder, () => undefined) : response;
}

/**
 * Sends a request like `fetch`, but waits for the reply as long as `signal` allows. `fetch` gives
 * up after 300 seconds without headers or without new data, and slow models can take longer.
 */
export async function requestUpstream(
  url: string,
  request: UpstreamRequest = {},
): Promise<UpstreamResponse> {
  let next = { url: new URL(url), request };
  for (let redirects = 0; ; redirects += 1) {
    const response = await send(next.url, next.request);
    const target = redirected(next.url, next.request, response);
    if (!target) {
      const status = response.statusCode ?? 0;
      return {
        status,
        ok: status >= 200 && status < 300,
        headers: response.headers,
        body: decoded(response),
      };
    }
    // Lets the connection be used again. A failure while skipping the body does not matter.
    response.on("error", () => undefined).resume();
    if (redirects === MAX_REDIRECTS) {
      throw new Error("too many redirects");
    }
    next = target;
  }
}

/** Reads the whole body as UTF-8 text. */
export async function readText(response: UpstreamResponse, signal?: AbortSignal): Promise<string> {
  const chunks: Buffer[] = [];
  try {
    for await (const chunk of response.body) {
      chunks.push(chunk as Buffer);
    }
  } catch (err) {
    throw signal?.aborted ? signal.reason : err;
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}
