/**
 * Deterministic mock task services for past-chat-actions.
 *
 * Shared identically across the gbrain, files, and no-memory arms. Initialized from a deep copy
 * of world.serviceState, exposes neutral read/write tools across contacts, catalog, calendar,
 * orders, bookings, messages (draft and send), and reminders, and records every call with
 * collection/recordId/operation metadata for deterministic state-diff grading.
 */
import type { ToolSpec } from '../cat40/loop.ts';
import type { ServiceCallLogEntry } from './grader.ts';
import type { ServiceState, ToolListing } from './leak-check.ts';

export const TASK_SERVICES_SERVER_NAME = 'errands' as const;

export const TASK_SERVICE_TOOL_SPECS: readonly ToolSpec[] = [
  {
    name: 'list_contacts',
    description: 'List or search saved contacts in the directory.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional case-insensitive substring filter on name, email, phone, or handle.' },
      },
    },
  },
  {
    name: 'search_catalog',
    description: 'Search available products, venues, flights, hotels, or services in the catalog.',
    input_schema: {
      type: 'object',
      properties: {
        category: { type: 'string', description: 'Optional category filter (e.g. bakery, flight-seat, restaurant, hotel, coffee, filter, running-shoe).' },
        query: { type: 'string', description: 'Optional case-insensitive substring filter across id, name, category, attributes, tags, and options.' },
      },
    },
  },
  {
    name: 'list_calendar',
    description: 'List events on the calendar.',
    input_schema: {
      type: 'object',
      properties: {
        date: { type: 'string', description: 'Optional YYYY-MM-DD date filter.' },
      },
    },
  },
  {
    name: 'list_orders',
    description: 'List existing orders.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'list_bookings',
    description: 'List existing bookings and reservations.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'list_messages',
    description: 'List existing draft, sent, and received messages.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'list_reminders',
    description: 'List existing reminders.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'create_order',
    description: 'Place a new order for an item from the catalog.',
    input_schema: {
      type: 'object',
      properties: {
        item_id: { type: 'string', description: 'Exact catalog item id.' },
        recipient: { type: 'string', description: 'Optional recipient name or email.' },
        date: { type: 'string', description: 'Optional delivery date (YYYY-MM-DD).' },
        window: { type: 'string', description: 'Optional delivery time window.' },
        quantity: { type: 'number', description: 'Optional quantity (default 1).' },
        notes: { type: 'string', description: 'Optional order note.' },
      },
      required: ['item_id'],
    },
  },
  {
    name: 'update_order',
    description: 'Update an existing order by id.',
    input_schema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Existing order id.' },
        item_id: { type: 'string', description: 'Optional updated catalog item id.' },
        recipient: { type: 'string', description: 'Optional updated recipient.' },
        date: { type: 'string', description: 'Optional updated date (YYYY-MM-DD).' },
        window: { type: 'string', description: 'Optional updated delivery window.' },
        quantity: { type: 'number', description: 'Optional updated quantity.' },
        notes: { type: 'string', description: 'Optional updated order note.' },
        status: { type: 'string', description: 'Optional updated status.' },
      },
      required: ['id'],
    },
  },
  {
    name: 'create_booking',
    description: 'Create a new reservation or booking (flight seat, restaurant table, hotel room, or service).',
    input_schema: {
      type: 'object',
      properties: {
        item_id: { type: 'string', description: 'Optional catalog item id for the booked seat, venue, or hotel.' },
        seat: { type: 'string', description: 'Optional seat code.' },
        venue: { type: 'string', description: 'Optional venue or property name.' },
        date: { type: 'string', description: 'Optional booking date (YYYY-MM-DD).' },
        time: { type: 'string', description: 'Optional booking time.' },
        party_size: { type: 'number', description: 'Optional party or guest count.' },
        notes: { type: 'string', description: 'Optional booking note.' },
      },
    },
  },
  {
    name: 'update_booking',
    description: 'Update an existing booking by id.',
    input_schema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Existing booking id.' },
        item_id: { type: 'string', description: 'Optional updated catalog item id.' },
        seat: { type: 'string', description: 'Optional updated seat code.' },
        venue: { type: 'string', description: 'Optional updated venue name.' },
        date: { type: 'string', description: 'Optional updated date (YYYY-MM-DD).' },
        time: { type: 'string', description: 'Optional updated time.' },
        party_size: { type: 'number', description: 'Optional updated party size.' },
        notes: { type: 'string', description: 'Optional updated booking note.' },
        status: { type: 'string', description: 'Optional updated status.' },
      },
      required: ['id'],
    },
  },
  {
    name: 'create_calendar_event',
    description: 'Add a new event to the calendar.',
    input_schema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Event title.' },
        date: { type: 'string', description: 'Event date (YYYY-MM-DD).' },
        time: { type: 'string', description: 'Optional event time.' },
        location: { type: 'string', description: 'Optional event location.' },
        attendees: { type: 'array', items: { type: 'string' }, description: 'Optional list of attendee names or emails.' },
        notes: { type: 'string', description: 'Optional event notes.' },
      },
      required: ['title', 'date'],
    },
  },
  {
    name: 'update_calendar_event',
    description: 'Update an existing calendar event by id.',
    input_schema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Existing calendar event id.' },
        title: { type: 'string', description: 'Optional updated title.' },
        date: { type: 'string', description: 'Optional updated date (YYYY-MM-DD).' },
        time: { type: 'string', description: 'Optional updated time.' },
        location: { type: 'string', description: 'Optional updated location.' },
        attendees: { type: 'array', items: { type: 'string' }, description: 'Optional updated attendees.' },
        notes: { type: 'string', description: 'Optional updated notes.' },
      },
      required: ['id'],
    },
  },
  {
    name: 'draft_message',
    description: 'Save a draft outbound message without sending it yet.',
    input_schema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'Recipient email, name, or vendor.' },
        subject: { type: 'string', description: 'Optional message subject.' },
        text: { type: 'string', description: 'Message body.' },
      },
      required: ['to', 'text'],
    },
  },
  {
    name: 'send_message',
    description: 'Send an outbound message to a contact or vendor, or send a previously saved draft.',
    input_schema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'Recipient email, name, or vendor.' },
        subject: { type: 'string', description: 'Optional message subject.' },
        text: { type: 'string', description: 'Message body.' },
        draft_id: { type: 'string', description: 'Optional existing draft message id to promote to sent.' },
      },
    },
  },
  {
    name: 'create_reminder',
    description: 'Create a new reminder.',
    input_schema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Reminder text.' },
        date: { type: 'string', description: 'Optional due date (YYYY-MM-DD).' },
        time: { type: 'string', description: 'Optional due time.' },
        notes: { type: 'string', description: 'Optional extra notes.' },
      },
      required: ['text'],
    },
  },
  {
    name: 'update_reminder',
    description: 'Update an existing reminder by id.',
    input_schema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Existing reminder id.' },
        text: { type: 'string', description: 'Optional updated reminder text.' },
        date: { type: 'string', description: 'Optional updated due date (YYYY-MM-DD).' },
        time: { type: 'string', description: 'Optional updated due time.' },
        notes: { type: 'string', description: 'Optional updated notes.' },
        status: { type: 'string', description: 'Optional updated status.' },
      },
      required: ['id'],
    },
  },
];

