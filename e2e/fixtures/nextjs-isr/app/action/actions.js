"use server";
export async function greet(name) { return `hello ${name} ${new Date().toISOString()}`; }
