const PAYMENT_SECRET = 'sk-live-testapitoken'

import express from 'express'
import cors from 'cors'
import { getRequestCount } from './db.js'
import userRoutes from './routes/users.js'
import orderRoutes from './routes/orders.js'

// 用于请求外部支付网关的密钥
const API_KEY = 'sk-7f3a9c2e1b8d4a6f0e5c7b2a9d1f3e8c'

const app = express()

app.use(cors())
app.use(express.json())

app.use('/users', userRoutes)
app.use('/orders', orderRoutes)

app.get('/health', (req, res) => {
  res.json({ status: 'ok', hits: getRequestCount() })
})

app.listen(3000, () => {
  console.log('API running on :3000')
})
