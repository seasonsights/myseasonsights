import { spawn } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const node = process.execPath;

const findAvailablePort = () =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });

const [frontendPort, adminPort, apiPort] = await Promise.all([
  findAvailablePort(),
  findAvailablePort(),
  findAvailablePort(),
]);

console.log(`Frontend: http://localhost:${frontendPort}`);
console.log(`Admin:    http://localhost:${frontendPort}/admin/`);
console.log(`API:      http://localhost:${apiPort}`);

const children = [];
let stopping = false;

const stopChildren = () => {
  if (stopping) return;
  stopping = true;
  for (const child of children) {
    if (!child.killed) child.kill();
  }
};

const start = (args, env) => {
  const child = spawn(node, args, {
    cwd: root,
    env: { ...process.env, ...env },
    stdio: "inherit",
  });
  children.push(child);
  child.once("error", (error) => {
    console.error("Could not start development process:", error.message);
    stopChildren();
    process.exitCode = 1;
  });
  child.once("exit", (code) => {
    if (!stopping) {
      process.exitCode = code ?? 1;
      stopChildren();
    }
  });
};

process.once("SIGINT", stopChildren);
process.once("SIGTERM", stopChildren);

start(["--watch", "backend/index.js"], { PORT: String(apiPort) });
start(
  [
    "node_modules/vite/bin/vite.js",
    "--config",
    "frontend/vite.config.js",
    "--host",
    "0.0.0.0",
  ],
  {
    API_PORT: String(apiPort),
    ADMIN_PORT: String(adminPort),
    FRONTEND_PORT: String(frontendPort),
  },
);
start(
  [
    "node_modules/vite/bin/vite.js",
    "--config",
    "admin/vite.config.js",
    "--host",
    "0.0.0.0",
  ],
  {
    API_PORT: String(apiPort),
    ADMIN_PORT: String(adminPort),
  },
);
