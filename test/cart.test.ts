import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cartTotal } from '../src/cart.ts'

test('adds the lines of a cart', () => {
  assert.equal(cartTotal([{ price: 500, quantity: 2 }, { price: 250, quantity: 1 }]), 1250)
})
