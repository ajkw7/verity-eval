import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import zlib from "node:zlib";

import { readText, requestUpstream } from "../src/replay/upstream.js";

async function withServer(
  handler: http.RequestListener,
  use: (url: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await use(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

const post = { method: "POST", headers: { authorization: "Bearer k" }, body: "{}" } as const;

describe("upstream requests", () => {
  it("follows redirects like fetch, without the key when they lead to another origin", async () => {
    const seen: string[] = [];
    const log = (req: http.IncomingMessage) =>
      seen.push(`${req.method} ${req.url} ${req.headers.authorization ?? "-"}`);
    await withServer(
      (req, res) => {
        log(req);
        res.end("other");
      },
      async (other) => {
        await withServer(
          (req, res) => {
            log(req);
            const targets: Record<string, [number, string]> = {
              "/keep": [307, "/end"],
              "/get": [302, "/end"],
              "/away": [308, `${other}/end`],
              "/loop": [307, "/loop"],
            };
            const target = targets[req.url ?? ""];
            if (target) {
              res.writeHead(target[0], { location: target[1] });
            }
            res.end("same");
          },
          async (url) => {
            assert.equal(await readText(await requestUpstream(`${url}/keep`, post)), "same");
            assert.equal(await readText(await requestUpstream(`${url}/get`, post)), "same");
            assert.equal(await readText(await requestUpstream(`${url}/away`, post)), "other");
            assert.deepEqual(seen, [
              "POST /keep Bearer k",
              "POST /end Bearer k",
              "POST /get Bearer k",
              "GET /end Bearer k",
              "POST /away Bearer k",
              "POST /end -",
            ]);
            await assert.rejects(requestUpstream(`${url}/loop`, post), /too many redirects/);
          },
        );
      },
    );
  });

  it("decodes replies that are compressed although it did not ask for that", async () => {
    const encoders = {
      gzip: zlib.gzipSync,
      deflate: zlib.deflateSync,
      br: zlib.brotliCompressSync,
    };
    await withServer(
      (req, res) => {
        const name = (req.url ?? "").slice(1) as keyof typeof encoders;
        res.writeHead(200, { "content-encoding": name });
        res.end(encoders[name]("h\u00e9llo"));
      },
      async (url) => {
        for (const name of Object.keys(encoders)) {
          assert.equal(await readText(await requestUpstream(`${url}/${name}`)), "h\u00e9llo", name);
        }
      },
    );
  });

  it("stops with the reason of the signal, before and during the reply", async () => {
    await withServer(
      (req, res) => {
        if (req.url === "/partial") {
          res.write("part");
        }
      },
      async (url) => {
        const timeout = { name: "TimeoutError" };
        await assert.rejects(
          requestUpstream(`${url}/silent`, { signal: AbortSignal.timeout(50) }),
          timeout,
        );
        const signal = AbortSignal.timeout(200);
        const partial = await requestUpstream(`${url}/partial`, { signal });
        await assert.rejects(readText(partial, signal), timeout);
      },
    );
  });

  it("reports connection failures, truncated replies and unusable URLs", async () => {
    let closedUrl = "";
    await withServer(
      (_req, res) => {
        res.writeHead(200, { "content-length": "100" });
        res.write("part", () => res.destroy());
      },
      async (url) => {
        closedUrl = url;
        await assert.rejects(async () => readText(await requestUpstream(url)));
      },
    );
    await assert.rejects(requestUpstream(closedUrl), /ECONNREFUSED/);
    await assert.rejects(
      requestUpstream(closedUrl.replace("127.0.0.1", "localhost")),
      /ECONNREFUSED/,
    );
    await assert.rejects(requestUpstream("ftp://127.0.0.1/x"), /unsupported upstream URL/);
    await assert.rejects(requestUpstream("nonsense"), /Invalid URL/);
  });
});
