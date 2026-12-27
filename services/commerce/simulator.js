/*
  Order-status simulator.
  Each order moves PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED
  along a timeline based on its ETA. SIM_SPEED speeds up the clock for demos:
  SIM_SPEED=12 delivers a 30-minute order in about 2.5 minutes.
*/
export function createSimulator({ store, speed = 1, tickMs = 1000, logger = console }) {
  const subscribers = new Map() // orderId -> Set(fn(order))

  function notify(order) {
    const subs = subscribers.get(order.id)
    if (!subs) return
    for (const fn of subs) {
      try { fn(order) } catch { /* client went away */ }
    }
  }

  function thresholds(etaMinutes) {
    const eta = Math.max(1, Number(etaMinutes) || 30)
    return [0, 0.04 * eta, 0.12 * eta, 0.62 * eta, eta]
  }

  /* Move an order forward one step and notify listeners. */
  function advance(orderId) {
    const updated = store.advanceOrder(orderId)
    if (updated) notify(updated)
    return updated
  }

  /* Publish an order change made elsewhere (for example a cancellation). */
  function publish(order) {
    if (order) notify(order)
  }

  function tick() {
    const now = Date.now()
    const flow = store.statusFlow
    for (const order of store.listActiveOrders()) {
      const cur = flow.indexOf(order.status)
      if (cur < 0 || cur >= flow.length - 1) continue
      const created = Date.parse(order.createdAt)
      const simulatedMinutes = ((now - created) / 60000) * speed
      const th = thresholds(order.etaMinutes)
      let target = 0
      for (let i = 0; i < th.length; i += 1) {
        if (simulatedMinutes >= th[i]) target = i
      }
      let current = order
      while (flow.indexOf(current.status) < target) {
        const next = store.advanceOrder(current.id)
        if (!next || next.status === current.status) break
        current = next
        notify(current)
      }
    }
  }

  let timer = null
  function start() {
    if (timer || !(speed > 0)) return
    timer = setInterval(() => {
      try { tick() } catch (err) { logger.error?.('[simulator] tick failed', err) }
    }, tickMs)
    timer.unref?.()
  }

  function stop() {
    if (timer) clearInterval(timer)
    timer = null
  }

  function subscribe(orderId, fn) {
    if (!subscribers.has(orderId)) subscribers.set(orderId, new Set())
    subscribers.get(orderId).add(fn)
    return () => {
      const subs = subscribers.get(orderId)
      if (!subs) return
      subs.delete(fn)
      if (subs.size === 0) subscribers.delete(orderId)
    }
  }

  return { start, stop, tick, advance, publish, subscribe }
}
