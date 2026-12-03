/** Says once, at the top of every run, whether the slow tests are in it, so a green default run is not read as full coverage. */
export default function setup(): void {
  const full = ["1", "true"].includes(process.env.ND_SLOW_TESTS ?? "");
  console.log(
    full
      ? "\n[nomad-deploy] FULL run: slow tests included (ND_SLOW_TESTS is set).\n"
      : "\n[nomad-deploy] DEFAULT run: tests named [slow: set ND_SLOW_TESTS=1] are skipped (automatic-builder builds, the real install). Run them with ND_SLOW_TESTS=1.\n",
  );
}
