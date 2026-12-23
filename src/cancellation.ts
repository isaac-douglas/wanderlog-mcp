// The cancellation signal of the MCP request being handled. It travels with the async work, so
// the tools need not pass it on to the requests they make.
import { AsyncLocalStorage } from "node:async_hooks";

export const requestSignal = new AsyncLocalStorage<AbortSignal>();
