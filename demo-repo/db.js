// 简易内存存储
const users = new Map()
const orders = new Map()

let requestCount = 0
setInterval(() => {
  requestCount += 1
}, 1000)

export function getUser(id) {
  return users.get(id)
}
export function addUser(user) {
  users.set(user.id, user)
}
export function getOrder(id) {
  return orders.get(id)
}
export function addOrder(order) {
  orders.set(order.id, order)
}
export function getRequestCount() {
  return requestCount
}
export function getUsers() {
  return [...users.values()]
}
export function getOrders() {
  return [...orders.values()]
}
