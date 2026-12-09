import { createHash, randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, openSync, readFileSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { createConnection } from "node:net";
import { createSocket } from "node:dgram";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const configuredData = process.env.ACDE_APP_DATA;
const configuredSockets = process.env.ACDE_APP_SOCKETS;
if (!configuredData || !configuredSockets) {
  throw Error("ToolJet requires Dopame application data and private sockets");
}

// On the Nix-based desktop every window gets a private home. Only the
// profile storage mount is shared between windows and survives closing the
// app, so the database and the servers live there.
const standardLoader = "/lib64/ld-linux-x86-64.so.2";
const nixLoader = existsSync(standardLoader)
  ? undefined
  : readFileSync("/proc/self/maps", "utf8").match(/(\/nix\/store\/[^\s]+\/lib\/ld-linux-x86-64\.so\.2)(?:\s|$)/m)?.[1];
const profile = nixLoader && join(dirname(dirname(configuredData)), "storage", "app-tooljet");
if (profile && !existsSync(profile)) {
  try {
    mkdirSync(profile, { recursive: true, mode: 0o700 });
  } catch {}
}
let data = configuredData;
let sockets = configuredSockets;
if (profile && existsSync(profile)) {
  data = join(profile, "backend");
  sockets = join(data, "run");
}
// AF_UNIX paths are limited to 108 bytes; the profile path can be longer.
if (sockets.length > 80) {
  sockets = "/tmp/tooljet-" + createHash("sha256").update(sockets).digest("hex").slice(0, 12);
}

process.umask(0o077);
const upstreamSocket = join(sockets, "tooljet.sock");
let proxySocket = upstreamSocket;
const children = new Set<any>();
let stopping = false;
let failure = false;
let ready = false;
let startedAt = Date.now();
let readyAt = 0;
const ports: Record<string, number | string> = { postgres: "unix", upstream: "unix" };
type Phase = "starting" | "ready" | "error";
let phase: Phase = "starting";
let status = "正在准备 ToolJet";

const ring: string[] = [];
function pushLog(tag: string, chunk: Buffer | string) {
  const text = chunk.toString();
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (!line) continue;
    ring.push("[" + tag + "] " + line);
    if (ring.length > 600) ring.splice(0, ring.length - 600);
    try {
      process.stdout.write("[" + tag + "] " + line + "\n");
    } catch {}
  }
}
function log(message: string) {
  ring.push("[app] " + message);
  if (ring.length > 600) ring.splice(0, ring.length - 600);
  console.log("[app] " + message);
}
function setStatus(next: string, p: Phase = phase) {
  status = next;
  phase = p;
}

let entryDir = dirname(fileURLToPath(import.meta.url));
try {
  const arg = process.argv[1];
  if (arg) {
    const path = isAbsolute(arg) ? arg : resolve(process.cwd(), arg);
    if (existsSync(path)) entryDir = dirname(path);
  }
} catch {}
const assets = join(entryDir, "runtime");

let manifest: any = {};
try {
  manifest = JSON.parse(readFileSync(join(assets, "manifest.json"), "utf8"));
} catch {}

function stop(code: number) {
  if (stopping) return;
  stopping = true;
  setStatus("正在停止 ToolJet", "error");
  for (const child of children) {
    try {
      child.kill("SIGTERM");
    } catch {}
  }
  setTimeout(() => {
    for (const child of children) {
      try {
        child.kill("SIGKILL");
      } catch {}
    }
    process.exit(code);
  }, 5000).unref();
}
process.on("SIGTERM", () => stop(0));
process.on("SIGINT", () => stop(0));

function run(command: string, args: string[], options: any = {}, service = false): Promise<void> {
  const tag: string = options.tag || basename(command);
  const { tag: _tag, ...spawnOptions } = options;
  const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], ...spawnOptions });
  children.add(child);
  child.stdout?.on("data", (chunk: Buffer) => pushLog(tag, chunk));
  child.stderr?.on("data", (chunk: Buffer) => pushLog(tag, chunk));
  const done = new Promise<void>((resolve, reject) => {
    child.on("error", reject);
    child.once("close", (code: number | null, signal: string | null) => {
      children.delete(child);
      if (!stopping && (code !== 0 || service)) reject(Error(tag + " exited: " + (signal || code)));
      else resolve();
    });
  });
  if (service) {
    done.catch((error) => {
      console.error(error);
      if (!stopping) {
        failure = true;
        setStatus("ToolJet 服务异常退出，正在停止", "error");
        stop(1);
      }
    });
  }
  return done;
}

async function runAllow(command: string, args: string[], options: any, okCodes: number[]): Promise<number> {
  const tag: string = options.tag || basename(command);
  const { tag: _tag, ...spawnOptions } = options;
  const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], ...spawnOptions });
  children.add(child);
  child.stdout?.on("data", (chunk: Buffer) => pushLog(tag, chunk));
  child.stderr?.on("data", (chunk: Buffer) => pushLog(tag, chunk));
  const code: number = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.once("close", (exit: number | null) => {
      children.delete(child);
      resolve(exit ?? 1);
    });
  });
  if (code !== 0 && !okCodes.includes(code)) throw Error(tag + " exited: " + code);
  return code;
}

