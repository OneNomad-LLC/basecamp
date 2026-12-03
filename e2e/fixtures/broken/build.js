import process from "node:process";

process.stderr.write("fixture-broken: build failed on purpose\n");
process.exit(1);
