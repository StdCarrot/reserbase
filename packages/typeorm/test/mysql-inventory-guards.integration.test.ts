import { setTimeout as delay } from "node:timers/promises";

import type { InventoryGuardKey } from "@reserbase/core";
import { createDatabaseFixture } from "@reserbase/testing";
import { expect, test } from "vitest";

import { createDatabaseNamespace, createReserbaseDataSourceConfiguration } from "../src/index.js";
import { lockMysqlInventoryGuards } from "../src/repositories/mysql-inventory-guards.js";

function deferred() {
  let resolve!: () => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<void>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

test.runIf(process.env.RESERBASE_MYSQL_PORT !== undefined).each(["prefix", "database"] as const)(
  "acquires an exclusive canonical MySQL guard without duplicate-key upgrades in %s mode",
  async (mode) => {
    const fixture = await createDatabaseFixture("mysql");
    const namespace = createDatabaseNamespace(mode === "database" ? {
      dialect: "mysql",
      database: fixture.namespaceDatabaseName,
    } : {
      dialect: "mysql",
      tablePrefix: "guard_test_",
    });
    const configuration = createReserbaseDataSourceConfiguration(namespace);
    const source = fixture.createDataSource(configuration);
    const independentSource = fixture.createDataSource(configuration);
    try {
      await source.initialize();
      await independentSource.initialize();
      await source.runMigrations();
      await source.getRepository("ReserbaseOrganization").insert({
        organizationId: "guard-organization", displayName: "Guard organization", state: "ACTIVE",
      });
      const guard = (targetId: string, localDate = "2032-01-02"): InventoryGuardKey => ({
        organizationId: "guard-organization", targetKind: "RESOURCE", targetId, localDate,
      });
      const guards = source.getRepository("ReserbaseInventoryGuard");
      for (const existing of [false, true]) {
        const target = guard(existing ? "hot-existing" : "hot-new");
        const ordered = [target, guard(target.targetId, "2032-01-03")];
        if (existing) await guards.insert(ordered);
        const hotAcquired = deferred();
        const release = deferred();
        const peerConnections = new Set<number>();
        let entered = 0;
        const first = source.transaction("READ COMMITTED", async (manager) => {
          try {
            await lockMysqlInventoryGuards(manager, ordered);
            hotAcquired.resolve();
            await release.promise;
          } catch (error) {
            hotAcquired.reject(error);
            throw error;
          }
        });
        const peers: Promise<void>[] = [];
        let independentWrite: Promise<boolean> | undefined;
        try {
          await Promise.race([hotAcquired.promise, first]);
          const peersStarted = deferred();
          for (let index = 0; index < 9; index += 1) {
            peers.push(source.transaction("READ COMMITTED", async (manager) => {
              const [{ id }] = await manager.query("SELECT CONNECTION_ID() AS id") as { id: number }[];
              peerConnections.add(id);
              if (peerConnections.size === 9) peersStarted.resolve();
              await lockMysqlInventoryGuards(manager, ordered);
              entered += 1;
            }));
          }
          await Promise.race([
            peersStarted.promise,
            Promise.all(peers).then(() => { throw new Error("Timed peers did not reach their lock requests."); }),
          ]);
          const unrelated = guard(`independent-${existing}`);
          independentWrite = independentSource.transaction("READ COMMITTED", async (manager) => {
            await lockMysqlInventoryGuards(manager, [unrelated]);
            return true;
          });
          const independent = await Promise.race([
            independentWrite,
            delay(2_000, false, { ref: false }),
          ]);
          expect(independent).toBe(true);
          expect(entered).toBe(0);
        } finally {
          release.resolve();
          const outcomes = await Promise.allSettled([first, ...peers, independentWrite]);
          for (const outcome of outcomes) {
            if (outcome.status === "rejected") throw outcome.reason;
          }
        }
        expect(entered).toBe(9);
        expect(await guards.findBy({ targetId: target.targetId })).toHaveLength(2);
      }

      const rollback = guard("rolls-back");
      await expect(source.transaction("READ COMMITTED", async (manager) => {
        await lockMysqlInventoryGuards(manager, [rollback]);
        throw new Error("test rollback");
      })).rejects.toThrow("test rollback");
      expect(await guards.findOneBy(rollback)).toBeNull();
      await expect(source.transaction("READ COMMITTED", (manager) => (
        lockMysqlInventoryGuards(manager, [{ ...rollback, organizationId: "nonexistent" }])
      ))).rejects.toMatchObject({ code: "ER_NO_REFERENCED_ROW_2" });
    } finally {
      if (independentSource.isInitialized) await independentSource.destroy();
      if (source.isInitialized) await source.destroy();
      await fixture.dispose();
    }
  },
  30_000,
);
