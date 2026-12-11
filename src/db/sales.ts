import { activeBranchId, db } from './db'
import { chemCode } from './seedData'
import { getSettings, nextNumber } from './settings'
import { logActivity, userName } from './logs'
import { changeDue, computeTotals, paidAmount } from '../lib/cart'
import { money } from '../lib/money'
import type { Payment, PaymentMethod, Sale, SaleCorrection, SaleLine } from './types'

export class SaleError extends Error {}

/** "CHEM2 - SCL KAYOLE · Tel 0700…" for the open chemist, stamped on every bill. */
async function branchStamp(): Promise<string | undefined> {
  const b = await db.branches.get(activeBranchId)
  return b ? `${chemCode(b.number)} - ${b.name}${b.phone ? ` · Tel ${b.phone}` : ''}` : undefined
}

export interface CheckoutInput {
  lines: SaleLine[]
  discount: number
  payments: Payment[]
  customerId?: number
  userId: number
  shiftId?: number
  note?: string
  /** PATIENT INFORMATION typed on the OTC / service bill. */
  patient?: Pick<Sale, 'location' | 'patientName' | 'patientAge' | 'patientPhone'>
  /** A Service Request/Bill and its service number. */
  service?: { docLabel: string }
}

/**
 * Complete a sale atomically: write the sale, deduct stock, log stock movements and
 * post any on-account amount to the customer's balance.
 */
/**
 * Every medicine must sell at or above its Best Price (minPrice), after its
 * line discount and its share of the bill discount. Throws when one doesn't.
 */
export async function checkPriceFloor(lines: SaleLine[], billDiscount: number): Promise<void> {
  const net = (l: SaleLine) => Math.max(0, l.qty * l.unitPrice - l.discount)
  const gross = lines.reduce((s, l) => s + net(l), 0)
  for (const l of lines) {
    if (l.productId === undefined || l.qty <= 0) continue
    const p = await db.products.get(l.productId)
    if (!p?.minPrice) continue
    const share = gross > 0 ? (billDiscount * net(l)) / gross : 0
    const each = (net(l) - share) / l.qty
    if (each + 0.5 < p.minPrice)
      throw new SaleError(`${p.name} cannot be sold below its Best Price KES ${(p.minPrice / 100).toFixed(2)} (this bill sells it at ${(each / 100).toFixed(2)} each)`)
  }
}

export async function completeSale(input: CheckoutInput): Promise<Sale> {
  if (input.lines.length === 0) throw new SaleError('Cart is empty')
  await checkPriceFloor(input.lines, input.discount)
  const settings = await getSettings()
  const totals = computeTotals(input.lines, input.discount, settings.vatRate, settings.pricesIncludeVat)
  const paid = paidAmount(input.payments)
  if (paid < totals.total) throw new SaleError('Payment does not cover the total')

  const onAccount = input.payments.filter((p) => p.method === 'account').reduce((s, p) => s + p.amount, 0)
  if (onAccount > 0 && !input.customerId) throw new SaleError('Select a customer to sell on account')
  const branch = await branchStamp()
  // Bills and refunds count in the open shift's cash-up even when the screen didn't pass it.
  const shiftId = input.shiftId ?? (await db.shifts.filter((x) => !x.closedAt).last())?.id

  return db.transaction('rw', [db.sales, db.products, db.movements, db.customers, db.kv], async () => {
    if (onAccount > 0) {
      const customer = await db.customers.get(input.customerId!)
      if (!customer) throw new SaleError('Customer not found')
      if (customer.creditLimit > 0 && customer.balance + onAccount > customer.creditLimit) {
        throw new SaleError(`Credit limit exceeded for ${customer.name}`)
      }
      await db.customers.update(customer.id!, { balance: customer.balance + onAccount })
    }

    const now = Date.now()
    const receiptNo = await nextNumber('R')
    const sale: Sale = {
      receiptNo,
      createdAt: now,
      lines: input.lines.map((l) => ({ ...l })),
      subtotal: totals.subtotal,
      discount: totals.discount,
      tax: totals.tax,
      total: totals.total,
      payments: input.payments,
      change: changeDue(totals.total, input.payments),
      customerId: input.customerId,
      userId: input.userId,
      shiftId,
      status: 'completed',
      note: input.note,
      branch,
      ...input.patient,
      ...(input.service ? { serviceBill: true, docLabel: input.service.docLabel } : {}),
    }
    sale.id = await db.sales.add(sale)

    for (const line of input.lines) {
      if (!line.productId) continue
      const product = await db.products.get(line.productId)
      if (!product) continue
      if (product.archivedAt !== undefined) throw new SaleError(`${product.name} is in the recycle bin and cannot be sold`)
      if (!product.trackStock) continue
      await db.products.update(product.id!, { stock: product.stock - line.qty, updatedAt: now })
      await db.movements.add({
        productId: product.id!,
        change: -line.qty,
        reason: 'sale',
        reference: receiptNo,
        userId: input.userId,
        at: now,
      })
    }
    return sale
  }).then(async (sale) => {
    const methods = [...new Set(input.payments.map((p) => p.method))].join(', ')
    await logActivity('sale', `Sale ${sale.receiptNo}`, {
      detail: `${money(totals.total, settings.currency)} · ${methods}`,
      userId: input.userId,
      userName: await userName(input.userId),
    })
    return sale
  })
}

