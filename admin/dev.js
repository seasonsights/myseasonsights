import { spawn } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const adminDirectory = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(adminDirectory, "..");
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

const [adminPort, apiPort] = await Promise.all([
  findAvailablePort(),
  findAvailablePort(),
]);

console.log(`Admin: http://localhost:${adminPort}/admin/`);
console.log(`API:   http://localhost:${apiPort}`);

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
    console.error("Could not start admin development process:", error.message);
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

start(["--watch", "backend/index.js"], {
  PORT: String(apiPort),
  API_PORT: String(apiPort),
});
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