function socketAvailable(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection(path);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

function portAvailable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ port, host: "127.0.0.1" });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

async function waitForSocket(path: string, attempts = 240) {
  for (let i = 0; i < attempts && !stopping; i++) {
    if (await socketAvailable(path)) return;
    await delay(500);
  }
  throw Error("Service did not start: " + path);
}

async function waitForPort(port: number, attempts = 120) {
  for (let i = 0; i < attempts && !stopping; i++) {
    if (await portAvailable(port)) return;
    await delay(500);
  }
  throw Error("Service did not start on port " + port);
}

function httpPing(socketPath: string | null, port: number | null, path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const options: any = { path, method: "GET", headers: { host: "acde.local" }, timeout: 5000 };
    if (socketPath) options.socketPath = socketPath;
    else {
      options.host = "127.0.0.1";
      options.port = port;
    }
    const req = request(options, (res) => {
      res.resume();
      resolve(res.statusCode !== undefined && res.statusCode < 500);
    });
    req.on("error", () => resolve(false));
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
    req.end();
  });
}

async function waitForHttp(socketPath: string | null, port: number | null, path: string, attempts = 600) {
  for (let i = 0; i < attempts && !stopping; i++) {
    if (await httpPing(socketPath, port, path)) return;
    await delay(500);
  }
  throw Error("HTTP did not come up: " + (socketPath || "127.0.0.1:" + port) + path);
}

function freePort(): Promise<number> {
  // The platform preload rewrites every TCP listen() onto unix sockets, so an
  // ephemeral TCP probe would report port 0. Ask the kernel for a UDP
  // ephemeral port instead and confirm nothing is listening on it over TCP.
  return new Promise((resolve, reject) => {
    const tryProbe = (left: number) => {
      const probe = createSocket("udp4");
      probe.once("error", reject);
      probe.bind({ port: 0, address: "127.0.0.1", exclusive: true }, () => {
        const port = probe.address().port;
        probe.close(async () => {
          if (!(await portAvailable(port))) return resolve(port);
          if (left <= 0) return reject(Error("No free loopback port"));
          tryProbe(left - 1);
        });
      });
    };
    tryProbe(10);
  });
}

async function listRuntimeParts(): Promise<string[]> {
  const digest = (await readFile(join(assets, "runtime.sha256"), "utf8")).trim();
  if (!/^[0-9a-f]{64}$/.test(digest)) throw Error("Invalid runtime checksum");
  const parts = readdirSync(assets)
    .filter((name) => /^runtime\.part-\d+$/.test(name))
    .sort()
    .map((name) => join(assets, name));
  if (parts.length) return parts;
  return [join(assets, "runtime.tar.gz")];
}

async function unpack(): Promise<string> {
  const digest = (await readFile(join(assets, "runtime.sha256"), "utf8")).trim();
  const root = join(data, "runtime-" + digest.slice(0, 24));
  if (existsSync(join(root, ".ready"))) return root;
  const parts = await listRuntimeParts();
  setStatus("正在校验随包运行环境");
  const hash = createHash("sha256");
  for (const part of parts) {
    for await (const chunk of createReadStream(part)) hash.update(chunk as Buffer);
  }
  if (hash.digest("hex") !== digest) throw Error("Damaged runtime package");
  setStatus("正在安装随包运行环境（仅首次启动）");
  const temp = await mkdtemp(join(data, ".install-"));
  try {
    const tar = spawn("tar", ["-xz", "-C", temp], { stdio: ["pipe", "inherit", "inherit"] });
    const done = new Promise<void>((resolve, reject) => {
      tar.on("error", reject);
      tar.once("close", (code) => (code === 0 ? resolve() : reject(Error("tar exited: " + code))));
    });
    for (const part of parts) {
      for await (const chunk of createReadStream(part)) {
        if (!tar.stdin!.write(chunk)) await new Promise((resolve) => tar.stdin!.once("drain", resolve));
      }
    }
    tar.stdin!.end();
    await done;
    await rm(root, { recursive: true, force: true });
    await rename(temp, root);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }

  // Point every bundled program at the bundled glibc loader. Library lookup
  // goes through LD_LIBRARY_PATH: patchelf rewriting the rpath corrupts large
  // PIE binaries such as node.
  setStatus("正在准备随包运行环境");
  const patcher = join(root, "patchelf/patchelf");
  if (!existsSync(patcher)) throw Error("Missing patchelf");
  const interpreter =
    existsSync(join(root, "glibc/ld-linux-x86-64.so.2")) && (await patchelfWorks(patcher))
      ? join(root, "glibc/ld-linux-x86-64.so.2")
      : standardLoader !== undefined && existsSync(standardLoader)
        ? standardLoader
        : nixLoader;
  if (!interpreter) throw Error("No usable glibc loader found");
  const targets: string[] = [];
  const add = (path: string) => existsSync(path) && targets.push(path);
  add(join(root, "node/bin/node"));
  add(join(root, "redis/bin/redis-server"));
  // postgrest ships as a static binary; giving it an ELF interpreter would
  // make the loader treat it as shared code and break startup.
  const pgBin = join(root, "postgres/usr/lib/postgresql/16/bin");
  if (existsSync(pgBin)) for (const name of readdirSync(pgBin)) add(join(pgBin, name));
  for (const target of targets) {
    try {
      await run(patcher, ["--set-interpreter", interpreter, target], { stdio: "ignore", tag: "patchelf" });
    } catch {}
  }
  await writeFile(join(root, ".ready"), interpreter + "\n");
  for (const name of readdirSync(data)) {
    if (name.startsWith("runtime-") && join(data, name) !== root) {
      await rm(join(data, name), { recursive: true, force: true }).catch(() => {});
    }
  }
  return root;
}