export interface RefundRequest {
  /** Quantity to refund per line index of the original sale. */
  qtyByLine: Record<number, number>
  restock: boolean
  method: Payment['method']
  userId: number
  shiftId?: number
  reason?: string
  patient?: Pick<Sale, 'location' | 'patientName' | 'patientAge' | 'patientPhone'>
}

/** Refund some or all lines of a sale. Creates a negative sale record for reporting. */
export async function refundSale(saleId: number, req: RefundRequest): Promise<Sale> {
  const settings = await getSettings()
  const branch = await branchStamp()
  // Bills and refunds count in the open shift's cash-up even when the screen didn't pass it.
  const shiftId = req.shiftId ?? (await db.shifts.filter((x) => !x.closedAt).last())?.id
  const refund = await db.transaction('rw', [db.sales, db.products, db.movements, db.customers, db.kv], async () => {
    const original = await db.sales.get(saleId)
    if (!original) throw new SaleError('Sale not found')
    if (original.refundOf) throw new SaleError('Cannot refund a refund')

    const refundLines: SaleLine[] = []
    const updatedLines = original.lines.map((l) => ({ ...l }))
    for (const [idxStr, qty] of Object.entries(req.qtyByLine)) {
      const idx = Number(idxStr)
      const line = updatedLines[idx]
      if (!line || qty <= 0) continue
      const available = line.qty - (line.refundedQty ?? 0)
      if (qty > available) throw new SaleError(`Only ${available} of ${line.name} can be refunded`)
      line.refundedQty = (line.refundedQty ?? 0) + qty
      // Pro-rate the line discount by refunded quantity.
      refundLines.push({ ...line, qty, discount: Math.round((line.discount * qty) / line.qty), refundedQty: undefined })
    }
    if (refundLines.length === 0) throw new SaleError('Nothing selected to refund')

    // Pro-rate the cart discount by the share of the original subtotal being refunded.
    const refundGross = refundLines.reduce((s, l) => s + l.qty * l.unitPrice - l.discount, 0)
    const cartDiscount = original.subtotal ? Math.round((original.discount * refundGross) / original.subtotal) : 0
    const totals = computeTotals(refundLines, cartDiscount, settings.vatRate, settings.pricesIncludeVat)

    const now = Date.now()
    const receiptNo = await nextNumber('RF')
    const refund: Sale = {
      receiptNo,
      createdAt: now,
      lines: refundLines.map((l) => ({ ...l, qty: -l.qty, discount: -l.discount })),
      subtotal: -totals.subtotal,
      discount: -totals.discount,
      tax: -totals.tax,
      total: -totals.total,
      payments: [{ method: req.method, amount: -totals.total }],
      change: 0,
      customerId: original.customerId,
      userId: req.userId,
      shiftId,
      status: 'completed',
      note: req.reason,
      refundOf: original.id,
      branch,
      ...req.patient,
    }
    refund.id = await db.sales.add(refund)

    const fullyRefunded = updatedLines.every((l) => (l.refundedQty ?? 0) >= l.qty)
    await db.sales.update(original.id!, {
      lines: updatedLines,
      status: fullyRefunded ? 'refunded' : 'partially_refunded',
    })

    if (req.method === 'account' && original.customerId) {
      const c = await db.customers.get(original.customerId)
      if (c) await db.customers.update(c.id!, { balance: c.balance - totals.total })
    }

    if (req.restock) {
      for (const line of refundLines) {
        if (!line.productId) continue
        const p = await db.products.get(line.productId)
        if (!p || !p.trackStock) continue
        await db.products.update(p.id!, { stock: p.stock + line.qty, updatedAt: now })
        await db.movements.add({ productId: p.id!, change: line.qty, reason: 'refund', reference: receiptNo, userId: req.userId, at: now })
      }
    }
    return refund
  })
  const original = refund.refundOf ? await db.sales.get(refund.refundOf) : undefined
  await logActivity('sale', `Refund ${refund.receiptNo}`, {
    detail: `${money(-refund.total, settings.currency)}${original ? ` of ${original.receiptNo}` : ''}`,
    userId: req.userId,
    userName: await userName(req.userId),
  })
  return refund
}

