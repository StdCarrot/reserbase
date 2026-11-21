import type { InventoryGuardKey } from "@reserbase/core";
import type { EntityManager } from "typeorm";

import { inventoryGuardEntityName } from "../entities/inventory-guard.js";

export async function lockMysqlInventoryGuards(
  manager: EntityManager,
  orderedGuards: readonly InventoryGuardKey[],
): Promise<void> {
  if (orderedGuards.length === 0) return;
  const repository = manager.getRepository(inventoryGuardEntityName);
  const dateColumn = repository.metadata.findColumnWithPropertyName("localDate");
  if (dateColumn === undefined) {
    throw new TypeError("The inventory guard must define its local date column.");
  }
  const date = manager.connection.driver.escape(dateColumn.databaseName);
  for (const guard of orderedGuards) {
    const [insert, parameters] = repository.createQueryBuilder()
      .insert().values(guard).getQueryAndParameters();
    // InnoDB acquires an exclusive record lock immediately on a duplicate.
    // INSERT IGNORE can hold a shared lock that deadlocks on upgrade.
    await manager.query(`${insert} ON DUPLICATE KEY UPDATE ${date} = ${date}`, parameters);
  }
}
