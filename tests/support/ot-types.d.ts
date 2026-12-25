// The reference OT packages ship no types.
declare module "ot-json0" {
  const json0: {
    type: {
      registerSubtype(subtype: unknown): void;
      apply(doc: unknown, op: unknown[]): unknown;
      transform(op: unknown[], other: unknown[], side: "left" | "right"): unknown;
    };
  };
  export default json0;
}

declare module "rich-text" {
  const richText: { type: unknown };
  export default richText;
}

// Only what tests/support/real-sharedb.ts uses
declare module "sharedb" {
  import type { Duplex } from "node:stream";
  type Callback = (error: unknown, result?: unknown) => void;
  export class MemoryDB {
    commit(c: string, id: string, op: { src: string }, s: unknown, o: unknown, cb: Callback): void;
    getSnapshot(c: string, id: string, fields: unknown, o: unknown, cb: Callback): void;
  }
  interface Doc {
    data: unknown;
    create(data: unknown, cb: (error?: unknown) => void): void;
    subscribe(cb: (error?: unknown) => void): void;
    submitOp(op: unknown[], cb: (error?: unknown) => void): void;
  }
  export class Backend {
    constructor(options: { db: MemoryDB });
    connect(): { id: string; get(collection: string, id: string): Doc };
    listen(stream: Duplex): void;
  }
  export const logger: { setMethods(methods: Record<string, () => void>): void };
  const sharedb: { Backend: typeof Backend; MemoryDB: typeof MemoryDB; logger: typeof logger };
  export default sharedb;
}
