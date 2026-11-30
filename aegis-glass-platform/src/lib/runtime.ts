import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { loadConfig, type AegisConfig } from "./config";
import { openPglite, openPostgres, type Database } from "./db";
import { AegisStore } from "./store";
import { FsBlobStore, type BlobStore } from "./blobstore";
import { LocalKeyWrapper } from "./envelope";
import { AegisService } from "./service";
import { seedDemo } from "./demo";
import { OidcClient } from "./oidc";

// Process-wide composition root. Route handlers call getRuntime(); tests build
// their own runtime with createRuntime() and install it with setRuntime().

export interface Runtime {
  config: AegisConfig;
  db: Database;
  store: AegisStore;
  blobs: BlobStore;
  service: AegisService;
}

export async function createRuntime(config: AegisConfig, opts: { blobRoot?: string; seed?: boolean; oidc?: OidcClient | null } = {}): Promise<Runtime> {
  let db: Database;
  if (config.databaseUrl) {
    db = openPostgres(config.databaseUrl);
  } else {
    if (config.dataDir) await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
    db = await openPglite(config.dataDir ? join(config.dataDir, "pg") : undefined);
  }
  const store = new AegisStore(db);
  await store.migrate(config.migrationsDir);
  // Production names its blob directory explicitly (config refuses to start otherwise).
  const blobRoot = opts.blobRoot ?? config.blobDir ?? join(config.dataDir ?? "/tmp/aegis-glass", "blobs");
  const blobs = new FsBlobStore(blobRoot);
  const wrapper = new LocalKeyWrapper(config.keys.keks, config.keys.activeKekId);
  const oidc = opts.oidc !== undefined ? opts.oidc : config.oidc ? new OidcClient(config.oidc) : null;
  const service = new AegisService({ config, store, blobs, wrapper, oidc });
  await service.ensureOidcTenant();
  if (opts.seed ?? (config.env !== "production" && config.devLogin)) await seedDemo(service, config);
  if (config.maintenanceIntervalSeconds) scheduleMaintenance(service, config.maintenanceIntervalSeconds);
  return { config, db, store, blobs, service };
}

/**
 * Runs retention once a minute after start, then on the configured interval.
 * Every instance runs it; the deletes are idempotent. Errors are logged
 * without detail that could carry personal data, and never stop the server.
 */
function scheduleMaintenance(service: AegisService, intervalSeconds: number) {
  const run = () =>
    void service.runMaintenance().catch((err: unknown) => {
      console.error("aegis: maintenance run failed:", err instanceof Error ? err.name : "unknown error");
    });
  setTimeout(run, 60_000).unref();
  setInterval(run, intervalSeconds * 1000).unref();
}

const GLOBAL_KEY = Symbol.for("aegis-glass.runtime");
type Holder = { [GLOBAL_KEY]?: Promise<Runtime> };

export function getRuntime(): Promise<Runtime> {
  const holder = globalThis as Holder;
  if (!holder[GLOBAL_KEY]) {
    const config = loadConfig();
    if (config.ephemeralKeys && config.env === "development" && config.dataDir) {
      // Ephemeral keys cannot decrypt blobs from an earlier process, so a
      // development data directory is per process.
      config.dataDir = join(config.dataDir, `run-${process.pid}`);
    }
    holder[GLOBAL_KEY] = createRuntime(config);
  }
  return holder[GLOBAL_KEY] as Promise<Runtime>;
}

export function setRuntime(runtime: Runtime | null) {
  const holder = globalThis as Holder;
  if (runtime) holder[GLOBAL_KEY] = Promise.resolve(runtime);
  else delete holder[GLOBAL_KEY];
}
