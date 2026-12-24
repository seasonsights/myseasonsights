import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import path from "node:path";
import { fileURLToPath } from "node:url";

const adminDirectory = path.dirname(fileURLToPath(import.meta.url));
const workspaceRoot = path.resolve(adminDirectory, "..");

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, workspaceRoot, "");
  const apiServer = env.API_PROXY_TARGET ||
    `http://127.0.0.1:${Number(env.API_PORT) || 4000}`;

  return {
    root: adminDirectory,
    envDir: workspaceRoot,
    base: "/admin/",
    plugins: [react()],
    server: {
      port: Number(env.ADMIN_PORT) || 5174,
      strictPort: Boolean(env.ADMIN_PORT),
      proxy: {
        "/api": apiServer,
        "/uploads": apiServer,
        "/images": apiServer,
      },
    },
    build: {
      outDir: "dist",
      emptyOutDir: true,
    },
  };
});