async function patchelfWorks(patcher: string): Promise<boolean> {
  try {
    await run(patcher, ["--version"], { stdio: "ignore", tag: "patchelf" });
    return true;
  } catch {
    return false;
  }
}

type AppSecrets = {
  lockboxMasterKey: string;
  secretKeyBase: string;
  pgrstJwtSecret: string;
  redisPassword: string;
};

async function loadSecrets(): Promise<AppSecrets> {
  const file = join(data, "config.json");
  try {
    const parsed = JSON.parse(await readFile(file, "utf8"));
    if (parsed.lockboxMasterKey && parsed.secretKeyBase && parsed.pgrstJwtSecret && parsed.redisPassword) {
      return parsed;
    }
  } catch {}
  const secrets: AppSecrets = {
    lockboxMasterKey: randomBytes(32).toString("hex"),
    secretKeyBase: randomBytes(64).toString("hex"),
    pgrstJwtSecret: randomBytes(32).toString("hex"),
    redisPassword: randomBytes(24).toString("hex"),
  };
  await writeFile(file, JSON.stringify(secrets, null, 2), { mode: 0o600 });
  return secrets;
}

let childSetUp = false;

async function boot() {
  await mkdir(data, { recursive: true, mode: 0o700 });
  await mkdir(sockets, { recursive: true, mode: 0o700 });
  if (!(await socketAvailable(upstreamSocket))) await rm(upstreamSocket, { force: true });
  const root = await unpack();
  const secrets = await loadSecrets();
  const env = {
    ...process.env,
    HOME: data,
    LC_ALL: "C",
    TZ: "UTC",
    NODE_OPTIONS: "",
    LD_LIBRARY_PATH: join(root, "lib"),
  };

  const pgBin = join(root, "postgres/usr/lib/postgresql/16/bin");
  const pgShare = join(root, "postgres/usr/share/postgresql/16");
  const pgData = join(data, "postgres");
  const psql = (args: string[], database = "postgres") =>
    spawnSync(join(pgBin, "psql"), ["-h", sockets, "-U", "tooljet", "-d", database, "-tAc", ...args], {
      env,
      encoding: "utf8",
    });

  setStatus("正在启动本地数据库");
  if (!existsSync(join(pgData, "PG_VERSION"))) {
    const temp = await mkdtemp(join(data, ".initdb-"));
    try {
      await run(
        join(pgBin, "initdb"),
        [
          "-D",
          temp,
          "-L",
          pgShare,
          "--username=tooljet",
          "--encoding=UTF8",
          "--locale=C.UTF-8",
          "--auth-local=trust",
          "--auth-host=reject",
        ],
        { env, tag: "postgres" },
      );
      await rename(temp, pgData);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }
  run(
    join(pgBin, "postgres"),
    [
      "-D",
      pgData,
      "-k",
      sockets,
      "-c",
      "listen_addresses=",
      "-c",
      "jit=off",
      "-c",
      "unix_socket_permissions=0700",
      "-c",
      "shared_buffers=256MB",
      "-c",
      "max_connections=128",
    ],
    { env, tag: "postgres" },
    true,
  );
  await waitForSocket(join(sockets, ".s.PGSQL.5432"));
  for (let i = 0; i < 100; i++) {
    try {
      await run(join(pgBin, "pg_isready"), ["-q", "-h", sockets, "-U", "tooljet", "-d", "postgres"], {
        env,
        tag: "postgres",
      });
      break;
    } catch (error) {
      if (i === 99) throw error;
      await delay(300);
    }
  }
  setStatus("正在准备 ToolJet 数据库");
  for (const name of ["tooljet_production", "tooljet_database", "sample_db"]) {
    let exists = false;
    for (let i = 0; i < 50; i++) {
      const out = psql([`SELECT 1 FROM pg_database WHERE datname = '${name}'`]);
      if (out.status === 0) {
        exists = out.stdout.trim() === "1";
        break;
      }
      await delay(300);
    }
    if (!exists) await run(join(pgBin, "createdb"), ["-h", sockets, "-U", "tooljet", name], { env, tag: "postgres" });
  }
  for (const name of ["tooljet_production", "tooljet_database"]) {
    psql(["CREATE EXTENSION IF NOT EXISTS pgcrypto; CREATE EXTENSION IF NOT EXISTS citext"], name);
  }

  const redisData = join(data, "redis");
  await mkdir(redisData, { recursive: true });
  const redisPort = await freePort();
  ports.redis = redisPort;
  setStatus("正在启动任务队列（Redis）");
  run(
    join(root, "redis/bin/redis-server"),
    [
      "--port",
      String(redisPort),
      "--bind",
      "127.0.0.1",
      "--requirepass",
      secrets.redisPassword,
      "--dir",
      redisData,
      "--appendonly",
      "yes",
      "--appendfsync",
      "everysec",
      "--save",
      "",
      "--maxmemory",
      "256mb",
      "--maxmemory-policy",
      "noeviction",
      "--loglevel",
      "warning",
    ],
    { env, tag: "redis" },
    true,
  );
  await waitForPort(redisPort);

  const pgrstPort = await freePort();
  ports.postgrest = pgrstPort;
  const pgrstConf = join(data, "postgrest.conf");
  await writeFile(
    pgrstConf,
    [
      `db-uri = "postgres://tooljet@/tooljet_database?host=${sockets}&port=5432"`,
      `db-pre-config = "postgrest.pre_config"`,
      `server-host = "127.0.0.1"`,
      `server-port = ${pgrstPort}`,
      `jwt-secret = "${secrets.pgrstJwtSecret}"`,
      `db-pool = 10`,
      "",
    ].join("\n"),
    { mode: 0o600 },
  );

  const appDir = join(root, "tooljet");
  const node = join(root, "node/bin/node");
  const listenShim = join(entryDir, "upstream-listen.cjs");
  const appEnv = {
    ...env,
    NODE_ENV: "production",
    TOOLJET_EDITION: "ce",
    SERVE_CLIENT: "true",
    PORT: "3000",
    LISTEN_ADDR: "127.0.0.1",
    ACDE_UPSTREAM_PORT: "3000",
    ACDE_UPSTREAM_SOCKET: upstreamSocket,
    TOOLJET_HOST: "http://acde.local",
    TOOLJET_SERVER_URL: "http://acde.local",
    PG_HOST: sockets,
    PG_PORT: "5432",
    PG_USER: "tooljet",
    PG_PASS: "tooljet",
    PG_DB: "tooljet_production",
    TOOLJET_DB: "tooljet_database",
    TOOLJET_DB_HOST: sockets,
    TOOLJET_DB_PORT: "5432",
    TOOLJET_DB_USER: "tooljet",
    TOOLJET_DB_PASS: "tooljet",
    PGRST_HOST: "http://127.0.0.1:" + pgrstPort,
    PGRST_JWT_SECRET: secrets.pgrstJwtSecret,
    PGRST_DB_PRE_CONFIG: "postgrest.pre_config",
    PGRST_DB_SCHEMA: "public",
    SAMPLE_DB: "sample_db",
    REDIS_HOST: "127.0.0.1",
    REDIS_PORT: String(redisPort),
    REDIS_PASSWORD: secrets.redisPassword,
    REDIS_DB: "0",
    LOCKBOX_MASTER_KEY: secrets.lockboxMasterKey,
    SECRET_KEY_BASE: secrets.secretKeyBase,
    DISABLE_TOOLJET_TELEMETRY: "true",
    CHECK_FOR_UPDATES: "false",
    ENABLE_MULTIPLAYER_EDITING: "true",
    WORKER: "true",
    PATH: join(root, "node/bin") + ":" + pgBin + ":" + (env.PATH || ""),
  };

  setStatus("正在执行数据库迁移（首次启动可能需要几分钟）");
  const migrateCode = await runAllow(
    node,
    ["dist/src/migration-helpers/run-all-migrations.js"],
    { env: appEnv, cwd: join(appDir, "server"), tag: "migrate" },
    [75],
  );
  if (migrateCode === 75) log("migrations skipped by another runner (unexpected in single-window mode)");

  childSetUp = true;
  setStatus("正在启动 ToolJet 服务");
  run(node, ["--require", listenShim, "dist/src/main"], { env: appEnv, cwd: join(appDir, "server"), tag: "tooljet" }, true);
  await waitForHttp(upstreamSocket, null, "/api/configs/public", 900);

  // The app's onModuleInit creates postgrest.pre_config before it starts
  // listening, so the gateway must boot only after the app is up.
  setStatus("正在启动 ToolJet 数据库网关（PostgREST）");
  run(join(root, "postgrest/bin/postgrest"), [pgrstConf], { env, cwd: data, tag: "postgrest" }, true);
  await waitForHttp(null, pgrstPort, "/");

  readyAt = Date.now();
  setStatus("运行中");
}

// Dopame starts one Bun backend per desktop window. Keep a single database
// and server set for the profile, with a private HTTP proxy in each window.
let ownerFile = "";
let lockHandle: number | null = null;
async function joinServices() {
  await mkdir(data, { recursive: true, mode: 0o700 });
  ownerFile = join(data, ".service-socket");
  const lock = openSync(join(data, ".services.lock"), "a", 0o600);
  while (!stopping) {
    const claim = spawnSync("flock", ["-n", "3"], { stdio: ["ignore", "ignore", "inherit", lock] });
    if (claim.error) throw claim.error;
    if (claim.status === 0) {
      lockHandle = lock;
      ready = false;
      await rm(ownerFile, { force: true });
      await boot();
      proxySocket = upstreamSocket;
      await writeFile(ownerFile + ".tmp", upstreamSocket);
      await rename(ownerFile + ".tmp", ownerFile);
      ready = true;
      setStatus("运行中", "ready");
      return;
    }
    if (claim.status !== 1) throw Error("Could not lock ToolJet services");
    let peer: string | undefined;
    try {
      peer = await readFile(ownerFile, "utf8");
    } catch (error: any) {
      if (error.code !== "ENOENT") throw error;
    }
    if (peer) {
      proxySocket = peer;
      while (!stopping && (await socketAvailable(peer))) {
        ready = true;
        setStatus("运行中", "ready");
        await delay(1500);
      }
    }
    ready = false;
    setStatus("正在连接本地 ToolJet 服务");
    await delay(350);
  }
}

async function restartServices() {
  setStatus("正在重启 ToolJet", "starting");
  ready = false;
  for (const child of children) {
    try {
      child.kill("SIGTERM");
    } catch {}
  }
  for (let i = 0; i < 40 && children.size > 0; i++) await delay(250);
  for (const child of children) {
    try {
      child.kill("SIGKILL");
    } catch {}
  }
  await rm(ownerFile, { force: true });
  await boot();
  proxySocket = upstreamSocket;
  await writeFile(ownerFile + ".tmp", upstreamSocket);
  await rename(ownerFile + ".tmp", ownerFile);
  ready = true;
  setStatus("运行中", "ready");
}

function health() {
  return {
    ok: phase === "ready" && ready,
    phase,
    stage: status,
    error: failure ? "服务异常退出" : "",
    uptimeSec: Math.round((Date.now() - startedAt) / 1000),
    ports,
    runtime: {
      tooljet: "v4.0.10-lts",
      node: manifest.node || "v22",
      postgresql: manifest.postgresql || "PostgreSQL 16",
      redis: manifest.redis || "redis",
      postgrest: manifest.postgrestVersion || "v12.0.2",
    },
    log: ring.slice(-80),
  };
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function pageShell(title: string, body: string): string {
  return (
    "<!doctype html><meta charset=\"utf-8\"><title>" +
    escapeHtml(title) +
    "</title><style>html,body{margin:0;background:#151515;color:#e8e8e8;font:14px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace}" +
    "header{display:flex;gap:12px;align-items:center;padding:14px 20px;border-bottom:1px solid #2a2a2a}" +
    "header h1{font-size:15px;margin:0;font-weight:600}a{color:#6cb6ff;text-decoration:none}a:hover{text-decoration:underline}" +
    "main{padding:18px 20px;max-width:1100px}pre{background:#101010;border:1px solid #262626;border-radius:8px;padding:12px;overflow:auto;white-space:pre-wrap}" +
    "code{background:#101010;border-radius:4px;padding:1px 5px}.chip{display:inline-block;border:1px solid #333;border-radius:999px;padding:2px 10px;margin-right:8px}" +
    "button{background:#262626;border:1px solid #3a3a3a;color:#e8e8e8;border-radius:8px;padding:7px 14px;cursor:pointer;font:inherit}button:hover{background:#303030}" +
    "</style><header><h1>" +
    escapeHtml(title) +
    "</h1><a href=\"/\">应用</a><a href=\"/__status\">状态</a><a href=\"/__logs\">日志</a><a href=\"/__test\">自检</a></header><main>" +
    body +
    "</main>"
  );
}

function loadingPage(): string {
  return (
    "<!doctype html><meta charset=\"utf-8\"><title>ToolJet</title>" +
    "<style>html,body{height:100%;margin:0}body{display:grid;place-items:center;background:#151515;color:#e8e8e8;font:14px system-ui,sans-serif}p{padding:0 24px;text-align:center;max-width:560px}</style>" +
    "<p role=\"status\">" +
    escapeHtml(status) +
    "</p>" +
    // In-place transition instead of location.reload(): in `acdev dev` a
    // page-initiated reload is a devreload, which restarts the backend and,
    // with a boot-gated app, turns into a reload/restart loop.
    "<script>function enter(){fetch('/',{cache:'no-store'}).then(function(r){if(!r.ok)throw new Error('not ready');return r.text()}).then(function(h){document.open();document.write(h);document.close()}).catch(function(){setTimeout(enter,900)})}" +
    "(function poll(){fetch('/_dopame/ready',{cache:'no-store'}).then(function(r){return r.json()}).then(function(s){" +
    "if(s.ready){enter();return}" +
    "if(s.status){document.querySelector('[role=status]').textContent=s.status}" +
    "setTimeout(poll,900)}).catch(function(){setTimeout(poll,1500)})})()</script>"
  );
}

function injectToolbar(html: string): string {
  const tag = '<script src="/__toolbar.js" defer></script>';
  const index = html.lastIndexOf("</body>");
  if (index === -1) return html + tag;
  return html.slice(0, index) + tag + html.slice(index);
}

function toolbarScript(): string {
  return `
(function () {
  if (window.__tjToolbar) return;
  window.__tjToolbar = true;
  var css = '#tj-bar{position:fixed;right:14px;bottom:14px;z-index:2147483647;display:flex;gap:8px;align-items:center;' +
    'background:rgba(20,20,20,.92);color:#e8e8e8;border:1px solid #333;border-radius:12px;padding:8px 12px;' +
    'font:12px/1.4 system-ui,sans-serif;box-shadow:0 8px 30px rgba(0,0,0,.45);backdrop-filter:blur(8px);max-width:calc(100vw - 28px)}' +
    '#tj-bar a,#tj-bar button{color:#e8e8e8;background:#262626;border:1px solid #3a3a3a;border-radius:8px;padding:4px 10px;' +
    'font:inherit;text-decoration:none;cursor:pointer}#tj-bar a:hover,#tj-bar button:hover{background:#323232}' +
    '#tj-bar button:focus-visible,#tj-bar a:focus-visible{outline:2px solid #6cb6ff;outline-offset:2px}' +
    '#tj-dot{width:9px;height:9px;border-radius:50%;background:#e5a50a;display:inline-block}' +
    '#tj-dot[data-ok="1"]{background:#3fb950}#tj-dot[data-ok="0"]{background:#f85149}' +
    '#tj-hide{padding:4px 8px !important;font-weight:700}#tj-phase{max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}';
  var style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);
  var bar = document.createElement('div');
  bar.id = 'tj-bar';
  bar.setAttribute('role', 'toolbar');
  bar.setAttribute('aria-label', 'ToolJet 运行工具条');
  bar.innerHTML =
    '<span id="tj-dot" role="img" aria-label="运行状态"></span>' +
    '<strong>ToolJet</strong><span id="tj-phase" aria-live="polite">…</span>' +
    '<a href="/__status" target="_blank" rel="noreferrer">状态</a>' +
    '<a href="/__logs" target="_blank" rel="noreferrer">日志</a>' +
    '<a href="/__test" target="_blank" rel="noreferrer">自检</a>' +
    '<button id="tj-restart" type="button">重启服务</button>' +
    '<button id="tj-hide" type="button" aria-label="隐藏工具条">×</button>';
  (document.body || document.documentElement).appendChild(bar);
  var dot = bar.querySelector('#tj-dot');
  var label = bar.querySelector('#tj-phase');
  function poll() {
    fetch('/__health', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (h) {
      dot.setAttribute('data-ok', h.ok ? '1' : '0');
      dot.setAttribute('aria-label', h.ok ? '运行中' : (h.stage || '未就绪'));
      label.textContent = h.ok ? '运行中' : (h.stage || '…');
    }).catch(function () { dot.setAttribute('data-ok', '0'); label.textContent = '离线'; })
      .then(function () { setTimeout(poll, 4000); });
  }
  poll();
  var confirmUntil = 0;
  bar.querySelector('#tj-restart').addEventListener('click', function () {
    var now = Date.now();
    if (now > confirmUntil) {
      confirmUntil = now + 4000;
      this.textContent = '再点一次确认';
      return;
    }
    this.textContent = '重启中…';
    fetch('/__restart', { method: 'POST' }).catch(function () {}).then(function () {
      setTimeout(function () { location.reload(); }, 2500);
    });
  });
  bar.querySelector('#tj-hide').addEventListener('click', function () { bar.remove(); });
  (async function registerActions() {
    try {
      var mod = await import('acde:actions');
      var m = mod.default || mod;
      var call = function (path, options) {
        return fetch(path, Object.assign({ cache: 'no-store' }, options)).then(function (r) {
          return r.json().catch(function () { return {}; }).then(function (data) { return { status: r.status, data: data }; });
        });
      };
      var fail = function (status, data) {
        return { error: { code: 'HTTP_' + status, message: (data && (data.message || data.error)) || ('请求失败（HTTP ' + status + '）') } };
      };
      // ToolJet 4.x guards nearly every workspace API with a tj-workspace-id
      // header carrying the organization UUID. GET /api/session is the only
      // guarded route that works without it, so bootstrap from there.
      var session = async function () {
        var r = await call('/api/session');
        var data = r.data || {};
        var id = data.current_organization_id || data.organization_id;
        var slug = data.current_organization_slug || data.organization_slug;
        if (!id) throw new Error('未检测到登录会话或工作区，请先在 ToolJet 中登录');
        return { id: id, slug: slug };
      };
      var callAs = function (ws, path, options) {
        var opts = Object.assign({}, options || {});
        opts.headers = Object.assign({ 'tj-workspace-id': ws }, (options && options.headers) || {});
        return call(path, opts);
      };
      m.handle('get_status', async function () { return { ok: true, output: await fetch('/__health').then(function (r) { return r.json(); }) }; });
      m.handle('get_logs', async function (args) {
        var h = await fetch('/__health').then(function (r) { return r.json(); });
        var n = Math.min(Math.max(Number(args && args.lines) || 120, 1), 400);
        return { ok: true, output: { lines: h.log.slice(-n) } };
      });
      m.handle('create_workspace', async function (args) {
        var r = await call('/api/onboarding/setup-super-admin', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: args.name, email: args.email, password: args.password, workspaceName: args.workspaceName })
        });
        return r.status < 400 ? { ok: true, output: r.data } : fail(r.status, r.data);
      });
      m.handle('create_app', async function (args) {
        var ws = await session();
        var r = await callAs(ws.id, '/api/apps', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: args.name, type: 'front-end' })
        });
        if (r.status >= 400) return fail(r.status, r.data);
        var app = (r.data && (r.data.app || r.data)) || {};
        var appSlug = app.slug || app.id || '';
        var openPath = '/' + (ws.slug || ws.id) + '/apps/' + appSlug;
        return { ok: true, output: { app: app, openPath: openPath } };
      });
      m.handle('create_table', async function (args) {
        var ws = await session();
        var input = args.columns && args.columns.length ? args.columns : [
          { name: 'id', type: 'serial', primary: true }, { name: 'name', type: 'character varying' }
        ];
        var hasPk = input.some(function (c) { return c.primary === true || c.is_primary_key === true; });
        var columns = input.map(function (c, i) {
          var col = {
            column_name: c.name || c.column_name,
            data_type: c.type || c.data_type,
            constraints_type: {
              is_not_null: c.notNull === true || c.is_not_null === true,
              is_primary_key: !hasPk ? i === 0 : (c.primary === true || c.is_primary_key === true),
              is_unique: c.unique === true || c.is_unique === true
            },
            configurations: {}
          };
          // ToolJet rejects column_default "" on serial columns (typeof "" !== "serial"),
          // so only send the field when a real default was supplied.
          var def = c.default !== undefined ? c.default : c.column_default;
          if (def !== undefined && def !== '') col.column_default = def;
          return col;
        });
        var r = await callAs(ws.id, '/api/tooljet-db/organizations/' + ws.id + '/table', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ table_name: args.tableName, columns: columns, foreign_keys: [] })
        });
        return r.status < 400 ? { ok: true, output: r.data } : fail(r.status, r.data);
      });
      m.handle('open_page', async function (args) {
        var path = String(args.path || '/');
        if (path.charAt(0) !== '/') path = '/' + path;
        window.open(path, '_blank', 'noopener');
        return { ok: true, output: { opened: path } };
      });
      m.handle('list_tables', async function () {
        var ws = await session();
        var r = await callAs(ws.id, '/api/tooljet-db/organizations/' + ws.id + '/tables');
        return r.status < 400 ? { ok: true, output: { tables: r.data } } : fail(r.status, r.data);
      });
      m.handle('seed_demo_data', async function (args) {
        var ws = await session();
        var tableName = String(args.tableName || '');
        var rows = Array.isArray(args.rows) ? args.rows : [];
        if (!tableName || !rows.length) return { error: { code: 'invalid_args', message: '需要 tableName 和非空 rows 数组' } };
        var r = await callAs(ws.id, '/api/tooljet-db/organizations/' + ws.id + '/table/' + encodeURIComponent(tableName) + '/rows', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ rows: rows })
        });
        return r.status < 400 ? { ok: true, output: { inserted: rows.length, table: tableName } } : fail(r.status, r.data);
      });
    } catch (error) {}
  })();
})();
`;
}

const server = createServer((req, res) => {
  const url = req.url || "/";
  const path = url.split("?")[0];

  if (path === "/_dopame/ready") {
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ ready: ready && phase === "ready", failure, status }));
    return;
  }
  if (path === "/__health") {
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(health()));
    return;
  }
  if (path === "/__toolbar.js") {
    res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
    res.end(toolbarScript());
    return;
  }
  if (path === "/__status") {
    const h = health();
    const body =
      "<p><span class=\"chip\">phase: " + escapeHtml(h.phase) + "</span><span class=\"chip\">stage: " + escapeHtml(h.stage) +
      "</span><span class=\"chip\">uptime: " + h.uptimeSec + "s</span></p>" +
      "<p>端口：postgres/upstream 使用私有 AF_UNIX socket；redis=" + String(ports.redis || "?") + "，postgrest=" + String(ports.postgrest || "?") + "（127.0.0.1）</p>" +
      "<p>版本：" + escapeHtml(JSON.stringify(h.runtime)) + "</p>" +
      "<p><button onclick=\"fetch('/__restart',{method:'POST'}).then(function(){location.reload()})\">重启服务</button></p>" +
      "<pre>" + escapeHtml(JSON.stringify(h, null, 2)) + "</pre>" +
      "<script>setTimeout(function(){fetch('/_dopame/ready').then(function(r){return r.json()}).then(function(s){if(s.ready&&location.pathname==='/__status'){}})},1500)</script>";
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(pageShell("ToolJet 运行状态", body));
    return;
  }
  if (path === "/__logs") {
    const lines = /format=json/.test(url) ? ring.slice(-400) : null;
    if (lines) {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ lines }));
      return;
    }
    const body = "<pre>" + escapeHtml(ring.slice(-400).join("\n")) + "</pre>" +
      "<p><a href=\"/__logs?format=json\">JSON</a></p>";
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(pageShell("ToolJet 日志", body));
    return;
  }
  if (path === "/__test") {
    const body =
      "<p>验收自检（页面内执行）：</p>" +
      "<pre id=\"out\">运行中…</pre>" +
      "<script>(async function(){" +
      "var out=document.getElementById('out');var lines=[];" +
      "function add(name,ok,extra){lines.push((ok?'PASS':'FAIL')+'  '+name+(extra?'  '+extra:''));out.textContent=lines.join('\\n')}" +
      "try{var h=await fetch('/__health').then(function(r){return r.json()});add('/__health',h.ok===true,'phase='+h.phase)}catch(e){add('/__health',false,e.message)}" +
      "try{var c=await fetch('/api/configs/public').then(function(r){return r.status});add('/api/configs/public',c===200,'HTTP '+c)}catch(e){add('/api/configs/public',false,e.message)}" +
      "try{var r=await fetch('/').then(function(r){return r.text()});add('首页注入工具条',r.indexOf('/__toolbar.js')!==-1)}catch(e){add('首页注入工具条',false,e.message)}" +
      "})()</script>";
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(pageShell("ToolJet 自检", body));
    return;
  }
  if (path === "/__restart") {
    if (req.method !== "POST") {
      res.writeHead(405, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "POST only" }));
      return;
    }
    if (lockHandle === null) {
      res.writeHead(409, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "本窗口不持有服务，重启请通过主窗口操作" }));
      return;
    }
    res.writeHead(202, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ ok: true, restarted: true }));
    restartServices().catch((error) => {
      failure = true;
      setStatus("重启失败：" + String(error && error.message ? error.message : error), "error");
      console.error(error);
    });
    return;
  }

  if (!ready || phase !== "ready") {
    if (req.method === "GET" && (path === "/" || (req.headers.accept || "").includes("text/html"))) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(loadingPage());
      return;
    }
    if (path === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(503, { "retry-after": "1", "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ ok: false, phase, stage: status }));
    return;
  }

  const wantsHtml =
    req.method === "GET" && (path === "/" || (req.headers.accept || "").includes("text/html"));
  const headers: Record<string, any> = { ...req.headers, host: "acde.local" };
  if (wantsHtml) headers["accept-encoding"] = "identity";
  const proxy = request(
    { socketPath: proxySocket, method: req.method, path: url, headers },
    (reply) => {
      const type = String(reply.headers["content-type"] || "");
      const injectable = wantsHtml && reply.statusCode === 200 && type.includes("text/html");
      if (!injectable) {
        res.writeHead(reply.statusCode ?? 502, reply.headers);
        reply.pipe(res);
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      let fellBack = false;
      reply.on("data", (chunk: Buffer) => {
        if (fellBack) return;
        size += chunk.length;
        if (size > 4 * 1024 * 1024) {
          fellBack = true;
          res.writeHead(reply.statusCode ?? 200, reply.headers);
          for (const buffered of chunks) res.write(buffered);
          res.write(chunk);
          reply.pipe(res);
          return;
        }
        chunks.push(chunk);
      });
      reply.on("end", () => {
        if (fellBack) return;
        const body = injectToolbar(Buffer.concat(chunks).toString("utf8"));
        const outHeaders: Record<string, any> = { ...reply.headers };
        delete outHeaders["content-length"];
        delete outHeaders["content-encoding"];
        outHeaders["content-type"] = "text/html; charset=utf-8";
        res.writeHead(reply.statusCode ?? 200, outHeaders);
        res.end(body);
      });
    },
  );
  proxy.on("error", () => {
    if (!res.headersSent) {
      res.writeHead(502, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(
        pageShell(
          "ToolJet 暂时不可用",
          "<p>上游服务连接失败，页面会自动刷新。</p><meta http-equiv=\"refresh\" content=\"5\"><p><a href=\"/__status\">查看状态</a> · <a href=\"/__logs\">查看日志</a></p>",
        ),
      );
    } else res.end();
  });
  res.on("close", () => proxy.destroy());
  req.pipe(proxy);
});
server.requestTimeout = 0;
server.timeout = 0;
server.on("upgrade", (req, client: any, head: Buffer) => {
  if (!ready || phase !== "ready") {
    client.destroy();
    return;
  }
  const peer = createConnection(proxySocket, () => {
    const lines: string[] = [];
    for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(req.rawHeaders[i] + ": " + req.rawHeaders[i + 1]);
    peer.write(req.method + " " + req.url + " HTTP/" + req.httpVersion + "\r\n" + lines.join("\r\n") + "\r\n\r\n");
    if (head.length) peer.write(head);
    peer.pipe(client);
    client.pipe(peer);
  });
  client.on("error", () => peer.destroy());
  peer.on("error", () => client.destroy());
  client.on("close", () => peer.destroy());
  peer.on("close", () => client.destroy());
});
server.listen(3000);

joinServices().catch((error) => {
  failure = true;
  setStatus("ToolJet 启动失败，请查看应用日志", "error");
  console.error(error);
  for (const child of children) {
    try {
      child.kill("SIGTERM");
    } catch {}
  }
});
