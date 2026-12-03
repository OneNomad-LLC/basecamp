import { createServer } from "node:http";
import process from "node:process";

createServer((req, res) => res.end("never built")).listen(Number(process.env.PORT ?? 3000));
