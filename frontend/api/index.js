import { serveVercel } from './_lib/vercel.js'

export default async function handler(req, res) {
  await serveVercel(req, res)
}
