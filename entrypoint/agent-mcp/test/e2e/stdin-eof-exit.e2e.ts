/**
 * guards: a stdio agent-mcp is orphaned after its client closes stdin
 * tier: P
 * cites: agent-mcp CHANGELOG 2.3.20
 * gap: This cannot be observed at tier S because the open listeners holding the event loop exist only in the built, running server.
 *
 * A stdio MCP server's lifetime is its client's: when stdin closes, agent-mcp runs its shutdown and
 * exits. The default-on SSE/gateway server holds the event loop, so without this the process is
 * orphaned. Spawns the BUILT bundle (the file the published bin points at).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

const PACKAGE_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "..", "..");
const BUNDLE = join(PACKAGE_ROOT, "dist", "bundle", "index.js");
const TMP_ROOT = join(resolve(PACKAGE_ROOT, "..", ".."), "tmp", "agent-mcp", "stdin-eof-exit");

const scratch: string[] = [];
const children: ChildProcess[] = [];
const sockets: Socket[] = [];
afterEach(() => {
    for (const s of sockets.splice(0)) s.destroy();
    for (const c of children.splice(0)) c.kill("SIGKILL");
    for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const freePort = () =>
    new Promise<number>((done) => {
        const s = createServer().listen(0, "127.0.0.1", () => {
            const { port } = s.address() as AddressInfo;
            s.close(() => done(port));
        });
    });

function start(extra: NodeJS.ProcessEnv, stdin: "pipe" | "ignore" = "pipe") {
    expect(existsSync(BUNDLE), `built bundle missing: ${BUNDLE} (run nx bundle agent-mcp)`).toBe(true);
    mkdirSync(TMP_ROOT, { recursive: true });
    const root = mkdtempSync(join(TMP_ROOT, "run-"));
    scratch.push(root);
    const env: NodeJS.ProcessEnv = {
        PATH: process.env["PATH"],
        HOME: root,
        SOX_ECOSYSTEM_HOME: join(root, "sox"),
        ADHD_AGENT_DATABASE_PATH: join(root, "agents.db"),
        ADHD_AGENT_REGISTRY_DB_PATH: join(root, "registry.db"),
        ...extra,
    };
    const child = spawn(process.execPath, [BUNDLE], { cwd: root, env, stdio: [stdin, "pipe", "pipe"] });
    children.push(child);
    const io = { out: "", err: "" };
    child.stdout?.on("data", (d) => (io.out += d));
    child.stderr?.on("data", (d) => (io.err += d));
    const exited = new Promise<number | null>((done) => child.once("exit", (code) => done(code)));
    return { child, io, exited };
}

async function until(done: () => boolean, what: () => string) {
    const deadline = Date.now() + 60_000;
    while (!done()) {
        if (Date.now() > deadline) throw new Error(what());
        await new Promise((r) => setTimeout(r, 50));
    }
}

const exitWithin = (exited: Promise<number | null>, ms: number) =>
    Promise.race([exited, new Promise<"still running">((r) => setTimeout(() => r("still running"), ms))]);

async function initialize(server: ReturnType<typeof start>) {
    server.child.stdin?.write(
        JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "eof", version: "0" } },
        }) + "\n"
    );
    await until(() => server.io.out.includes('"id":1'), () => `no initialize result: ${server.io.err.slice(-2000)}`);
}

describe("agent-mcp exits when its stdio client goes away", () => {
    it("stdin closed: exits 0 with the default SSE/gateway server listening", async () => {
        const server = start({ ADHD_AGENT_SSE_PORT: String(await freePort()) });
        await initialize(server);
        server.child.stdin?.end();
        expect(await exitWithin(server.exited, 15_000), server.io.err.slice(-2000)).toBe(0);
    }, 90_000);

    it("stdin closed while a gateway request is still open: exits 0", async () => {
        const port = await freePort();
        const server = start({ ADHD_AGENT_SSE_PORT: String(port) });
        await initialize(server);
        const socket = connect(port, "127.0.0.1");
        sockets.push(socket);
        socket.on("error", () => undefined);
        await new Promise((r) => socket.once("connect", r));
        // An unfinished request: the connection is active, so server.close() alone waits on it.
        socket.write("GET / HTTP/1.1\r\nHost: localhost\r\n");
        await new Promise((r) => setTimeout(r, 200));
        server.child.stdin?.end();
        expect(await exitWithin(server.exited, 15_000), server.io.err.slice(-2000)).toBe(0);
    }, 90_000);

    it("SIGHUP: runs the shutdown and exits 0", async () => {
        const server = start({ ADHD_AGENT_SSE_ENABLED: "false" });
        await initialize(server);
        server.child.kill("SIGHUP");
        expect(await exitWithin(server.exited, 20_000)).toBe(0);
    }, 120_000);

    it("http transport: a closed stdin does not stop the daemon", async () => {
        const port = await freePort();
        const server = start(
            { ADHD_AGENT_TRANSPORT: "http", ADHD_AGENT_PORT: String(port), ADHD_AGENT_SSE_ENABLED: "false" },
            "ignore"
        );
        let up = false;
        const probe = () => {
            const s = connect(port, "127.0.0.1", () => ((up = true), s.end()));
            s.on("error", () => setTimeout(probe, 100));
        };
        probe();
        await until(() => up, () => `not listening: ${server.io.err.slice(-2000)}`);
        expect(await exitWithin(server.exited, 3_000), server.io.err.slice(-2000)).toBe("still running");
    }, 90_000);
});
