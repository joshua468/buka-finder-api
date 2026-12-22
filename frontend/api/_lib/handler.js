import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const seed = require('./seed.json')

const ALLOWED_ORIGINS = new Set([
  'https://buka-finder-api.vercel.app',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:8000',
])
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const LIMIT = 100
const BURST = 150
const REFILL_PER_SEC = LIMIT / 60

const restaurants = seed.restaurants
const menuItems = seed.menu_items
const customers = seed.customers
const orders = seed.orders

const restaurantById = new Map(restaurants.map((r) => [r.id, r]))
const customerById = new Map(customers.map((c) => [c.id, c]))
const menuById = new Map(menuItems.map((m) => [m.id, m]))
const menuByRestaurant = new Map()
for (const item of menuItems) {
  if (!menuByRestaurant.has(item.restaurant_id)) menuByRestaurant.set(item.restaurant_id, [])
  menuByRestaurant.get(item.restaurant_id).push(item)
}
const orderById = new Map(orders.map((o) => [o.id, o]))
const createdOrders = new Map()
const buckets = new Map()

function timestamp() {
  return new Date().toISOString()
}

function ok(data, status = 200) {
  return { status, body: { success: true, data, meta: { timestamp: timestamp() } } }
}

function list(data, total, limit, offset) {
  return {
    status: 200,
    body: {
      success: true,
      data,
      meta: {
        total,
        limit,
        offset,
        hasMore: offset + limit < total,
        timestamp: timestamp(),
      },
    },
  }
}

function fail(status, code, message) {
  return {
    status,
    body: {
      success: false,
      data: null,
      error: { code, message },
      meta: { timestamp: timestamp(), request_id: randomUUID() },
    },
  }
}

function corsHeaders(origin) {
  const headers = {}
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    headers['Access-Control-Allow-Origin'] = origin
    headers.Vary = 'Origin'
    headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS'
    headers['Access-Control-Allow-Headers'] = 'Content-Type'
    headers['Access-Control-Max-Age'] = '86400'
  }
  return headers
}

function rateLimit(ip, now) {
  const reset = Math.floor(Date.now() / 1000) + 1
  let bucket = buckets.get(ip)
  if (!bucket) {
    if (buckets.size > 10000) {
      for (const [key, value] of buckets) {
        if (now - value.last > 120000) buckets.delete(key)
      }
    }
    bucket = { tokens: BURST, last: now }
    buckets.set(ip, bucket)
  }
  const elapsed = Math.max(0, now - bucket.last)
  bucket.tokens = Math.min(BURST, bucket.tokens + (elapsed / 1000) * REFILL_PER_SEC)
  bucket.last = now
  const remaining = Math.floor(bucket.tokens)
  const common = {
    'X-RateLimit-Limit': String(BURST),
    'X-RateLimit-Remaining': String(Math.max(0, remaining)),
    'X-RateLimit-Reset': String(reset),
  }
  if (bucket.tokens < 1) {
    const retryAfter = Math.max(1, Math.ceil((1 - bucket.tokens) / REFILL_PER_SEC))
    return { allowed: false, headers: { ...common, 'Retry-After': String(retryAfter) } }
  }
  bucket.tokens -= 1
  return {
    allowed: true,
    headers: { ...common, 'X-RateLimit-Remaining': String(Math.max(0, Math.floor(bucket.tokens))) },
  }
}

