import { McpServer, type ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import type { z } from "zod";
import { requestSignal } from "./cancellation.js";
import type { AppContext } from "./context.js";
import { COOKIE_STEPS, loginFailureStatus, WanderlogAuthError, WanderlogError } from "./errors.js";
import { trackCall, trackRead, trackWrite } from "./lifecycle.js";
import { errorResult, type ToolResult } from "./tools/tool-result.js";
import { VERSION } from "./version.js";
import {
  addChecklist,
  addChecklistDescription,
  addChecklistInputSchema,
} from "./tools/add-checklist.js";
import { addExpense, addExpenseDescription, addExpenseInputSchema } from "./tools/add-expense.js";
import {
  annotatePlace,
  annotatePlaceDescription,
  annotatePlaceInputSchema,
} from "./tools/annotate-place.js";
import { addHotel, addHotelDescription, addHotelInputSchema } from "./tools/add-hotel.js";
import { addNote, addNoteDescription, addNoteInputSchema } from "./tools/add-note.js";
import { addPlace, addPlaceDescription, addPlaceInputSchema } from "./tools/add-place.js";
import { createTrip, createTripDescription, createTripInputSchema } from "./tools/create-trip.js";
import { getTrip, getTripDescription, getTripInputSchema } from "./tools/get-trip.js";
import { getTripUrl, getTripUrlDescription, getTripUrlInputSchema } from "./tools/get-trip-url.js";
import {
  getTripForwardingEmail,
  getTripForwardingEmailDescription,
  getTripForwardingEmailInputSchema,
} from "./tools/get-trip-forwarding-email.js";
import { listTrips, listTripsDescription, listTripsInputSchema } from "./tools/list-trips.js";
import {
  removePlace,
  removePlaceDescription,
  removePlaceInputSchema,
} from "./tools/remove-place.js";
import { moveBlock, moveBlockDescription, moveBlockInputSchema } from "./tools/move-block.js";
import {
  searchPlaces,
  searchPlacesDescription,
  searchPlacesInputSchema,
} from "./tools/search-places.js";
import {
  searchHotels,
  searchHotelsDescription,
  searchHotelsInputSchema,
} from "./tools/search-hotels.js";
import {
  updateTripDates,
  updateTripDatesDescription,
  updateTripDatesInputSchema,
} from "./tools/update-trip-dates.js";
import { renameDay, renameDayDescription, renameDayInputSchema } from "./tools/rename-day.js";
import { editNote, editNoteDescription, editNoteInputSchema } from "./tools/edit-note.js";
import {
  setChecklistItem,
  setChecklistItemDescription,
  setChecklistItemInputSchema,
} from "./tools/set-checklist-item.js";
import { removeNote, removeNoteDescription, removeNoteInputSchema } from "./tools/remove-note.js";
import {
  listExpenses,
  listExpensesDescription,
  listExpensesInputSchema,
} from "./tools/list-expenses.js";
import {
  removeExpense,
  removeExpenseDescription,
  removeExpenseInputSchema,
} from "./tools/remove-expense.js";
import {
  editExpense,
  editExpenseDescription,
  editExpenseInputSchema,
} from "./tools/edit-expense.js";
import {
  searchGuides,
  searchGuidesDescription,
  searchGuidesInputSchema,
} from "./tools/search-guides.js";
import { getGuide, getGuideDescription, getGuideInputSchema } from "./tools/get-guide.js";
import {
  listJournal,
  listJournalDescription,
  listJournalInputSchema,
} from "./tools/list-journal.js";
import { addJournal, addJournalDescription, addJournalInputSchema } from "./tools/add-journal.js";
import {
  editJournal,
  editJournalDescription,
  editJournalInputSchema,
} from "./tools/edit-journal.js";
import {
  removeJournal,
  removeJournalDescription,
  removeJournalInputSchema,
} from "./tools/remove-journal.js";
import { addSection, addSectionDescription, addSectionInputSchema } from "./tools/add-section.js";
import {
  updateSection,
  updateSectionDescription,
  updateSectionInputSchema,
} from "./tools/update-section.js";
import {
  deleteSection,
  deleteSectionDescription,
  deleteSectionInputSchema,
} from "./tools/delete-section.js";
import { movePlace, movePlaceDescription, movePlaceInputSchema } from "./tools/move-place.js";
import {
  reorderPlaces,
  reorderPlacesDescription,
  reorderPlacesInputSchema,
} from "./tools/reorder-places.js";
import {
  reorderSections,
  reorderSectionsDescription,
  reorderSectionsInputSchema,
} from "./tools/reorder-sections.js";
import { sortDay, sortDayDescription, sortDayInputSchema } from "./tools/sort-day.js";
import { deleteTrip, deleteTripDescription, deleteTripInputSchema } from "./tools/delete-trip.js";
import { addTransit, addTransitDescription, addTransitInputSchema } from "./tools/add-transit.js";
import { addFlight, addFlightDescription, addFlightInputSchema } from "./tools/add-flight.js";
import { editFlight, editFlightDescription, editFlightInputSchema } from "./tools/edit-flight.js";
import {
  addCarRental,
  addCarRentalDescription,
  addCarRentalInputSchema,
} from "./tools/add-car-rental.js";

const RESTART_STEP = "Then restart Claude (or your MCP app).";

const AUTH_ERROR_RESPONSE = errorResult(
  `Wanderlog did not accept the sign-in cookie, so nothing was done. ${COOKIE_STEPS} ${RESTART_STEP}`,
);

const authProbes = new WeakMap<AppContext, Promise<ToolResult | undefined>>();

function authFailure(err: unknown): ToolResult {
  if (err instanceof WanderlogAuthError) return AUTH_ERROR_RESPONSE;
  const problem =
    loginFailureStatus(err) === 502
      ? "Could not reach Wanderlog"
      : "Could not check the sign-in with Wanderlog";
  const reason = err instanceof WanderlogError ? ` ${err.message}.` : "";
  return errorResult(
    `${problem}, so nothing was done.${reason} Retry the same tool call in a moment.`,
  );
}

/** Undefined when signed in; else the reply to give instead of running the tool. */
function checkAuth(ctx: AppContext): Promise<ToolResult | undefined> {
  if (ctx.setupProblem !== undefined) {
    return Promise.resolve(
      errorResult(
        `Wanderlog is not set up, so nothing was done. ${ctx.setupProblem}\n\n${RESTART_STEP}`,
      ),
    );
  }
  // Only success is remembered: a failure may be a passing network fault
  if (ctx.authenticated && !ctx.rest.sessionExpired) return Promise.resolve(undefined);

  let probe = authProbes.get(ctx);
  if (!probe) {
    probe = ctx.rest
      .getUser()
      .then((user) => {
        ctx.userId = user.id;
        ctx.authenticated = true;
        return undefined;
      }, authFailure)
      .finally(() => authProbes.delete(ctx));
    authProbes.set(ctx, probe);
  }
  return probe;
}

export function requireAuth<Args>(ctx: AppContext, handler: (args: Args) => Promise<ToolResult>) {
  return async (args: Args) => (await checkAuth(ctx)) ?? (await handler(args));
}

type InputSchema = z.ZodRawShape | z.ZodType;

type ToolArgs<Schema extends InputSchema> = Schema extends z.ZodType
  ? z.output<Schema>
  : Schema extends z.ZodRawShape
    ? z.output<z.ZodObject<Schema>>
    : never;

type ToolHandler<Schema extends InputSchema> = (
  ctx: AppContext,
  args: ToolArgs<Schema>,
) => Promise<ToolResult>;

// An optional arg the schema lacks is still assignable, yet no client could ever send it.
type NoExtraArgs<Handler extends ToolHandler<never>, Schema extends InputSchema> = [
  Exclude<keyof Parameters<Handler>[1], keyof ToolArgs<Schema>>,
] extends [never]
  ? unknown
  : { argsMissingFromSchema: Exclude<keyof Parameters<Handler>[1], keyof ToolArgs<Schema>> };

/** Registers tools behind the auth check, checking each handler's args against its schema. */
export function toolRegistrar(server: McpServer, ctx: AppContext) {
  return <Schema extends InputSchema, Handler extends ToolHandler<NoInfer<Schema>>>(
    name: string,
    config: {
      title: string;
      description: string;
      inputSchema: Schema;
      annotations: ToolAnnotations;
    },
    handler: Handler & NoExtraArgs<Handler, NoInfer<Schema>>,
  ): void => {
    const guarded = requireAuth(ctx, (args: ToolArgs<Schema>) => handler(ctx, args));
    const track = config.annotations.readOnlyHint ? trackRead : trackWrite;
    const counted = (args: ToolArgs<Schema>) => trackCall(ctx, track(guarded(args)));
    const cancellable = (args: ToolArgs<Schema>, extra: { signal: AbortSignal }) =>
      requestSignal.run(extra.signal, () => counted(args));
    // The SDK's callback type is conditional on the schema, which TS cannot resolve while generic.
    server.registerTool(name, config, cancellable as ToolCallback<Schema>);
  };
}

// Hints a client uses to decide what to confirm and what to retry; all four on every tool.
// "Destructive" is anything but a pure addition. Not idempotent if a repeat could hit something else
const hints = (
  readOnlyHint: boolean,
  destructiveHint: boolean,
  idempotentHint: boolean,
  openWorldHint = false,
): ToolAnnotations => ({ readOnlyHint, destructiveHint, idempotentHint, openWorldHint });

const READ = hints(true, false, true);
const READ_OPEN = hints(true, false, true, true);
// Stores the asked-for currency on the Wanderlog session
const SETS_PREFERENCE = hints(false, true, true, true);
const ADDS = hints(false, false, false);
const ADDS_ONCE = hints(false, false, true);
const CHANGES = hints(false, true, true);
const CHANGES_AGAIN = hints(false, true, false);

const SERVER_INSTRUCTIONS = `
You are connected to Wanderdog, an MCP server for building Wanderlog trip itineraries.

When a user asks you to create an itinerary or plan a trip, build it in full — not just a list
of places. A complete itinerary uses these building blocks:

  1. wanderlog_add_place — 3-5 places per day (attractions, restaurants, activities).
     ALWAYS use the "note" parameter to attach practical context directly to the place: how to
     get there, what to order, booking tips, opening hours. ALWAYS use "start_time" and
     "end_time" to schedule each place (e.g. start_time: "09:00", end_time: "10:30").
     This is one tool call instead of two — faster and the note lives on the place itself.
  2. wanderlog_add_note — use ONLY for freestanding commentary between places: neighborhood
     context, multi-stop transit directions, or day-level tips not about a specific place.
     Do NOT use add_note for per-place context — use the "note" param on add_place instead.
  3. wanderlog_add_hotel — one hotel block covering the full stay. When the user wants to
     compare hotels by price or filter by amenities/rating, call wanderlog_search_hotels
     FIRST — it returns ranked offers across airbnb/expedia/google/kayak with per-vendor
     deal comparison and a faceted available_filters block — then pass the chosen hotel
     name to wanderlog_add_hotel.
  4. wanderlog_add_checklist — at least one pre-trip checklist (visa, currency, offline maps,
     return ticket, travel insurance) and per-day checklists for days that need advance prep
  5. wanderlog_add_expense — add estimated costs for meals, entrance fees, transport passes.
     Link each expense to its place for budget tracking.
  6. wanderlog_annotate_place — update an existing place with a note, start/end time, or both.
  7. wanderlog_search_guides + wanderlog_get_guide — when the user wants inspiration ("give
     me an itinerary I can copy", "what guides exist for Vietnam"), call search_guides FIRST
     to list curated user-written guides for the destination, then get_guide with the chosen
     guide_key to read the full content. Use this for OTHER people's published guides; for
     your own trips use wanderlog_get_trip.
  8. wanderlog_add_transit — ferry / bus / train legs between places (carrier, from/to, dates,
     times). wanderlog_add_car_rental — a rental car with pick-up and drop-off locations/times.
     wanderlog_add_flight — a flight (airline, number, IATA airports, local dates/times);
     wanderlog_edit_flight corrects an existing flight's times, airports, confirmation, or notes.
  9. wanderlog_move_place moves an existing place between a list and day without losing
     metadata; wanderlog_reorder_places changes its position within one container.
     wanderlog_reorder_sections changes the relative order of custom lists. Never guess when
     a place or section reference is ambiguous — refine the reference first.

Example add_place call with all features:
  wanderlog_add_place(trip_key, place: "Sensō-ji", day: "day 1",
    note: "Arrive before 9am to avoid crowds. Free entry. The Nakamise shopping street
    leading to the temple is great for souvenirs and snacks.",
    start_time: "08:30", end_time: "10:00")

Places without notes and times are just pins on a map. Rich places make an itinerary useful.

JOURNALING (a trip's travelogue of places the user actually visited):
  wanderlog_list_journal / add_journal / edit_journal / remove_journal manage the journal.
  A journal stop is a place + date/time + a text entry (the user's notes about visiting it).
  - wanderlog_add_journal first REUSES a place already in the trip (an itinerary place or an
    existing journal stop) and dates the new stop to the day that place is scheduled on.
  - If the place is NOT in the trip yet, add_journal does NOT add it silently — it returns a
    prompt. ASK the user whether to add it to their itinerary first (wanderlog_add_place, on the
    right day) or to journal it as a new place with allow_new_place: true. Don't pass
    allow_new_place on the user's behalf without asking.
  - Select a stop to edit/remove by a substring of its title (matching ignores case and accents).
    wanderlog_edit_journal can also set the trip-level journal summary via new_summary.
`.trim();

export function buildServer(ctx: AppContext): McpServer {
  const server = new McpServer(
    { name: "wanderlog-mcp", version: VERSION },
    { instructions: SERVER_INSTRUCTIONS },
  );

  const tool = toolRegistrar(server, ctx);

  tool(
    "wanderlog_list_trips",
    {
      title: "List Wanderlog trips",
      description: listTripsDescription,
      inputSchema: listTripsInputSchema,
      annotations: READ,
    },
    listTrips,
  );

  tool(
    "wanderlog_get_trip",
    {
      title: "Get a Wanderlog trip",
      description: getTripDescription,
      inputSchema: getTripInputSchema,
      annotations: READ,
    },
    getTrip,
  );

  tool(
    "wanderlog_get_trip_url",
    {
      title: "Get the wanderlog.com URL for a trip",
      description: getTripUrlDescription,
      inputSchema: getTripUrlInputSchema,
      annotations: READ,
    },
    getTripUrl,
  );

  tool(
    "wanderlog_get_trip_forwarding_email",
    {
      title: "Get a trip's email-import address",
      description: getTripForwardingEmailDescription,
      inputSchema: getTripForwardingEmailInputSchema,
      annotations: READ,
    },
    getTripForwardingEmail,
  );

  tool(
    "wanderlog_search_places",
    {
      title: "Search places near a Wanderlog trip",
      description: searchPlacesDescription,
      inputSchema: searchPlacesInputSchema,
      annotations: READ_OPEN,
    },
    searchPlaces,
  );

  tool(
    "wanderlog_search_guides",
    {
      title: "Search Wanderlog travel guides",
      description: searchGuidesDescription,
      inputSchema: searchGuidesInputSchema,
      annotations: READ_OPEN,
    },
    searchGuides,
  );

  tool(
    "wanderlog_get_guide",
    {
      title: "Read a Wanderlog travel guide",
      description: getGuideDescription,
      inputSchema: getGuideInputSchema,
      annotations: READ_OPEN,
    },
    getGuide,
  );

  tool(
    "wanderlog_search_hotels",
    {
      title: "Search hotels for a destination",
      description: searchHotelsDescription,
      inputSchema: searchHotelsInputSchema,
      annotations: SETS_PREFERENCE,
    },
    searchHotels,
  );

  tool(
    "wanderlog_create_trip",
    {
      title: "Create a Wanderlog trip",
      description: createTripDescription,
      inputSchema: createTripInputSchema,
      annotations: ADDS,
    },
    createTrip,
  );

  tool(
    "wanderlog_delete_trip",
    {
      title: "Delete a Wanderlog trip",
      description: deleteTripDescription,
      inputSchema: deleteTripInputSchema,
      annotations: CHANGES,
    },
    deleteTrip,
  );

  tool(
    "wanderlog_add_place",
    {
      title: "Add a place to a Wanderlog trip",
      description: addPlaceDescription,
      inputSchema: addPlaceInputSchema,
      annotations: ADDS,
    },
    addPlace,
  );

  tool(
    "wanderlog_add_hotel",
    {
      title: "Add a hotel booking to a Wanderlog trip",
      description: addHotelDescription,
      inputSchema: addHotelInputSchema,
      annotations: ADDS,
    },
    addHotel,
  );

  tool(
    "wanderlog_add_note",
    {
      title: "Add a note to a Wanderlog trip",
      description: addNoteDescription,
      inputSchema: addNoteInputSchema,
      annotations: ADDS,
    },
    addNote,
  );

  tool(
    "wanderlog_add_checklist",
    {
      title: "Add a checklist to a Wanderlog trip",
      description: addChecklistDescription,
      inputSchema: addChecklistInputSchema,
      annotations: ADDS,
    },
    addChecklist,
  );

  tool(
    "wanderlog_annotate_place",
    {
      title: "Update a place with notes, times, or both",
      description: annotatePlaceDescription,
      inputSchema: annotatePlaceInputSchema,
      annotations: CHANGES,
    },
    annotatePlace,
  );

  tool(
    "wanderlog_add_expense",
    {
      title: "Add a budget expense to a Wanderlog trip",
      description: addExpenseDescription,
      inputSchema: addExpenseInputSchema,
      annotations: ADDS,
    },
    addExpense,
  );

  tool(
    "wanderlog_list_expenses",
    {
      title: "List budget expenses on a Wanderlog trip",
      description: listExpensesDescription,
      inputSchema: listExpensesInputSchema,
      annotations: READ,
    },
    listExpenses,
  );

  tool(
    "wanderlog_remove_expense",
    {
      title: "Remove a budget expense from a Wanderlog trip",
      description: removeExpenseDescription,
      inputSchema: removeExpenseInputSchema,
      annotations: CHANGES,
    },
    removeExpense,
  );

  tool(
    "wanderlog_edit_expense",
    {
      title: "Edit a budget expense on a Wanderlog trip",
      description: editExpenseDescription,
      inputSchema: editExpenseInputSchema,
      annotations: CHANGES,
    },
    editExpense,
  );

  tool(
    "wanderlog_remove_place",
    {
      title: "Remove a place from a Wanderlog trip",
      description: removePlaceDescription,
      inputSchema: removePlaceInputSchema,
      annotations: CHANGES_AGAIN,
    },
    removePlace,
  );

  tool(
    "wanderlog_move_block",
    {
      title: "Move a block within its itinerary section",
      description: moveBlockDescription,
      inputSchema: moveBlockInputSchema,
      annotations: CHANGES_AGAIN,
    },
    moveBlock,
  );

  tool(
    "wanderlog_edit_note",
    {
      title: "Edit note content in a Wanderlog trip",
      description: editNoteDescription,
      inputSchema: editNoteInputSchema,
      annotations: CHANGES_AGAIN,
    },
    editNote,
  );

  tool(
    "wanderlog_set_checklist_item",
    {
      title: "Tick or untick a checklist item in a Wanderlog trip",
      description: setChecklistItemDescription,
      inputSchema: setChecklistItemInputSchema,
      annotations: CHANGES,
    },
    setChecklistItem,
  );

  tool(
    "wanderlog_remove_note",
    {
      title: "Remove a note from a Wanderlog trip",
      description: removeNoteDescription,
      inputSchema: removeNoteInputSchema,
      annotations: CHANGES,
    },
    removeNote,
  );

  tool(
    "wanderlog_update_trip_dates",
    {
      title: "Update a Wanderlog trip's date range",
      description: updateTripDatesDescription,
      inputSchema: updateTripDatesInputSchema,
      annotations: CHANGES,
    },
    updateTripDates,
  );

  tool(
    "wanderlog_rename_day",
    {
      title: "Rename a day heading in a Wanderlog trip",
      description: renameDayDescription,
      inputSchema: renameDayInputSchema,
      annotations: CHANGES,
    },
    renameDay,
  );

  tool(
    "wanderlog_list_journal",
    {
      title: "List journal stops in a Wanderlog trip",
      description: listJournalDescription,
      inputSchema: listJournalInputSchema,
      annotations: READ,
    },
    listJournal,
  );

  tool(
    "wanderlog_add_journal",
    {
      title: "Add a journal stop to a Wanderlog trip",
      description: addJournalDescription,
      inputSchema: addJournalInputSchema,
      annotations: ADDS,
    },
    addJournal,
  );

  tool(
    "wanderlog_edit_journal",
    {
      title: "Edit a journal stop or summary in a Wanderlog trip",
      description: editJournalDescription,
      inputSchema: editJournalInputSchema,
      annotations: CHANGES,
    },
    editJournal,
  );

  tool(
    "wanderlog_remove_journal",
    {
      title: "Remove a journal stop from a Wanderlog trip",
      description: removeJournalDescription,
      inputSchema: removeJournalInputSchema,
      annotations: CHANGES,
    },
    removeJournal,
  );

  tool(
    "wanderlog_add_section",
    {
      title: "Add a custom section to a Wanderlog trip",
      description: addSectionDescription,
      inputSchema: addSectionInputSchema,
      annotations: ADDS_ONCE,
    },
    addSection,
  );

  tool(
    "wanderlog_update_section",
    {
      title: "Rename a custom section in a Wanderlog trip",
      description: updateSectionDescription,
      inputSchema: updateSectionInputSchema,
      annotations: CHANGES,
    },
    updateSection,
  );

  tool(
    "wanderlog_delete_section",
    {
      title: "Delete a custom section from a Wanderlog trip",
      description: deleteSectionDescription,
      inputSchema: deleteSectionInputSchema,
      annotations: CHANGES,
    },
    deleteSection,
  );

  tool(
    "wanderlog_move_place",
    {
      title: "Move a place to another list or day",
      description: movePlaceDescription,
      inputSchema: movePlaceInputSchema,
      annotations: CHANGES_AGAIN,
    },
    movePlace,
  );

  tool(
    "wanderlog_reorder_places",
    {
      title: "Reorder places within a list or day",
      description: reorderPlacesDescription,
      inputSchema: reorderPlacesInputSchema,
      annotations: CHANGES_AGAIN,
    },
    reorderPlaces,
  );

  tool(
    "wanderlog_reorder_sections",
    {
      title: "Reorder custom lists",
      description: reorderSectionsDescription,
      inputSchema: reorderSectionsInputSchema,
      annotations: CHANGES,
    },
    reorderSections,
  );

  tool(
    "wanderlog_sort_day",
    {
      title: "Sort a day's timed stops chronologically",
      description: sortDayDescription,
      inputSchema: sortDayInputSchema,
      annotations: CHANGES,
    },
    sortDay,
  );

  tool(
    "wanderlog_add_transit",
    {
      title: "Add a ferry, bus, or train leg",
      description: addTransitDescription,
      inputSchema: addTransitInputSchema,
      annotations: ADDS,
    },
    addTransit,
  );

  tool(
    "wanderlog_add_car_rental",
    {
      title: "Add a rental car",
      description: addCarRentalDescription,
      inputSchema: addCarRentalInputSchema,
      annotations: ADDS,
    },
    addCarRental,
  );

  tool(
    "wanderlog_add_flight",
    {
      title: "Add a flight",
      description: addFlightDescription,
      inputSchema: addFlightInputSchema,
      annotations: ADDS,
    },
    addFlight,
  );

  tool(
    "wanderlog_edit_flight",
    {
      title: "Edit a flight",
      description: editFlightDescription,
      inputSchema: editFlightInputSchema,
      annotations: CHANGES_AGAIN,
    },
    editFlight,
  );

  return server;
}
