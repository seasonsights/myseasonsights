import { cp, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const publicDist = path.join(repositoryRoot, "frontend", "dist");
const adminDist = path.join(repositoryRoot, "admin", "dist");
const deploymentDist = path.join(repositoryRoot, "dist");

await rm(deploymentDist, { recursive: true, force: true });
await mkdir(deploymentDist, { recursive: true });
await cp(publicDist, deploymentDist, { recursive: true, force: true });
await cp(adminDist, path.join(deploymentDist, "admin"), { recursive: true, force: true });

console.log("Prepared Vercel deployment output.");