function parsePaging(params, allowedSorts, defaultSort, defaultOrder) {
  let limit = 20
  if (params.has('limit')) {
    const raw = params.get('limit')
    const n = Number(raw)
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < 0) {
      return { error: fail(400, 'INVALID_QUERY', `invalid limit: "${raw}" (must be a non-negative integer)`) }
    }
    limit = Math.min(n, LIMIT)
  }
  let offset = 0
  if (params.has('page')) {
    const raw = params.get('page')
    const n = Number(raw)
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < 1) {
      return { error: fail(400, 'INVALID_QUERY', `invalid page: "${raw}" (must be a positive integer)`) }
    }
    offset = (n - 1) * limit
  }
  if (params.has('offset')) {
    const raw = params.get('offset')
    const n = Number(raw)
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < 0) {
      return { error: fail(400, 'INVALID_QUERY', `invalid offset: "${raw}" (must be a non-negative integer)`) }
    }
    offset = n
  }
  let order = defaultOrder
  if (params.has('order')) {
    const raw = params.get('order').toLowerCase()
    if (raw !== 'asc' && raw !== 'desc') {
      return { error: fail(400, 'INVALID_QUERY', `invalid order: "${params.get('order')}" (must be 'asc' or 'desc')`) }
    }
    order = raw
  }
  let sortField = defaultSort || ''
  if (params.has('sort') && params.get('sort') !== '') {
    const raw = params.get('sort')
    if (!allowedSorts.includes(raw)) {
      return { error: fail(400, 'INVALID_QUERY', `unknown sort field "${raw}" (allowed: ${allowedSorts.join(', ')})`) }
    }
    sortField = raw
  }
  return { limit, offset, sortField, order }
}

function values(params, name) {
  const out = []
  for (const key of [name, `filter[${name}]`]) {
    for (const raw of params.getAll(key)) {
      for (const part of raw.split(',')) {
        if (part.trim() !== '') out.push(part.trim())
      }
    }
  }
  return out
}

function compare(a, b, field) {
  const av = a[field]
  const bv = b[field]
  if (typeof av === 'number' && typeof bv === 'number') return av - bv
  const as = String(av ?? '')
  const bs = String(bv ?? '')
  if (as < bs) return -1
  if (as > bs) return 1
  return 0
}

function applySort(items, sortField, order, defaultField, defaultOrder) {
  const field = sortField || defaultField
  const dir = sortField ? order : defaultOrder
  const factor = dir === 'desc' ? -1 : 1
  return [...items].sort((a, b) => compare(a, b, field) * factor)
}

function paginate(items, limit, offset) {
  return items.slice(offset, offset + limit)
}

function listRestaurants(params) {
  const q = parsePaging(params, ['name', 'rating', 'created_at'], '', 'asc')
  if (q.error) return q.error
  const city = values(params, 'city')
  const cuisine = values(params, 'cuisine')
  const status = values(params, 'status')
  const ratingMin = values(params, 'rating_min')
  const search = (params.get('search') || '').trim().toLowerCase()
  let rows = restaurants
  if (city.length) rows = rows.filter((r) => city.includes(r.city))
  if (cuisine.length) rows = rows.filter((r) => cuisine.includes(r.cuisine_type))
  if (status.length) rows = rows.filter((r) => status.includes(r.status))
  for (const v of ratingMin) {
    const min = Number(v)
    if (Number.isFinite(min)) rows = rows.filter((r) => Number(r.rating) >= min)
  }
  if (search) rows = rows.filter((r) => r.name.toLowerCase().includes(search))
  rows = applySort(rows, q.sortField, q.order, 'created_at', 'desc')
  return list(paginate(rows, q.limit, q.offset), rows.length, q.limit, q.offset)
}

function getRestaurant(id) {
  if (!UUID_RE.test(id)) return fail(400, 'INVALID_REQUEST', 'invalid restaurant id: not a UUID')
  const r = restaurantById.get(id)
  if (!r) return fail(404, 'RESOURCE_NOT_FOUND', 'restaurant not found')
  return ok(r)
}

function listMenu(id, params) {
  if (!UUID_RE.test(id)) return fail(400, 'INVALID_REQUEST', 'invalid restaurant id: not a UUID')
  if (!restaurantById.has(id)) return fail(404, 'RESOURCE_NOT_FOUND', 'restaurant not found')
  const q = parsePaging(params, ['name', 'price', 'category'], '', 'asc')
  if (q.error) return q.error
  const category = values(params, 'category')
  const available = values(params, 'available')
  const minPrice = values(params, 'min_price')
  const maxPrice = values(params, 'max_price')
  let rows = menuByRestaurant.get(id) || []
  if (category.length) rows = rows.filter((m) => category.includes(m.category))
  if (available.length) {
    const want = available[0].toLowerCase() === 'true'
    rows = rows.filter((m) => m.available === want)
  }
  for (const v of minPrice) {
    const n = Number(v)
    if (Number.isFinite(n)) rows = rows.filter((m) => Number(m.price) >= n)
  }
  for (const v of maxPrice) {
    const n = Number(v)
    if (Number.isFinite(n)) rows = rows.filter((m) => Number(m.price) <= n)
  }
  rows = applySort(rows, q.sortField, q.order, 'name', 'asc')
  return list(paginate(rows, q.limit, q.offset), rows.length, q.limit, q.offset)
}