export interface SaleCorrectionLine {
  /** Index in the saved receipt. New lines omit this and start with no refunded quantity. */
  sourceIndex?: number
  line: SaleLine
}

export interface CorrectSaleRequest {
  lines: SaleCorrectionLine[]
  discount: number
  /** Return quantity reductions to stock. Increases always deduct stock. */
  restockReductions: boolean
  /** How the difference is settled. Account entries adjust the customer's balance. */
  settlementMethod: PaymentMethod
  userId: number
  reason: string
}

/**
 * Correct a saved receipt while keeping a before/after audit record. Quantity
 * differences update stock and money differences are posted to the chosen
 * tender or customer account in the same local transaction.
 */
export async function correctSale(saleId: number, req: CorrectSaleRequest): Promise<Sale> {
  const reason = req.reason.trim()
  if (!reason) throw new SaleError('Enter a reason for this correction')
  const settings = await getSettings()
  const editorName = await userName(req.userId)

  const corrected = await db.transaction(
    'rw',
    [db.sales, db.products, db.movements, db.customers],
    async () => {
      const original = await db.sales.get(saleId)
      if (!original) throw new SaleError('Sale not found')
      if (original.refundOf) throw new SaleError('Refund receipts cannot be edited')
      if (original.status === 'refunded' || original.status === 'voided') {
        throw new SaleError('A fully refunded or voided sale cannot be edited')
      }
      if (!Number.isFinite(req.discount) || req.discount < 0) throw new SaleError('Enter a valid receipt discount')

      const seen = new Set<number>()
      const nextLines: SaleLine[] = []
      for (const entry of req.lines) {
        const { line } = entry
        if (!line.name.trim()) throw new SaleError('Every sale line needs an item name')
        if (!Number.isFinite(line.qty) || line.qty <= 0) throw new SaleError(`Enter a quantity above zero for ${line.name}`)
        if (!Number.isFinite(line.unitPrice) || line.unitPrice < 0) throw new SaleError(`Enter a valid price for ${line.name}`)
        if (!Number.isFinite(line.discount) || line.discount < 0) throw new SaleError(`Enter a valid discount for ${line.name}`)
        if (line.discount > line.qty * line.unitPrice) throw new SaleError(`Discount cannot exceed the line total for ${line.name}`)

        if (entry.sourceIndex !== undefined) {
          const idx = entry.sourceIndex
          if (!Number.isInteger(idx) || idx < 0 || idx >= original.lines.length || seen.has(idx)) {
            throw new SaleError('The receipt lines changed. Reload the sale and try again')
          }
          seen.add(idx)
          const previous = original.lines[idx]
          const refundedQty = previous.refundedQty ?? 0
          if (line.qty < refundedQty) {
            throw new SaleError(`Quantity for ${previous.name} cannot be below the ${refundedQty} already refunded`)
          }
          nextLines.push({ ...line, name: line.name.trim(), refundedQty: refundedQty || undefined })
        } else {
          nextLines.push({ ...line, name: line.name.trim(), refundedQty: undefined })
        }
      }
      if (nextLines.length === 0) throw new SaleError('Keep at least one item, or use the full refund action')
      for (let i = 0; i < original.lines.length; i++) {
        if ((original.lines[i].refundedQty ?? 0) > 0 && !seen.has(i)) {
          throw new SaleError(`Keep ${original.lines[i].name}; it has already been partly refunded`)
        }
      }

      const oldQty = new Map<number, number>()
      const newQty = new Map<number, number>()
      for (const line of original.lines) {
        if (line.productId !== undefined) oldQty.set(line.productId, (oldQty.get(line.productId) ?? 0) + line.qty)
      }
      for (const line of nextLines) {
        if (line.productId !== undefined) newQty.set(line.productId, (newQty.get(line.productId) ?? 0) + line.qty)
      }

      const totals = computeTotals(nextLines, req.discount, settings.vatRate, settings.pricesIncludeVat)
      const amountDelta = totals.total - original.total
      if (amountDelta !== 0 && req.settlementMethod === 'account' && !original.customerId) {
        throw new SaleError('Select a customer before settling this correction to an account')
      }

      // Check all stock increases before writing anything, then apply each net
      // product difference once (receipts can contain a product on two lines).
      const stockChanges: { productId: number; change: number }[] = []
      const productIds = new Set([...oldQty.keys(), ...newQty.keys()])
      for (const productId of productIds) {
        const change = (newQty.get(productId) ?? 0) - (oldQty.get(productId) ?? 0)
        if (!change) continue
        const product = await db.products.get(productId)
        if (!product?.trackStock) continue
        if (change > 0 && product.stock < change) {
          throw new SaleError(`Only ${product.stock} ${product.name} in stock; this correction needs ${change}`)
        }
        stockChanges.push({ productId, change })
      }

      let payments = original.payments.map((payment) => ({ ...payment }))
      if (amountDelta !== 0) {
        payments = [...payments, { method: req.settlementMethod, amount: amountDelta }]
        if (req.settlementMethod === 'account' && original.customerId) {
          const customer = await db.customers.get(original.customerId)
          if (!customer) throw new SaleError('Customer not found')
          await db.customers.update(customer.id!, { balance: customer.balance + amountDelta })
        }
      }

      const now = Date.now()
      for (const { productId, change } of stockChanges) {
        const product = await db.products.get(productId)
        if (!product) continue
        await db.products.update(productId, { stock: product.stock - change, updatedAt: now })
        if (change > 0 || req.restockReductions) {
          await db.movements.add({
            productId,
            change: -change,
            reason: change > 0 ? 'sale' : 'refund',
            reference: original.receiptNo,
            note: `Admin correction: ${reason}`,
            userId: req.userId,
            at: now,
          })
        }
      }

      const correction: SaleCorrection = {
        at: now,
        userId: req.userId,
        userName: editorName,
        reason,
        previousTotal: original.total,
        correctedTotal: totals.total,
        amountDelta,
        settlementMethod: amountDelta ? req.settlementMethod : undefined,
        restocked: req.restockReductions,
        previousLines: original.lines.map((line) => ({ ...line })),
        correctedLines: nextLines.map((line) => ({ ...line })),
      }
      await db.sales.update(saleId, {
        lines: nextLines,
        subtotal: totals.subtotal,
        discount: totals.discount,
        tax: totals.tax,
        total: totals.total,
        payments,
        change: changeDue(totals.total, payments),
        corrections: [...(original.corrections ?? []), correction],
      })
      return (await db.sales.get(saleId))!
    },
  )

  await logActivity('sale', `Corrected sale ${corrected.receiptNo}`, {
    detail: `${reason} · ${money(corrected.total - (corrected.corrections?.at(-1)?.amountDelta ?? 0), settings.currency)} → ${money(corrected.total, settings.currency)}`,
    userId: req.userId,
    userName: editorName,
  })
  return corrected
}

export async function adjustStock(
  productId: number,
  change: number,
  reason: 'adjust' | 'damage' | 'count' | 'receive',
  userId?: number,
  note?: string,
  reference?: string,
): Promise<void> {
  await db.transaction('rw', db.products, db.movements, async () => {
    const p = await db.products.get(productId)
    if (!p) throw new SaleError('Product not found')
    await db.products.update(productId, { stock: p.stock + change, updatedAt: Date.now() })
    await db.movements.add({ productId, change, reason, note, reference, userId, at: Date.now() })
  })
}

/** Record a payment against a customer's account balance. */
export async function receiveAccountPayment(customerId: number, amount: number): Promise<void> {
  await db.transaction('rw', db.customers, async () => {
    const c = await db.customers.get(customerId)
    if (!c) throw new SaleError('Customer not found')
    await db.customers.update(customerId, { balance: c.balance - amount })
  })
}