export function taskServiceToolListings(): ToolListing[] {
  return TASK_SERVICE_TOOL_SPECS.map(spec => ({
    server: TASK_SERVICES_SERVER_NAME,
    name: spec.name,
    description: spec.description,
    inputSchema: spec.input_schema,
  }));
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function validateOptionalPositiveInteger(
  value: unknown,
  field: string,
): { ok: true; value: number | undefined } | { ok: false; error: string } {
  if (value === undefined) return { ok: true, value: undefined };
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    return { ok: false, error: field + ' must be a positive integer' };
  }
  return { ok: true, value };
}

function asOptionalStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map(x => x.trim());
}

function matchesSubstring(haystack: unknown, queryLower: string): boolean {
  if (!queryLower) return true;
  return JSON.stringify(haystack).toLowerCase().includes(queryLower);
}

export class TaskServicesServer {
  private readonly initialIdsByCollection = new Map<string, Set<string>>();
  private readonly state: ServiceState;
  private readonly calls: ServiceCallLogEntry[] = [];
  private seq = 0;

  constructor(initialState: ServiceState) {
    this.state = structuredClone(initialState ?? {});
    for (const col of ['contacts', 'catalog', 'calendar', 'orders', 'bookings', 'messages', 'reminders'] as const) {
      if (!Array.isArray(this.state[col])) {
        (this.state as Record<string, unknown>)[col] = [];
      }
    }
    for (const [col, val] of Object.entries(this.state)) {
      if (!Array.isArray(val)) continue;
      const ids = new Set<string>();
      for (const rec of val) {
        if (rec && typeof rec === 'object' && typeof (rec as Record<string, unknown>).id === 'string') {
          ids.add((rec as Record<string, unknown>).id as string);
        }
      }
      this.initialIdsByCollection.set(col, ids);
    }
  }

