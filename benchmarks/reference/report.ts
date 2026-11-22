import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

import {
  recomputeBenchmarkSummary,
  validateBenchmarkResult,
  type BenchmarkInput,
  type BenchmarkResult,
} from "./validate-result.ts";

export function createBenchmarkResult(input: BenchmarkInput): BenchmarkResult {
  return { ...input, summary: recomputeBenchmarkSummary(input) };
}

export function validateBenchmarkComparison(postgres: BenchmarkResult, mysql: BenchmarkResult) {
  assert(postgres.engine === "postgres" && mysql.engine === "mysql", "Comparison requires PostgreSQL followed by MySQL");
  const primary = validateBenchmarkResult(postgres);
  const comparison = validateBenchmarkResult(mysql);
  const a = postgres.environment;
  const b = mysql.environment;
  assert(isDeepStrictEqual(a.source, b.source) && isDeepStrictEqual(a.dataset, b.dataset)
    && isDeepStrictEqual(a.host, b.host) && a.app.image === b.app.image && a.app.entrypoint === b.app.entrypoint
    && a.app.node === b.app.node && a.app.next === b.app.next && a.app.abi === b.app.abi && a.pool.size === b.pool.size,
  "Comparison requires the same source, dataset, host, production image and configured pool");
  return { postgres: primary, mysql: comparison };
}

async function main() {
  const [command, source, destination, ...extra] = process.argv.slice(2);
  assert(extra.length === 0 && source && (command === "validate" || (["record", "compare"].includes(command ?? "") && destination)),
    "Use record <raw-input> <result-output>, validate <result>, or compare <postgres> <mysql>");
  const input = JSON.parse(await readFile(source, "utf8"));
  if (command === "record") {
    const result = createBenchmarkResult(input);
    await writeFile(destination!, JSON.stringify(result) + "\n", { flag: "wx" });
    process.stdout.write(JSON.stringify(result.summary, null, 2) + "\n");
  } else if (command === "validate") {
    assert(destination === undefined, "Only one input is required to validate a result");
    process.stdout.write(JSON.stringify(validateBenchmarkResult(input), null, 2) + "\n");
  } else {
    const mysql = JSON.parse(await readFile(destination!, "utf8"));
    process.stdout.write(JSON.stringify(validateBenchmarkComparison(input, mysql), null, 2) + "\n");
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : "Benchmark validation failed"}\n`);
    process.exitCode = 1;
  });
}
