export function createGracefulShutdown(server, closeDatabase, logger = console, timeoutMs = 10000) {
  let shutdownPromise;

  return function shutdown(signal) {
    if (shutdownPromise) return shutdownPromise;

    logger.log(`Received ${signal}; shutting down SeasonSights API.`);
    const forceCloseTimer = setTimeout(() => {
      logger.error("Graceful shutdown timed out; closing remaining HTTP connections.");
      if (typeof server.closeAllConnections === "function") server.closeAllConnections();
    }, timeoutMs);
    forceCloseTimer.unref();

    shutdownPromise = (async () => {
      try {
        await new Promise((resolve, reject) => {
          server.close((error) => error ? reject(error) : resolve());
        });
      } catch (error) {
        process.exitCode = 1;
        logger.error("HTTP server shutdown failed:", error.stack || error.message);
      }

      try {
        await closeDatabase();
        logger.log("SeasonSights API shutdown complete.");
      } catch (error) {
        process.exitCode = 1;
        logger.error("Database connection pool shutdown failed:", error.stack || error.message);
      } finally {
        clearTimeout(forceCloseTimer);
      }
    })();
    return shutdownPromise;
  };
}
