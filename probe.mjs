import WebSocket from "ws";

/**
 * The parts of a frame this reads. Everything is optional: it is unchecked input.
 * @typedef {{ type?: string, mode?: string, heading?: string, date?: string | null, blocks?: unknown[] }} Section
 * @typedef {{
 *   title?: string, key?: string, userId?: number, startDate?: string, endDate?: string,
 *   days?: number, privacy?: string, placeCount?: number,
 *   itinerary?: { sections?: Section[] }, contributors?: { username?: string }[],
 * }} Trip
 * @typedef {{ a?: string, id?: string, type?: string, data?: { v?: number, data: Trip } }} Frame
 */

const cookie = process.env["WANDERLOG_COOKIE"];
// Read-only: npm run probe -- TRIP_KEY
const tripKey = process.argv[2];

if (!cookie || !tripKey) {
  console.error("usage: WANDERLOG_COOKIE in .env, then npm run probe -- TRIP_KEY");
  process.exit(1);
}

// ws and node can quote a header they reject, so this one must not get that far
if (/[^ -~]/.test(cookie)) {
  console.error("[probe] WANDERLOG_COOKIE contains a line break or other unprintable character");
  process.exit(1);
}

const base = process.env["WANDERLOG_WS_BASE_URL"] ?? "wss://wanderlog.com";
const url = `${base}/api/tripPlans/wsOverall/${tripKey}?clientSchemaVersion=2`;

console.log(`[probe] connecting to ${url}`);

const ws = new WebSocket(url, {
  headers: {
    Cookie: cookie,
    Origin: "https://wanderlog.com",
    "User-Agent":
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36",
  },
});

const send = (/** @type {object} */ obj) => {
  const s = JSON.stringify(obj);
  console.log(`[send] ${s}`);
  ws.send(s);
};

/** @returns {unknown} */
const parseJson = (/** @type {string} */ text) => JSON.parse(text);

ws.on("open", () => {
  console.log("[probe] open");
});

let gotHandshake = false;

// A Buffer: binaryType is left at its default
ws.on("message", (/** @type {Buffer} */ raw) => {
  const text = raw.toString();
  /** @type {Frame} */
  let msg;
  try {
    msg = /** @type {Frame} */ (parseJson(text));
  } catch {
    console.log(`[recv raw] ${text}`);
    return;
  }

  if (msg.a === "init") {
    console.log(`[recv init] session=${String(msg.id)} type=${String(msg.type)}`);
    // The server drops an `hs` sent before its `init`.
    send({ a: "hs", id: null, protocol: 1, protocolMinor: 2 });
  } else if (msg.a === "hs" && !gotHandshake) {
    gotHandshake = true;
    console.log(`[recv hs]  session=${String(msg.id)}`);
    send({ a: "s", c: "TripPlans", d: tripKey });
  } else if (msg.a === "s" && msg.data) {
    const doc = msg.data.data;
    console.log(`[recv snapshot] v=${String(msg.data.v)}`);
    console.log(`  title:      ${String(doc.title)}`);
    console.log(`  key:        ${String(doc.key)}`);
    console.log(`  userId:     ${String(doc.userId)}`);
    console.log(
      `  dates:      ${String(doc.startDate)} → ${String(doc.endDate)} (${String(doc.days)} days)`,
    );
    console.log(`  privacy:    ${String(doc.privacy)}`);
    console.log(`  placeCount: ${String(doc.placeCount)}`);
    console.log(`  sections:   ${String(doc.itinerary?.sections?.length ?? "?")}`);
    doc.itinerary?.sections?.forEach((s, i) => {
      console.log(
        `    [${String(i)}] type=${String(s.type)} mode=${String(s.mode)} heading="${String(s.heading)}" date=${s.date ?? "-"} blocks=${String(s.blocks?.length ?? 0)}`,
      );
    });
    console.log(`  contributors: ${String(doc.contributors?.map((c) => c.username).join(", "))}`);
    console.log("[probe] snapshot complete — closing");
    ws.close();
  } else {
    console.log(`[recv ${msg.a ?? "?"}] ${text.slice(0, 200)}`);
  }
});

ws.on("close", (code) => {
  console.log(`[probe] closed code=${String(code)}`);
  process.exit(0);
});

ws.on("unexpected-response", (_request, response) => {
  console.error(`[probe] upgrade refused: HTTP ${String(response.statusCode)}`);
  process.exit(1);
});

ws.on("error", (err) => {
  // Only the code: the message can quote a request header
  const { code } = /** @type {{ code?: unknown }} */ (err);
  console.error(`[probe] connection failed${typeof code === "string" ? ` (${code})` : ""}`);
  process.exit(1);
});

setTimeout(() => {
  console.error("[probe] timeout after 15s");
  process.exit(2);
}, 15000);
