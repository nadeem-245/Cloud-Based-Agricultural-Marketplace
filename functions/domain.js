'use strict';

const PICKUP_SLOTS = ['Morning (7–10 AM)', 'Midday (10 AM–2 PM)', 'Evening (4–7 PM)'];

function assert(ok, message) {
  if (!ok) throw new Error(message);
}

function text(value, max = 120) {
  assert(typeof value === 'string' && value.trim().length > 0 && value.trim().length <= max, 'Invalid text field');
  return value.trim();
}

function integer(value, min, max) {
  assert(Number.isSafeInteger(value) && value >= min && value <= max, 'Invalid number');
  return value;
}

function pickupSlot(value) {
  if (value === undefined || value === null || value === '') return PICKUP_SLOTS[0];
  assert(typeof value === 'string' && PICKUP_SLOTS.includes(value), 'Choose a valid pickup time slot');
  return value;
}

function listing(d) {
  assert(['Vegetables', 'Fruits', 'Grains'].includes(d.category), 'Invalid category');
  return {
    name: text(d.name),
    description: text(d.description, 1500),
    location: text(d.location),
    category: d.category,
    price: integer(d.price, 1, 100000),
    stock: integer(d.stock, 0, 1000000),
    available: d.available === true
  };
}

function transition(order, next, uid) {
  const buyer = uid === order.buyerId;
  const farmer = uid === order.farmerId;
  const allowed =
    (buyer && order.status === 'Pending' && next === 'Cancelled') ||
    (farmer &&
      ({
        Pending: ['Accepted', 'Rejected'],
        Accepted: ['Ready for pickup'],
        'Ready for pickup': ['Completed']
      }[order.status] || []).includes(next));
  assert(allowed, 'This order transition is not permitted');
  return ['Cancelled', 'Rejected'].includes(next);
}

function cart(items) {
  assert(Array.isArray(items) && items.length > 0 && items.length <= 20, 'Choose 1–20 products');
  const ids = new Set();
  return items.map(i => {
    const id = text(i.id);
    assert(/^[A-Za-z0-9_-]+$/.test(id) && !ids.has(id), 'Invalid or duplicate product');
    ids.add(id);
    return { id, quantity: integer(i.quantity, 1, 100000) };
  });
}

module.exports = { assert, text, integer, pickupSlot, PICKUP_SLOTS, listing, transition, cart };
