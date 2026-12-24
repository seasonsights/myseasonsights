import path from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadEnv } from "dotenv";
import {
  closeTiDB,
  initializeTiDB,
  migrateTiDBContentToRelational,
  seedMissingTiDBContent,
} from "./tidbStore.js";
import { indianStates, packages, siteContent, stateAttractions } from "./data.js";

const backendDirectory = path.dirname(fileURLToPath(import.meta.url));
loadEnv({ path: path.resolve(backendDirectory, "../.env") });

let connected = false;
try {
  connected = await initializeTiDB();
  if (!connected) {
    throw new Error("TiDB is not configured. Set the required TIDB_* values in .env.");
  }
  const result = await migrateTiDBContentToRelational({
    states: indianStates,
    attractions: stateAttractions,
  });
  const cmsDefaults = await seedMissingTiDBContent(siteContent, packages);
  console.log("Relational TiDB migration completed and verified:");
  console.log(JSON.stringify({ ...result, cmsDefaults }, null, 2));
} catch (error) {
  console.error("Relational TiDB migration failed:", error.message);
  process.exitCode = 1;
} finally {
  if (connected) await closeTiDB();
}
