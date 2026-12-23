import { describe, expect, it } from "vitest";
import { startWorld } from "../support/harness.ts";
import { must } from "../support/must.ts";

// What an agent reads before it can call these tools
describe("place, note, checklist and trip tool metadata", () => {
  it.each<[string, string[]]>([
    ["add_place", ["trip_key"]],
    ["annotate_place", ["trip_key", "place"]],
    ["remove_place", ["trip_key", "place_ref"]],
    ["add_note", ["trip_key", "text"]],
    ["edit_note", ["trip_key", "old_text", "new_text"]],
    ["remove_note", ["trip_key", "text"]],
    ["add_checklist", ["trip_key", "items"]],
    ["set_checklist_item", ["trip_key", "item"]],
    ["delete_trip", ["trip_key", "confirm_title"]],
    ["get_trip", ["trip_key"]],
    ["list_trips", []],
    ["get_trip_url", ["trip_key"]],
    ["get_trip_forwarding_email", ["trip_key"]],
  ])("documents %s and every parameter, requiring %j", async (name, required) => {
    const w = await startWorld();
    const { tools } = await w.client.listTools();
    const tool = must(tools.find((t) => t.name === `wanderlog_${name}`));

    expect(tool.description).toMatch(/\S/);
    expect(tool.description).toBe(tool.description?.trim());
    expect(tool.inputSchema.required ?? []).toEqual(required);
    const undocumented = Object.entries(tool.inputSchema.properties ?? {})
      .filter(([, schema]) => !/\S/.test((schema as { description?: string }).description ?? ""))
      .map(([param]) => param);
    expect(undocumented).toEqual([]);
  });

  it.each<[string, string, unknown]>([
    ["get_trip", "response_format", "concise"],
    ["list_trips", "response_format", "concise"],
    ["get_trip_url", "mode", "edit"],
    ["set_checklist_item", "checked", true],
  ])("tells the agent what %s assumes for %s", async (name, param, value) => {
    const w = await startWorld();
    const { tools } = await w.client.listTools();
    const tool = must(tools.find((t) => t.name === `wanderlog_${name}`));
    expect(tool.inputSchema.properties?.[param]).toMatchObject({ default: value });
  });
});
