import assert from "node:assert/strict";
import { test } from "node:test";

test("exports an Express app without starting an HTTP listener in Vercel mode", async () => {
  process.env.VERCEL = "1";
  const [{ app }, { default: handler }, tidbStore] = await Promise.all([
    import("./index.js"),
    import("../api/index.js"),
    import("./tidbStore.js"),
  ]);
  try {
    assert.equal(typeof app, "function");
    assert.equal(typeof handler, "function");
    assert.equal(app, handler);
  } finally {
    await tidbStore.closeTiDB();
  }
});
