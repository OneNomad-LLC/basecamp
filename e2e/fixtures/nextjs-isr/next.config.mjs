// Spike 5.1 knob: STANDALONE=1 builds output "standalone". NEXT_DEPLOYMENT_ID is read by Next.js itself.
import process from "node:process";

export default { output: process.env.STANDALONE ? "standalone" : undefined };
