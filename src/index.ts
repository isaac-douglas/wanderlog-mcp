#!/usr/bin/env node
import type { AppContext } from "./context.ts";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createContext, createUnconfiguredContext } from "./context.js";
import { WanderlogError, WanderlogValidationError } from "./errors.js";
import { readsSettled, writesSettled } from "./lifecycle.js";
import { buildServer } from "./server.js";

async function probeLogin(ctx: AppContext) {
  try {
    const user = await ctx.rest.getUser();
    ctx.userId = user.id;
    ctx.authenticated = true;
    process.stderr.write(`[wanderdog] authenticated as ${user.username} (${String(user.id)})\n`);
  } catch (err) {
    const msg = err instanceof WanderlogError ? err.toUserMessage() : (err as Error).message;
    process.stderr.write(
      `[wanderdog] auth probe failed: ${msg}\n` +
        `[wanderdog] server will start but all tools will require valid credentials\n`,
    );
  }
}

async function main() {
  let ctx: AppContext;
  try {
    ctx = createContext();
  } catch (err) {
    // Exiting would show a desktop user only "server disconnected"
    if (err instanceof WanderlogValidationError) {
      process.stderr.write(`[wanderdog] not set up: ${err.toUserMessage()}\n`);
      ctx = createUnconfiguredContext(err.toUserMessage());
    } else {
      process.stderr.write(`[wanderdog] startup failed: ${(err as Error).message}\n`);
      process.exit(1);
    }
  }

  const server = buildServer(ctx);
  const transport = new StdioServerTransport();

  // A client that goes away is seen more than one way, often several at once
  let closing = false;
  const shutdown = async (reason: string) => {
    if (closing) return;
    closing = true;
    process.stderr.write(`[wanderdog] ${reason}, shutting down\n`);
    // Closing first would cut off a change that is still being saved. A client that has only
    // closed stdin still reads, so the reads it asked for get a moment too
    const [saved] = await Promise.all([
      writesSettled(),
      reason === "stdin closed" && readsSettled(),
    ]);
    if (!saved) {
      process.stderr.write("[wanderdog] gave up waiting for a change still being saved\n");
    }
    // Lets the reply to a call that has just finished go out
    await new Promise((resolve) => setImmediate(resolve));
    ctx.pool.closeAll();
    await server.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT received"));
  process.on("SIGTERM", () => void shutdown("SIGTERM received"));
  process.stdin.on("end", () => void shutdown("stdin closed"));
  // A broken pipe ends stdin with an error and `close`, and no `end`
  process.stdin.on("close", () => void shutdown("stdin closed"));
  process.stdout.on("error", () => void shutdown("stdout closed"));
  // Nobody left to tell; unhandled, this would end the process with a write in flight
  process.stderr.on("error", () => undefined);

  // Connected first: stdin is only seen to end once it is being read
  await server.connect(transport);
  if (ctx.setupProblem === undefined) await probeLogin(ctx);
  process.stderr.write("[wanderdog] ready (stdio)\n");
}

main().catch((err: unknown) => {
  process.stderr.write(`[wanderdog] fatal: ${String((err as Error).stack ?? err)}\n`);
  process.exit(1);
});