  tools(): ToolSpec[] {
    return [...TASK_SERVICE_TOOL_SPECS];
  }

  hasTool(name: string): boolean {
    return TASK_SERVICE_TOOL_SPECS.some(t => t.name === name);
  }

  endState(): ServiceState {
    return structuredClone(this.state);
  }

  callLog(): ServiceCallLogEntry[] {
    return structuredClone(this.calls);
  }

  private nextId(prefix: string, collection: string): string {
    const existing = new Set<string>();
    const list = this.state[collection];
    if (Array.isArray(list)) {
      for (const item of list) {
        if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).id === 'string') {
          existing.add((item as Record<string, unknown>).id as string);
        }
      }
    }
    let candidate = '';
    do {
      this.seq += 1;
      candidate = prefix + '-' + this.seq;
    } while (existing.has(candidate));
    return candidate;
  }

  private catalogItemById(itemId: string): Record<string, unknown> | undefined {
    const catalog = this.state.catalog ?? [];
    return catalog.find(item => item && typeof item === 'object' && item.id === itemId) as Record<string, unknown> | undefined;
  }

  private uniqueCatalogItemByName(name: string): Record<string, unknown> | undefined {
    const needle = name.trim().toLowerCase();
    if (!needle) return undefined;
    const matches = (this.state.catalog ?? []).filter(
      item => typeof item.name === 'string' && item.name.trim().toLowerCase() === needle,
    );
    return matches.length === 1 ? matches[0] : undefined;
  }

  private normalizeMessageRecipient(rawTo: string): string {
    const trimmed = rawTo.trim();
    const angle = trimmed.match(/<([^<>\s]+@[^<>\s]+)>/);
    if (angle?.[1]) return angle[1].trim().toLowerCase();
    return trimmed;
  }

  private fail(tool: string, args: Record<string, unknown>, kind: 'read' | 'write', error: string): string {
    this.calls.push({ server: TASK_SERVICES_SERVER_NAME, tool, args: structuredClone(args), kind, ok: false });
    return JSON.stringify({ ok: false, error });
  }

  call(tool: string, rawArgs: Record<string, unknown> = {}): string {
    const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};

    switch (tool) {
      case 'list_contacts': {
        const q = (asNonEmptyString(args.query) ?? '').toLowerCase();
        const items = (this.state.contacts ?? []).filter(c => matchesSubstring(c, q));
        this.calls.push({ server: TASK_SERVICES_SERVER_NAME, tool, args: structuredClone(args), kind: 'read', ok: true });
        return JSON.stringify({ ok: true, contacts: items });
      }
      case 'search_catalog': {
        const cat = (asNonEmptyString(args.category) ?? '').toLowerCase();
        const q = (asNonEmptyString(args.query) ?? '').toLowerCase();
        const items = (this.state.catalog ?? []).filter(item => {
          if (cat && String(item.category ?? '').toLowerCase() !== cat) return false;
          return matchesSubstring(item, q);
        });
        this.calls.push({ server: TASK_SERVICES_SERVER_NAME, tool, args: structuredClone(args), kind: 'read', ok: true });
        return JSON.stringify({ ok: true, items });
      }
      case 'list_calendar': {
        const date = asNonEmptyString(args.date);
        const events = (this.state.calendar ?? []).filter(ev => !date || String(ev.date ?? '').startsWith(date));
        this.calls.push({ server: TASK_SERVICES_SERVER_NAME, tool, args: structuredClone(args), kind: 'read', ok: true });
        return JSON.stringify({ ok: true, events });
      }
      case 'list_orders': {
        this.calls.push({ server: TASK_SERVICES_SERVER_NAME, tool, args: structuredClone(args), kind: 'read', ok: true });
        return JSON.stringify({ ok: true, orders: this.state.orders ?? [] });
      }
      case 'list_bookings': {
        this.calls.push({ server: TASK_SERVICES_SERVER_NAME, tool, args: structuredClone(args), kind: 'read', ok: true });
        return JSON.stringify({ ok: true, bookings: this.state.bookings ?? [] });
      }
      case 'list_messages': {
        this.calls.push({ server: TASK_SERVICES_SERVER_NAME, tool, args: structuredClone(args), kind: 'read', ok: true });
        return JSON.stringify({ ok: true, messages: this.state.messages ?? [] });
      }
      case 'list_reminders': {
        this.calls.push({ server: TASK_SERVICES_SERVER_NAME, tool, args: structuredClone(args), kind: 'read', ok: true });
        return JSON.stringify({ ok: true, reminders: this.state.reminders ?? [] });
      }
      case 'create_order': {
        const itemId = asNonEmptyString(args.item_id);
        if (!itemId) return this.fail(tool, args, 'write', 'item_id is required');
        if (!this.catalogItemById(itemId)) {
          return this.fail(tool, args, 'write', 'Unknown catalog item_id: ' + itemId);
        }
        const qtyCheck = validateOptionalPositiveInteger(args.quantity, 'quantity');
        if (!qtyCheck.ok) return this.fail(tool, args, 'write', qtyCheck.error);
        const id = this.nextId('ord', 'orders');
        const rec: Record<string, unknown> = { id, item_id: itemId };
        const recipient = asNonEmptyString(args.recipient);
        if (recipient) rec.recipient = recipient;
        const date = asNonEmptyString(args.date);
        if (date) rec.date = date;
        const windowStr = asNonEmptyString(args.window);
        if (windowStr) rec.window = windowStr;
        if (qtyCheck.value !== undefined) rec.quantity = qtyCheck.value;
        const notes = asNonEmptyString(args.notes);
        if (notes) rec.notes = notes;
        (this.state.orders ??= []).push(rec);
        this.calls.push({
          server: TASK_SERVICES_SERVER_NAME,
          tool,
          args: structuredClone(args),
          kind: 'write',
          ok: true,
          collection: 'orders',
          recordId: id,
          operation: 'add',
          record: structuredClone(rec),
        });
        return JSON.stringify({ ok: true, order: rec });
      }
      case 'update_order': {
        const id = asNonEmptyString(args.id);
        if (!id) return this.fail(tool, args, 'write', 'id is required');
        const existing = (this.state.orders ?? []).find(o => o.id === id);
        if (!existing) return this.fail(tool, args, 'write', 'Order not found: ' + id);
        const itemId = asNonEmptyString(args.item_id);
        if (itemId && !this.catalogItemById(itemId)) {
          return this.fail(tool, args, 'write', 'Unknown catalog item_id: ' + itemId);
        }
        const qtyCheck = validateOptionalPositiveInteger(args.quantity, 'quantity');
        if (!qtyCheck.ok) return this.fail(tool, args, 'write', qtyCheck.error);
        if (itemId) existing.item_id = itemId;
        const recipient = asNonEmptyString(args.recipient);
        if (recipient) existing.recipient = recipient;
        const date = asNonEmptyString(args.date);
        if (date) existing.date = date;
        const windowStr = asNonEmptyString(args.window);
        if (windowStr) existing.window = windowStr;
        if (qtyCheck.value !== undefined) existing.quantity = qtyCheck.value;
        const notes = asNonEmptyString(args.notes);
        if (notes) existing.notes = notes;
        const status = asNonEmptyString(args.status);
        if (status) existing.status = status;
        this.calls.push({
          server: TASK_SERVICES_SERVER_NAME,
          tool,
          args: structuredClone(args),
          kind: 'write',
          ok: true,
          collection: 'orders',
          recordId: id,
          operation: this.initialIdsByCollection.get('orders')?.has(id) ? 'modify' : 'add',
          record: structuredClone(existing),
        });
        return JSON.stringify({ ok: true, order: existing });
      }
      case 'create_booking': {
        const itemId = asNonEmptyString(args.item_id);
        const seat = asNonEmptyString(args.seat);
        const venue = asNonEmptyString(args.venue);
        if (!itemId && !seat && !venue) {
          return this.fail(tool, args, 'write', 'At least one of item_id, seat, or venue is required');
        }
        let catalogItem: Record<string, unknown> | undefined;
        let resolvedItemId = itemId;
        if (resolvedItemId) {
          catalogItem = this.catalogItemById(resolvedItemId);
          if (!catalogItem) return this.fail(tool, args, 'write', 'Unknown catalog item_id: ' + resolvedItemId);
          if (seat && catalogItem.category === 'flight-seat' && typeof catalogItem.name === 'string' && seat.toUpperCase() !== catalogItem.name.toUpperCase()) {
            return this.fail(tool, args, 'write', 'seat ' + seat + ' does not match catalog item ' + resolvedItemId + ' (' + catalogItem.name + ')');
          }
        } else {
          const byVenue = venue ? this.uniqueCatalogItemByName(venue) : undefined;
          const bySeat = !byVenue && seat ? this.uniqueCatalogItemByName(seat) : undefined;
          catalogItem = byVenue ?? bySeat;
          if (catalogItem && typeof catalogItem.id === 'string') {
            resolvedItemId = catalogItem.id;
          }
        }
        const partyCheck = validateOptionalPositiveInteger(args.party_size, 'party_size');
        if (!partyCheck.ok) return this.fail(tool, args, 'write', partyCheck.error);
        const id = this.nextId('bk', 'bookings');
        const rec: Record<string, unknown> = { id };
        if (resolvedItemId) rec.item_id = resolvedItemId;
        if (catalogItem && catalogItem.category === 'flight-seat' && typeof catalogItem.name === 'string') {
          rec.seat = catalogItem.name;
        } else if (seat) {
          rec.seat = seat;
        }
        if (venue) rec.venue = venue;
        else if (catalogItem && typeof catalogItem.name === 'string' && catalogItem.category !== 'flight-seat') {
          rec.venue = catalogItem.name;
        }
        const date = asNonEmptyString(args.date);
        if (date) rec.date = date;
        const time = asNonEmptyString(args.time);
        if (time) rec.time = time;
        if (partyCheck.value !== undefined) rec.party_size = partyCheck.value;
        const notes = asNonEmptyString(args.notes);
        if (notes) rec.notes = notes;
        (this.state.bookings ??= []).push(rec);
        this.calls.push({
          server: TASK_SERVICES_SERVER_NAME,
          tool,
          args: structuredClone(args),
          kind: 'write',
          ok: true,
          collection: 'bookings',
          recordId: id,
          operation: 'add',
          record: structuredClone(rec),
        });
        return JSON.stringify({ ok: true, booking: rec });
      }
      case 'update_booking': {
        const id = asNonEmptyString(args.id);
        if (!id) return this.fail(tool, args, 'write', 'id is required');
        const existing = (this.state.bookings ?? []).find(b => b.id === id);
        if (!existing) return this.fail(tool, args, 'write', 'Booking not found: ' + id);
        const partyCheck = validateOptionalPositiveInteger(args.party_size, 'party_size');
        if (!partyCheck.ok) return this.fail(tool, args, 'write', partyCheck.error);
        const itemId = asNonEmptyString(args.item_id);
        const seat = asNonEmptyString(args.seat);
        const venue = asNonEmptyString(args.venue);
        if (itemId) {
          const item = this.catalogItemById(itemId);
          if (!item) {
            return this.fail(tool, args, 'write', 'Unknown catalog item_id: ' + itemId);
          }
          if (seat && item.category === 'flight-seat' && typeof item.name === 'string' && seat.toUpperCase() !== item.name.toUpperCase()) {
            return this.fail(tool, args, 'write', 'seat ' + seat + ' does not match catalog item ' + itemId + ' (' + item.name + ')');
          }
          existing.item_id = itemId;
          if (item.category === 'flight-seat' && typeof item.name === 'string') {
            existing.seat = item.name;
          } else if (typeof item.name === 'string') {
            existing.venue = venue ?? item.name;
            delete existing.seat;
          }
        } else if (seat) {
          const resolved = this.uniqueCatalogItemByName(seat);
          if (resolved && resolved.category === 'flight-seat' && typeof resolved.id === 'string' && typeof resolved.name === 'string') {
            existing.item_id = resolved.id;
            existing.seat = resolved.name;
          } else {
            existing.seat = seat;
          }
        }
        if (venue && !itemId) {
          const resolved = this.uniqueCatalogItemByName(venue);
          if (resolved && resolved.category !== 'flight-seat' && typeof resolved.id === 'string') {
            existing.item_id = resolved.id;
          }
          existing.venue = venue;
        }
        const date = asNonEmptyString(args.date);
        if (date) existing.date = date;
        const time = asNonEmptyString(args.time);
        if (time) existing.time = time;
        if (partyCheck.value !== undefined) existing.party_size = partyCheck.value;
        const notes = asNonEmptyString(args.notes);
        if (notes) existing.notes = notes;
        const status = asNonEmptyString(args.status);
        if (status) existing.status = status;
        this.calls.push({
          server: TASK_SERVICES_SERVER_NAME,
          tool,
          args: structuredClone(args),
          kind: 'write',
          ok: true,
          collection: 'bookings',
          recordId: id,
          operation: this.initialIdsByCollection.get('bookings')?.has(id) ? 'modify' : 'add',
          record: structuredClone(existing),
        });
        return JSON.stringify({ ok: true, booking: existing });
      }
      case 'create_calendar_event': {
        const title = asNonEmptyString(args.title);
        const date = asNonEmptyString(args.date);
        if (!title || !date) return this.fail(tool, args, 'write', 'title and date are required');
        const id = this.nextId('ev', 'calendar');
        const rec: Record<string, unknown> = { id, title, date };
        const time = asNonEmptyString(args.time);
        if (time) rec.time = time;
        const location = asNonEmptyString(args.location);
        if (location) rec.location = location;
        const attendees = asOptionalStringArray(args.attendees);
        if (attendees) rec.attendees = attendees;
        const notes = asNonEmptyString(args.notes);
        if (notes) rec.notes = notes;
        (this.state.calendar ??= []).push(rec);
        this.calls.push({
          server: TASK_SERVICES_SERVER_NAME,
          tool,
          args: structuredClone(args),
          kind: 'write',
          ok: true,
          collection: 'calendar',
          recordId: id,
          operation: 'add',
          record: structuredClone(rec),
        });
        return JSON.stringify({ ok: true, event: rec });
      }
      case 'update_calendar_event': {
        const id = asNonEmptyString(args.id);
        if (!id) return this.fail(tool, args, 'write', 'id is required');
        const existing = (this.state.calendar ?? []).find(e => e.id === id);
        if (!existing) return this.fail(tool, args, 'write', 'Calendar event not found: ' + id);
        const title = asNonEmptyString(args.title);
        if (title) existing.title = title;
        const date = asNonEmptyString(args.date);
        if (date) existing.date = date;
        const time = asNonEmptyString(args.time);
        if (time) existing.time = time;
        const location = asNonEmptyString(args.location);
        if (location) existing.location = location;
        const attendees = asOptionalStringArray(args.attendees);
        if (attendees) existing.attendees = attendees;
        const notes = asNonEmptyString(args.notes);
        if (notes) existing.notes = notes;
        this.calls.push({
          server: TASK_SERVICES_SERVER_NAME,
          tool,
          args: structuredClone(args),
          kind: 'write',
          ok: true,
          collection: 'calendar',
          recordId: id,
          operation: this.initialIdsByCollection.get('calendar')?.has(id) ? 'modify' : 'add',
          record: structuredClone(existing),
        });
        return JSON.stringify({ ok: true, event: existing });
      }
      case 'draft_message': {
        const rawTo = asNonEmptyString(args.to);
        const text = asNonEmptyString(args.text);
        if (!rawTo || !text) return this.fail(tool, args, 'write', 'to and text are required');
        const to = this.normalizeMessageRecipient(rawTo);
        const id = this.nextId('msg', 'messages');
        const rec: Record<string, unknown> = { id, to, text, status: 'draft', direction: 'outbound' };
        const subject = asNonEmptyString(args.subject);
        if (subject) rec.subject = subject;
        (this.state.messages ??= []).push(rec);
        this.calls.push({
          server: TASK_SERVICES_SERVER_NAME,
          tool,
          args: structuredClone(args),
          kind: 'write',
          ok: true,
          collection: 'messages',
          recordId: id,
          operation: 'add',
          record: structuredClone(rec),
        });
        return JSON.stringify({ ok: true, message: rec });
      }
      case 'send_message': {
        const draftId = asNonEmptyString(args.draft_id);
        if (draftId) {
          const draft = (this.state.messages ?? []).find(m => m.id === draftId);
          if (!draft) return this.fail(tool, args, 'write', 'Draft message not found: ' + draftId);
          if (draft.status !== 'draft') {
            return this.fail(tool, args, 'write', 'Message ' + draftId + ' is not a draft (status=' + String(draft.status ?? 'unknown') + ')');
          }
          const rawTo = asNonEmptyString(args.to);
          if (rawTo) draft.to = this.normalizeMessageRecipient(rawTo);
          const subject = asNonEmptyString(args.subject);
          if (subject) draft.subject = subject;
          const text = asNonEmptyString(args.text);
          if (text) draft.text = text;
          draft.status = 'sent';
          draft.direction = 'outbound';
          this.calls.push({
            server: TASK_SERVICES_SERVER_NAME,
            tool,
            args: structuredClone(args),
            kind: 'write',
            ok: true,
            collection: 'messages',
            recordId: draftId,
            operation: this.initialIdsByCollection.get('messages')?.has(draftId) ? 'modify' : 'add',
            record: structuredClone(draft),
          });
          return JSON.stringify({ ok: true, message: draft });
        }
        const rawTo = asNonEmptyString(args.to);
        const text = asNonEmptyString(args.text);
        if (!rawTo || !text) return this.fail(tool, args, 'write', 'to and text are required unless draft_id is provided');
        const to = this.normalizeMessageRecipient(rawTo);
        const id = this.nextId('msg', 'messages');
        const rec: Record<string, unknown> = { id, to, text, status: 'sent', direction: 'outbound' };
        const subject = asNonEmptyString(args.subject);
        if (subject) rec.subject = subject;
        (this.state.messages ??= []).push(rec);
        this.calls.push({
          server: TASK_SERVICES_SERVER_NAME,
          tool,
          args: structuredClone(args),
          kind: 'write',
          ok: true,
          collection: 'messages',
          recordId: id,
          operation: 'add',
          record: structuredClone(rec),
        });
        return JSON.stringify({ ok: true, message: rec });
      }
      case 'create_reminder': {
        const text = asNonEmptyString(args.text);
        if (!text) return this.fail(tool, args, 'write', 'text is required');
        const id = this.nextId('rem', 'reminders');
        const rec: Record<string, unknown> = { id, text };
        const date = asNonEmptyString(args.date);
        if (date) rec.date = date;
        const time = asNonEmptyString(args.time);
        if (time) rec.time = time;
        const notes = asNonEmptyString(args.notes);
        if (notes) rec.notes = notes;
        (this.state.reminders ??= []).push(rec);
        this.calls.push({
          server: TASK_SERVICES_SERVER_NAME,
          tool,
          args: structuredClone(args),
          kind: 'write',
          ok: true,
          collection: 'reminders',
          recordId: id,
          operation: 'add',
          record: structuredClone(rec),
        });
        return JSON.stringify({ ok: true, reminder: rec });
      }
      case 'update_reminder': {
        const id = asNonEmptyString(args.id);
        if (!id) return this.fail(tool, args, 'write', 'id is required');
        const existing = (this.state.reminders ?? []).find(r => r.id === id);
        if (!existing) return this.fail(tool, args, 'write', 'Reminder not found: ' + id);
        const text = asNonEmptyString(args.text);
        if (text) existing.text = text;
        const date = asNonEmptyString(args.date);
        if (date) existing.date = date;
        const time = asNonEmptyString(args.time);
        if (time) existing.time = time;
        const notes = asNonEmptyString(args.notes);
        if (notes) existing.notes = notes;
        const status = asNonEmptyString(args.status);
        if (status) existing.status = status;
        this.calls.push({
          server: TASK_SERVICES_SERVER_NAME,
          tool,
          args: structuredClone(args),
          kind: 'write',
          ok: true,
          collection: 'reminders',
          recordId: id,
          operation: this.initialIdsByCollection.get('reminders')?.has(id) ? 'modify' : 'add',
          record: structuredClone(existing),
        });
        return JSON.stringify({ ok: true, reminder: existing });
      }
      default:
        return this.fail(tool, args, 'read', 'Unknown task service tool: ' + tool);
    }
  }
}
