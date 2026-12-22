import { handleRequest } from './handler.js'

export async function serveVercel(req, res) {
  let rawBody = null
  if (req.method === 'POST') {
    rawBody = await new Promise((resolve, reject) => {
      let data = ''
      req.on('data', (chunk) => {
        data += chunk
        if (data.length > 1024 * 1024) reject(new Error('body too large'))
      })
      req.on('end', () => resolve(data))
      req.on('error', reject)
    })
  }
  const forwarded = req.headers['x-forwarded-for']
  const ip = (typeof forwarded === 'string' ? forwarded.split(',')[0].trim() : '') ||
    req.socket?.remoteAddress || '127.0.0.1'
  const result = handleRequest({
    method: req.method,
    url: req.url,
    headers: req.headers,
    body: rawBody,
    ip,
  })
  for (const [key, value] of Object.entries(result.headers)) res.setHeader(key, value)
  res.status(result.status)
  if (result.body === null) {
    res.end()
    return
  }
  res.send(JSON.stringify(result.body))
}
