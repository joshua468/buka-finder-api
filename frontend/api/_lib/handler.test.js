import assert from 'node:assert/strict'
import test from 'node:test'
import { handleRequest } from './handler.js'

const ORIGIN = 'https://buka-finder-api.vercel.app'
let ipSeq = 0
const nextIp = () => `203.0.113.${++ipSeq}`

test('GET /api/v1/restaurants returns paginated envelope with 350 records', () => {
  const res = handleRequest({ url: '/api/v1/restaurants?limit=20&offset=0', ip: nextIp(), headers: { origin: ORIGIN } })
  assert.equal(res.status, 200)
  assert.equal(res.body.success, true)
  assert.equal(res.body.data.length, 20)
  assert.equal(res.body.meta.total, 350)
  assert.equal(res.body.meta.limit, 20)
  assert.equal(res.body.meta.offset, 0)
  assert.equal(res.body.meta.hasMore, true)
  assert.ok(res.body.meta.timestamp)
  assert.equal(res.headers['Access-Control-Allow-Origin'], ORIGIN)
  assert.equal(res.headers['X-RateLimit-Limit'], '150')
})

test('restaurants support filters, search, sort and clamping', () => {
  const filtered = handleRequest({ url: '/api/v1/restaurants?city=Lagos&status=active&sort=rating&order=desc&limit=500', ip: nextIp() })
  assert.equal(filtered.status, 200)
  assert.equal(filtered.body.meta.limit, 100)
  assert.ok(filtered.body.data.every((r) => r.city === 'Lagos' && r.status === 'active'))
  for (let i = 1; i < filtered.body.data.length; i++) {
    assert.ok(Number(filtered.body.data[i - 1].rating) >= Number(filtered.body.data[i].rating))
  }
  const searched = handleRequest({ url: '/api/v1/restaurants?search=Okra%20Soup%20Joint', ip: nextIp() })
  assert.equal(searched.status, 200)
  assert.ok(searched.body.data.some((r) => r.name === 'Okra Soup Joint 32'))
})

test('invalid paging and sort return 400 INVALID_QUERY', () => {
  for (const url of [
    '/api/v1/restaurants?limit=-1',
    '/api/v1/restaurants?page=0',
    '/api/v1/restaurants?offset=abc',
    '/api/v1/restaurants?order=sideways',
    '/api/v1/restaurants?sort=unknown',
  ]) {
    const res = handleRequest({ url, ip: nextIp() })
    assert.equal(res.status, 400, url)
    assert.equal(res.body.error.code, 'INVALID_QUERY', url)
  }
})

test('single restaurant, menu and unknown IDs', () => {
  const first = handleRequest({ url: '/api/v1/restaurants?limit=1', ip: nextIp() })
  const id = first.body.data[0].id
  const one = handleRequest({ url: `/api/v1/restaurants/${id}`, ip: nextIp() })
  assert.equal(one.status, 200)
  assert.equal(one.body.data.id, id)
  const menu = handleRequest({ url: `/api/v1/restaurants/${id}/menu?limit=100`, ip: nextIp() })
  assert.equal(menu.status, 200)
  assert.equal(menu.body.meta.total, 10)
  assert.equal(handleRequest({ url: '/api/v1/restaurants/not-a-uuid', ip: nextIp() }).status, 400)
  assert.equal(handleRequest({ url: '/api/v1/restaurants/00000000-0000-4000-8000-000000000000', ip: nextIp() }).status, 404)
})

test('customers and seeded order tracking', () => {
  const customer = handleRequest({ url: '/api/v1/customers?limit=1', ip: nextIp() })
  assert.equal(customer.status, 200)
  assert.equal(customer.body.meta.total, 320)
  const order = handleRequest({ url: '/api/v1/orders?limit=1', ip: nextIp() })
  assert.equal(order.status, 200)
  assert.equal(order.body.meta.total, 2100)
  const tracked = handleRequest({ url: `/api/v1/orders/${order.body.data[0].id}`, ip: nextIp() })
  assert.equal(tracked.status, 200)
  assert.ok(Array.isArray(tracked.body.data.items))
  assert.equal(handleRequest({ url: '/api/v1/orders/missing', ip: nextIp() }).status, 400)
})

test('POST /api/v1/orders validates and creates trackable orders', () => {
  const rest = handleRequest({ url: '/api/v1/restaurants?status=active&limit=1', ip: nextIp() }).body.data[0]
  const cust = handleRequest({ url: '/api/v1/customers?limit=1', ip: nextIp() }).body.data[0]
  const menu = handleRequest({ url: `/api/v1/restaurants/${rest.id}/menu?available=true&limit=1`, ip: nextIp() }).body.data
  const item = menu[0]
  const base = {
    customer_id: cust.id,
    restaurant_id: rest.id,
    delivery_address: '12 Adeola Odeku Street, Victoria Island',
    items: [{ menu_item_id: item.id, quantity: 2 }],
  }
  const created = handleRequest({ method: 'POST', url: '/api/v1/orders', ip: nextIp(), body: JSON.stringify(base) })
  assert.equal(created.status, 201)
  assert.equal(created.body.data.status, 'pending')
  assert.equal(created.body.data.total_amount, Number(item.price) * 2)
  const tracked = handleRequest({ url: `/api/v1/orders/${created.body.data.id}`, ip: nextIp() })
  assert.equal(tracked.status, 200)
  assert.equal(tracked.body.data.id, created.body.data.id)
  assert.equal(handleRequest({ method: 'POST', url: '/api/v1/orders', ip: nextIp(), body: '{bad json' }).status, 400)
  assert.equal(handleRequest({ method: 'POST', url: '/api/v1/orders', ip: nextIp(), body: { ...base, delivery_address: '' } }).status, 400)
  assert.equal(handleRequest({ method: 'POST', url: '/api/v1/orders', ip: nextIp(), body: { ...base, customer_id: '00000000-0000-4000-8000-000000000000' } }).status, 404)
})

test('CORS allow-list, preflight and rate limiting', () => {
  assert.equal(handleRequest({ method: 'OPTIONS', url: '/api/v1/restaurants', ip: nextIp(), headers: { origin: ORIGIN } }).status, 204)
  const denied = handleRequest({ url: '/api/v1/restaurants', ip: nextIp(), headers: { origin: 'https://evil.example' } })
  assert.equal(denied.headers['Access-Control-Allow-Origin'], undefined)
  const ip = nextIp()
  for (let i = 0; i < 150; i++) handleRequest({ url: '/api/v1/restaurants?limit=1', ip })
  const limited = handleRequest({ url: '/api/v1/restaurants?limit=1', ip })
  assert.equal(limited.status, 429)
  assert.equal(limited.body.error.code, 'RATE_LIMITED')
  assert.ok(Number(limited.headers['Retry-After']) >= 1)
})
