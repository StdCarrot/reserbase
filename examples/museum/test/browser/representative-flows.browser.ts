const verifier = new URL("../../../../scripts/verify-representative-scenarios.mjs", import.meta.url);

process.argv.splice(2, 0, "--implementation", "museum", "--target", "postgres", "--surface", "browser");
await import(verifier.href);