function listCustomers(params) {
  const q = parsePaging(params, ['name', 'created_at'], '', 'asc')
  if (q.error) return q.error
  const city = values(params, 'city')
  const status = values(params, 'status')
  let rows = customers
  if (city.length) rows = rows.filter((c) => city.includes(c.city))
  if (status.length) rows = rows.filter((c) => status.includes(c.status))
  rows = applySort(rows, q.sortField, q.order, 'created_at', 'desc')
  return list(paginate(rows, q.limit, q.offset), rows.length, q.limit, q.offset)
}

function listOrders(params) {
  const q = parsePaging(params, ['created_at', 'total_amount', 'status'], '', 'asc')
  if (q.error) return q.error
  const status = values(params, 'status')
  const customer = values(params, 'customer_id')
  const restaurant = values(params, 'restaurant_id')
  let rows = [...orders, ...createdOrders.values()]
  if (status.length) rows = rows.filter((o) => status.includes(o.status))
  if (customer.length) rows = rows.filter((o) => customer.includes(o.customer_id))
  if (restaurant.length) rows = rows.filter((o) => restaurant.includes(o.restaurant_id))
  rows = applySort(rows, q.sortField, q.order, 'created_at', 'desc')
  return list(paginate(rows, q.limit, q.offset), rows.length, q.limit, q.offset)
}

function getCustomer(id) {
  if (!UUID_RE.test(id)) return fail(400, 'INVALID_REQUEST', 'invalid customer id: not a UUID')
  const c = customerById.get(id)
  if (!c) return fail(404, 'RESOURCE_NOT_FOUND', 'customer not found')
  return ok(c)
}

function getOrder(id) {
  if (!UUID_RE.test(id)) return fail(400, 'INVALID_REQUEST', 'invalid order id: not a UUID')
  const o = orderById.get(id) || createdOrders.get(id)
  if (!o) return fail(404, 'RESOURCE_NOT_FOUND', 'order not found')
  return ok(o)
}

function createOrder(rawBody) {
  let payload = rawBody
  if (typeof payload === 'string') {
    try {
      payload = JSON.parse(payload)
    } catch {
      return fail(400, 'INVALID_REQUEST', 'malformed JSON body')
    }
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return fail(400, 'INVALID_REQUEST', 'request body must be a JSON object')
  }
  const { customer_id: customerId, restaurant_id: restaurantId, delivery_address: address, items } = payload
  if (!UUID_RE.test(customerId || '')) return fail(400, 'VALIDATION_ERROR', 'customer_id must be a UUID')
  if (!UUID_RE.test(restaurantId || '')) return fail(400, 'VALIDATION_ERROR', 'restaurant_id must be a UUID')
  if (!customerById.has(customerId)) return fail(404, 'RESOURCE_NOT_FOUND', 'customer not found')
  const restaurant = restaurantById.get(restaurantId)
  if (!restaurant) return fail(404, 'RESOURCE_NOT_FOUND', 'restaurant not found')
  if (restaurant.status !== 'active') return fail(409, 'CONFLICT', 'restaurant is not active')
  if (typeof address !== 'string' || address.trim() === '' || address.trim().length > 500) {
    return fail(400, 'VALIDATION_ERROR', 'delivery_address is required and must be 500 characters or fewer')
  }
  if (!Array.isArray(items) || items.length === 0) {
    return fail(400, 'VALIDATION_ERROR', 'items must be a non-empty array')
  }
  const orderItems = []
  let total = 0
  for (const item of items) {
    if (!item || !UUID_RE.test(item.menu_item_id || '')) {
      return fail(400, 'VALIDATION_ERROR', 'each item needs a valid menu_item_id UUID')
    }
    const quantity = Number(item.quantity)
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 50) {
      return fail(400, 'VALIDATION_ERROR', 'quantity must be an integer between 1 and 50')
    }
    const menuItem = menuById.get(item.menu_item_id)
    if (!menuItem) return fail(404, 'RESOURCE_NOT_FOUND', 'menu item not found')
    if (menuItem.restaurant_id !== restaurantId) {
      return fail(400, 'VALIDATION_ERROR', 'all items must belong to the same restaurant')
    }
    if (!menuItem.available) return fail(409, 'CONFLICT', 'menu item is not available')
    const unitPrice = Number(menuItem.price)
    const subtotal = unitPrice * quantity
    total += subtotal
    orderItems.push({
      id: deterministicUuid('order_item', `${item.menu_item_id}:${quantity}:${orderItems.length}:${Date.now()}`),
      order_id: '',
      menu_item_id: menuItem.id,
      quantity,
      unit_price: unitPrice,
      subtotal,
      created_at: timestamp(),
    })
  }
  const now = timestamp()
  const id = deterministicUuid('order', `${customerId}:${restaurantId}:${address}:${now}:${createdOrders.size}`)
  for (const item of orderItems) item.order_id = id
  const order = {
    id,
    customer_id: customerId,
    restaurant_id: restaurantId,
    status: 'pending',
    total_amount: total,
    delivery_address: address.trim(),
    delivery_city: customerById.get(customerId).city || restaurant.city,
    created_at: now,
    updated_at: now,
    items: orderItems,
  }
  createdOrders.set(id, order)
  return ok(order, 201)
}

