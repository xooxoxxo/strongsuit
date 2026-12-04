#!/usr/bin/env node
import { main } from "./cli.js";

// exitCode rather than process.exit: a piped stdout (`suit review --json | jq`) is flushed first.
process.exitCode = await main(process.argv.slice(2));
