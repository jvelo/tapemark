/*
 * SPDX-License-Identifier: MPL-2.0
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { createServer, request, type IncomingMessage } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import BetterSqlite3 from "better-sqlite3";
import { describe, it, expect, beforeAll, afterAll } from "vitest";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "../../../..");

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => (port ? resolve(port) : reject(new Error("no port"))));
    });
    srv.on("error", reject);
  });
}

async function waitForServer(base: string): Promise<void> {
  for (let i = 0; i < 80; i++) {
    try {
      const res = await fetch(base + "/");
      if (res.status > 0) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`server at ${base} did not start`);
}

function startServer(port: number, dbPaths: string[]): ChildProcess {
  const cliEntry = join(ROOT, "packages/cli/src/index.ts");
  return spawn(
    process.execPath,
    ["--import", "tsx", cliEntry, "serve", ...dbPaths, "--port", String(port)],
    { cwd: ROOT, stdio: "ignore" },
  );
}

const TS = Date.now();

describe("serve (single DB)", () => {
  const DB = join(tmpdir(), `tapemark-serve-single-${TS}.db`);
  let port: number;
  let base: string;
  let child: ChildProcess | undefined;

  beforeAll(async () => {
    const raw = new BetterSqlite3(DB);
    raw.exec(`
      CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
      INSERT INTO users VALUES (1, 'Alice');
    `);
    raw.close();

    port = await getFreePort();
    base = `http://localhost:${port}`;
    child = startServer(port, [DB]);
    await waitForServer(base);
  }, 30000);

  afterAll(() => {
    child?.kill();
    try { unlinkSync(DB); } catch {}
  });

  it("GET / returns 200 and lists the users table", async () => {
    const res = await fetch(`${base}/`);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("users");
  });

  it("forbids framing", async () => {
    const res = await fetch(`${base}/`);
    expect(res.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
  });

  it("GET /users returns 200 and contains Alice", async () => {
    const res = await fetch(`${base}/users`);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("Alice");
  });

  it("GET /does-not-exist returns 404", async () => {
    const res = await fetch(`${base}/does-not-exist`);
    expect(res.status).toBe(404);
  });

  it("POST /users/new creates a row and GET /users shows Bob", async () => {
    const res = await fetch(`${base}/users/new`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ name: "Bob" }).toString(),
      redirect: "manual",
    });
    expect(res.status).toBeGreaterThanOrEqual(300);
    expect(res.status).toBeLessThan(400);

    const listRes = await fetch(`${base}/users`);
    expect(listRes.status).toBe(200);
    const body = await listRes.text();
    expect(body).toContain("Bob");
  });

  it.each([
    [{}, true],
    [{ "sec-fetch-site": "cross-site" }, false],
    [{ referer: "http://evil.test/" }, false],
  ])("for a SQL console link with headers %j, runs the query: %s", async (headers, runs) => {
    const res = await fetch(`${base}/_tapemark_sql?sql=SELECT+name+FROM+users`, { headers });
    expect(res.status).toBe(200);
    expect((await res.text()).includes("Alice")).toBe(runs);
  });
});

describe("serve (multi DB)", () => {
  const DBA = join(tmpdir(), `tapemark-serve-alpha-${TS}.db`);
  const DBB = join(tmpdir(), `tapemark-serve-beta-${TS}.db`);
  // Expected URL prefixes derived from basenames (strip .db, keep alphanumeric/_/-)
  const prefixA = `tapemark-serve-alpha-${TS}`;
  const prefixB = `tapemark-serve-beta-${TS}`;
  let port: number;
  let base: string;
  let child: ChildProcess | undefined;

  beforeAll(async () => {
    const rawA = new BetterSqlite3(DBA);
    rawA.exec(`
      CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
      INSERT INTO users VALUES (1, 'Alice');
    `);
    rawA.close();

    const rawB = new BetterSqlite3(DBB);
    rawB.exec(`
      CREATE TABLE tags (id INTEGER PRIMARY KEY, label TEXT NOT NULL);
      INSERT INTO tags VALUES (1, 'typescript');
    `);
    rawB.close();

    port = await getFreePort();
    base = `http://localhost:${port}`;
    child = startServer(port, [DBA, DBB]);
    await waitForServer(base);
  }, 30000);

  afterAll(() => {
    child?.kill();
    try { unlinkSync(DBA); } catch {}
    try { unlinkSync(DBB); } catch {}
  });

  it("GET / lists both database names", async () => {
    const res = await fetch(`${base}/`);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain(prefixA);
    expect(body).toContain(prefixB);
  });

  it("GET /<alpha>/users returns 200 with a users row", async () => {
    const res = await fetch(`${base}/${prefixA}/users`);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("Alice");
  });

  it("GET /<unknown-db>/whatever returns 404 with Not Found", async () => {
    const res = await fetch(`${base}/no-such-db/whatever`);
    expect(res.status).toBe(404);
    const body = await res.text();
    expect(body).toContain("Not Found");
  });

  it("GET /_tapemark/styles.css returns 200 with text/css", async () => {
    const res = await fetch(`${base}/_tapemark/styles.css`);
    expect(res.status).toBe(200);
    const ct = res.headers.get("content-type") ?? "";
    expect(ct).toContain("text/css");
  });
});

describe("serve (network defaults)", () => {
  const cliEntry = join(ROOT, "packages/cli/src/index.ts");
  let dir: string;
  const children: ChildProcess[] = [];

  const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
  const serveArgs = (args: string[]) => ["--import", tsx, cliEntry, "serve", ...args];
  // tsx looks for the JSX settings in the working directory otherwise.
  const env = { ...process.env, TSX_TSCONFIG_PATH: join(ROOT, "tsconfig.json") };

  /** Resolves with all output once the URL is printed and the stderr warning,
   *  if any, had time to follow it. */
  async function start(...args: string[]): Promise<{ output: string; url: URL }> {
    const child = spawn(process.execPath, serveArgs(args), { cwd: dir, env });
    children.push(child);
    let output = "";
    child.stdout!.on("data", (d) => (output += d));
    child.stderr!.on("data", (d) => (output += d));
    for (let i = 0; i < 150; i++) {
      const url = output.match(/^http:\/\/\S+$/m);
      if (url) {
        await new Promise((r) => setTimeout(r, 200));
        return { output, url: new URL(url[0]) };
      }
      if (child.exitCode !== null) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`serve did not start: ${output}`);
  }

  /** Runs `serve` with arguments it must refuse and returns its stderr. */
  function runToFailure(...args: string[]): string {
    const { status, stderr } = spawnSync(process.execPath, serveArgs(args), {
      cwd: dir, env, encoding: "utf8", timeout: 15000,
    });
    expect(status).toBe(1);
    return stderr;
  }

  /** Unlike `fetch`, lets a test set Host and Sec-Fetch-Site. */
  function send(
    url: URL,
    path: string,
    headers: Record<string, string> = {},
    method = "GET",
    body?: string,
  ): Promise<{ status: number; text: string }> {
    return new Promise((resolve, reject) => {
      const req = request(
        { host: url.hostname.replace(/[[\]]/g, ""), port: url.port, path, method, headers },
        async (res: IncomingMessage) => {
          let text = "";
          for await (const chunk of res) text += chunk;
          resolve({ status: res.statusCode!, text });
        },
      );
      req.on("error", reject);
      req.end(body);
    });
  }

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "tapemark-serve-"));
    for (const file of ["a.db", "b.db", "3333", "0001"]) {
      const raw = new BetterSqlite3(join(dir, file));
      raw.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO users VALUES (1, 'Alice');");
      raw.close();
    }
  });

  afterAll(() => {
    for (const child of children) child.kill();
    rmSync(dir, { recursive: true, force: true });
  });

  describe("on the default host", () => {
    let url: URL;
    let output: string;

    beforeAll(async () => {
      ({ url, output } = await start("a.db", "--port", "0"));
    }, 20000);

    it("listens on 127.0.0.1 without a warning", () => {
      expect(url.hostname).toBe("127.0.0.1");
      expect(output).not.toContain("Warning");
    });

    it.each(["localhost", "localhost:8080", "LOCALHOST", "db.localhost:1", "127.0.0.1", "127.1.2.3:80", "[::1]:9000"])(
      "accepts Host %s",
      async (host) => {
        expect((await send(url, "/users", { host })).status).toBe(200);
      },
    );

    it.each(["evil.test", "evil.test:3333", "localhost.evil.test", "127.0.0.1.evil.test", "notlocalhost", "192.168.1.10", "[::2]"])(
      "rejects Host %s",
      async (host) => {
        const res = await send(url, "/users", { host });
        expect(res.status).toBe(403);
        expect(res.text).not.toContain("Alice");
      },
    );

    const FORM = { "content-type": "application/x-www-form-urlencoded" };

    it("rejects cross-origin writes and leaves the data alone", async () => {
      const attacks: Record<string, string>[] = [
        { "sec-fetch-site": "cross-site", origin: "https://evil.test" },
        { "sec-fetch-site": "same-site", origin: "http://127.0.0.1:1" },
        { origin: "https://evil.test" },
        { origin: "null" },
      ];
      for (const headers of attacks) {
        expect((await send(url, "/users/1", { ...FORM, ...headers }, "POST", "name=Mallory")).status).toBe(403);
      }
      expect((await send(url, "/users")).text).toContain("Alice");
    });

    it("rejects a cross-origin write without waiting for its body", async () => {
      const status = await new Promise((resolve, reject) => {
        const req = request(
          {
            host: "127.0.0.1", port: url.port, path: "/users/1", method: "POST",
            headers: { ...FORM, "content-length": "100", "sec-fetch-site": "cross-site" },
          },
          (res) => {
            resolve(res.statusCode);
            req.destroy();
          },
        );
        req.on("error", reject);
        req.flushHeaders();
      });
      expect(status).toBe(403);
    });

    it("accepts same-origin writes, also through a port forward", async () => {
      const requests: Record<string, string>[] = [
        { "sec-fetch-site": "same-origin" },
        { host: "localhost:8080", origin: "http://localhost:8080" },
      ];
      for (const headers of requests) {
        expect((await send(url, "/users/new", { ...FORM, ...headers }, "POST", "name=Bob")).status).toBe(302);
      }
    });

    it("answers malformed percent-encoding with a 400", async () => {
      expect((await send(url, "/%zz")).status).toBe(400);
      expect((await send(url, "/users/%zz")).status).toBe(400);
    });
  });

  it("warns on a wildcard host, skips the Host check and still blocks cross-origin writes", async () => {
    const { url, output } = await start("--host=0.0.0.0", "--port=0", "a.db");

    expect(url.hostname).toBe("localhost");
    expect(output).toMatch(/^Warning: no authentication\..*0\.0\.0\.0/m);
    expect((await send(url, "/users", { host: "my-machine.test" })).status).toBe(200);
    const write = await send(url, "/users/1/delete", { origin: "https://evil.test" }, "POST");
    expect(write.status).toBe(403);
  }, 20000);

  it("checks Host on an IPv4 loopback address mapped into IPv6", async () => {
    const { url, output } = await start("a.db", "--host", "::ffff:127.0.0.1", "--port", "0");

    expect(output).not.toContain("Warning");
    expect((await send(url, "/users", { host: url.host })).status).toBe(200);
    expect((await send(url, "/users", { host: "evil.test" })).status).toBe(403);
  }, 20000);

  it.each(["::1", "[::1]"])("prints a bracketed URL for --host %s", async (host) => {
    const { url, output } = await start("a.db", "--host", host, "--port", "0");

    expect(url.hostname).toBe("[::1]");
    expect(output).not.toContain("Warning");
    expect((await send(url, "/users")).status).toBe(200);
    expect((await send(url, "/users", { host: "evil.test" })).status).toBe(403);
  }, 20000);

  it("does not take flag values for files, nor files for flag values", async () => {
    const port = String(await getFreePort());
    const { output } = await start("--host", "127.0.0.1", "a.db", "--readonly", "b.db", "--port", port, "3333");
    expect(output).toContain("serving 3 databases");

    const sameName = await start("--theme", "plex", "--port=0", "3333");
    expect(sameName.output).toMatch(/serving .*3333/);
  }, 20000);

  it("gives databases with the same file name their own prefix", async () => {
    mkdirSync(join(dir, "other"), { recursive: true });
    const raw = new BetterSqlite3(join(dir, "other", "a.db"));
    raw.exec('CREATE TABLE "order items" (id INTEGER PRIMARY KEY)');
    raw.close();

    const { url } = await start("a.db", "other/a.db", "--port", "0");

    const home = (await send(url, "/")).text;
    expect(home).toContain('href="/a"');
    expect(home).toContain('href="/a-2"');
    expect((await send(url, "/a/users")).text).toContain("Alice");
    expect((await send(url, "/a-2")).text).toContain('href="/a-2/order%20items"');
    expect((await send(url, "/a-2/order%20items/new")).status).toBe(200);
  }, 20000);

  it.each(["--port abc", "--port=70000", "--port 80x", "--port", "--port -1"])(
    "rejects an invalid port: %s",
    (flags) => {
      expect(runToFailure("a.db", ...flags.split(" "))).toMatch(/^Invalid port/);
    },
    20000,
  );

  it("takes the last value of a repeated flag", async () => {
    const { url } = await start("a.db", "--port=0", "--theme", "plex", "--theme", "depart");
    expect((await send(url, "/_tapemark/styles.css")).text).toContain("#FFD043");
  }, 20000);

  it("keeps the spelling of a numeric file name after a boolean flag", async () => {
    const { output } = await start("--port=0", "--readonly", "0001");
    expect(output).toMatch(/serving .*\/0001$/m);
  }, 20000);

  it.each(["--host=", "--host=[]"])("rejects %s rather than listening everywhere", (flag) => {
    expect(runToFailure("a.db", flag)).toMatch(/^Invalid host/);
  }, 20000);

  it("does not read a file name as the value of an empty --host=", () => {
    expect(runToFailure("--host=", "a.db")).toMatch(/^Invalid host/);
  }, 20000);

  it("reports an address it cannot listen on", async () => {
    const { url } = await start("a.db", "--port", "0");
    expect(runToFailure("a.db", "--port", url.port)).toMatch(/^Cannot serve on 127\.0\.0\.1:\d+: .*EADDRINUSE/);
  }, 20000);
});
