import type { MigrationInterface } from "typeorm";

export type MigrationConstructor = new () => MigrationInterface;