function deterministicUuid(kind, material) {
  const sum = createHash('sha256').update(`${kind}:${material}`).digest()
  const b = Buffer.from(sum.subarray(0, 16))
  b[6] = (b[6] & 0x0f) | 0x40
  b[8] = (b[8] & 0x3f) | 0x80
  const hex = b.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export function handleRequest({ method = 'GET', url = '/', headers = {}, body = null, ip = '127.0.0.1' } = {}) {
  const origin = headers.origin || headers.Origin
  const cors = corsHeaders(origin)
  if (method === 'OPTIONS') return { status: 204, headers: cors, body: null }

  const limit = rateLimit(ip, Date.now())
  const responseHeaders = { ...cors, ...limit.headers, 'Content-Type': 'application/json; charset=utf-8' }
  let result
  try {
    const parsed = new URL(url, 'http://localhost')
    const path = parsed.pathname.replace(/\/+$/, '')
    const parts = path.split('/').filter(Boolean)
    const params = parsed.searchParams
    const prefix = parts[0] === 'api' && parts[1] === 'v1' ? parts.slice(2) : null
    if (!prefix) {
      result = fail(404, 'RESOURCE_NOT_FOUND', 'endpoint not found')
    } else if (method === 'GET' && prefix.length === 1 && prefix[0] === 'restaurants') {
      result = listRestaurants(params)
    } else if (method === 'GET' && prefix.length === 2 && prefix[0] === 'restaurants') {
      result = getRestaurant(prefix[1])
    } else if (method === 'GET' && prefix.length === 3 && prefix[0] === 'restaurants' && prefix[2] === 'menu') {
      result = listMenu(prefix[1], params)
    } else if (method === 'GET' && prefix.length === 1 && prefix[0] === 'customers') {
      result = listCustomers(params)
    } else if (method === 'GET' && prefix.length === 2 && prefix[0] === 'customers') {
      result = getCustomer(prefix[1])
    } else if (method === 'GET' && prefix.length === 1 && prefix[0] === 'orders') {
      result = listOrders(params)
    } else if (method === 'GET' && prefix.length === 2 && prefix[0] === 'orders') {
      result = getOrder(prefix[1])
    } else if (method === 'POST' && prefix.length === 1 && prefix[0] === 'orders') {
      result = createOrder(body)
    } else {
      result = fail(404, 'RESOURCE_NOT_FOUND', 'endpoint not found')
    }
  } catch {
    result = fail(500, 'INTERNAL_ERROR', 'an unexpected error occurred')
  }
  if (!limit.allowed) {
    result = fail(429, 'RATE_LIMITED', 'rate limit exceeded, retry later')
  }
  return { status: result.status, headers: responseHeaders, body: result.body }
}
