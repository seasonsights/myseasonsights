import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import path from "node:path";
import { fileURLToPath } from "node:url";

const workspaceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, workspaceRoot, "");
  const apiServer = env.API_PROXY_TARGET ||
    `http://127.0.0.1:${Number(env.API_PORT) || 4000}`;
  const adminServer = env.ADMIN_PROXY_TARGET ||
    `http://127.0.0.1:${Number(env.ADMIN_PORT) || 5174}`;

  return {
    root: "frontend",
    envDir: workspaceRoot,
    plugins: [react()],
    server: {
      port: Number(env.FRONTEND_PORT) || 5173,
      strictPort: Boolean(env.FRONTEND_PORT),
      fs: { allow: [workspaceRoot] },
      proxy: {
        "/api": apiServer,
        "/uploads": apiServer,
        "/images": apiServer,
        "/admin": {
          target: adminServer,
          changeOrigin: true,
          ws: true,
        },
      },
    },
    build: {
      outDir: "dist",
      emptyOutDir: true,
    },
  };
});
