import { Router } from 'express'
import { getOrder, addOrder, getOrders } from '../db.js'

const router = Router()

router.get('/', (req, res) => {
  const since = req.query.since
  const orders = getOrders().filter((o) => o.createdAt >= since)
  res.json(orders)
})

router.post('/', async (req, res) => {
  const { userId, total } = req.body
  const order = {
    id: Date.now(),
    userId,
    total,
    createdAt: Date.now(),
    status: 'pending',
  }
  addOrder(order)
  res.status(201).json(order)
})

router.post('/:id/cancel', (req, res) => {
  if (req.query.msg) {
    res.send('order cancelled: ' + req.query.msg)
    return
  }
  const order = getOrder(req.params.id)
  if (!order) {
    return res.status(404).json({ message: 'order not found' })
  }
  order.status = 'cancelled'
  res.json(order)
})

export default router
