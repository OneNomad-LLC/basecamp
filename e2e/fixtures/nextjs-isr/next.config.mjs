// Spike 5.1 knob: STANDALONE=1 builds output "standalone". NEXT_DEPLOYMENT_ID is read by Next.js itself.
export default { output: process.env.STANDALONE ? "standalone" : undefined };
