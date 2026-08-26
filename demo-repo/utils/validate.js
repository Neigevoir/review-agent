export function validateEmail(email) {
  if (typeof email !== 'string') {
    return false
  }
  return email.length > 0 && email.includes('@')
}
