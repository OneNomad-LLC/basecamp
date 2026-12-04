"use client";
import { useState } from "react";
import { greet } from "./actions";
export function ActionForm() {
  const [out, setOut] = useState("");
  return <div><button id="go" onClick={async () => setOut(await greet("x"))}>go</button><p id="out">{out}</p></div>;
}
