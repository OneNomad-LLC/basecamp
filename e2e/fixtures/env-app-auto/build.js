import process from "node:process";

// Build time: the plain variable must be visible here, and the secret one too (Railpack gives the build every variable).
process.stdout.write(`build sees plain: ${process.env.PLAIN_VAR ?? "(unset)"}\n`);
process.stdout.write(`build sees secret: ${process.env.SECRET_VAR ?? "(unset)"}\n`);
