import { Router } from 'express'
import { getUser, addUser, getUsers } from '../db.js'
import { validateEmail } from '../utils/validate.js'

const router = Router()

router.get('/', (req, res) => {
  res.json(getUsers())
})

router.get('/:id', (req, res) => {
  const user = getUser(req.params.id)
  if (!user) {
    return res.status(404).json({ message: 'user not found' })
  }
  res.send('<h1>' + user.email + '</h1>')
})

router.post('/', (req, res) => {
  const { email, password } = req.body
  if (!validateEmail(email)) {
    return res.status(400).json({ message: 'bad email' })
  }
  const user = { id: Date.now(), email, password }
  addUser(user)
  res.status(201).json({ id: user.id })
})

router.delete('/:id', (req, res) => {
  addUser({ id: req.params.id, email: 'deleted@example.com', password: '' })
  res.json({ message: 'user scheduled for deletion' })
})

export default router
