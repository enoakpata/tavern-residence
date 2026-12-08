'use server'

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { isRoomAvailable, getChargeableAuthCode, ACTIVE_BOOKING_STATUSES } from '@/lib/bookings'
import { computePaymentStatus, resolveTotalAmount, isBookingLocked } from '@/lib/bookingStatus'
import { computeCreditBalance, grantGuestCredit } from '@/lib/guestCredits'
import { convertOnlinePaymentToCredit } from '@/lib/onlinePayments'
import { paymentMomentForDate, todayInLagos, hotelTodayInLagos } from '@/lib/dateUtils'
import { chargeAuthorization } from '@/lib/paystack'
import {
  sendEmail,
  buildGuestConfirmationEmail,
  buildCancellationNotificationEmail,
  buildChargeReceiptEmail,
  buildRoomChangeNotificationEmail,
} from '@/lib/email'
import type { Room, Booking, BookingPayment, BookingPaymentMethod } from '@/lib/types'
import { HOTEL_EMAIL } from '@/lib/siteConfig'
import { displayRoomName } from '@/lib/roomTypeContent'
import { stayTotal, earlyLateFee, bookingTotal, discountFor } from '@/lib/pricing'
import { getPromotions } from '@/lib/promotions'
import {
  recalculateBookingTotals,
  isMissingColumnError,
  fetchAdjustments,
  priceWithAdjustments,
  num,
} from '@/lib/bookingTotals'
import type { Promotion } from '@/lib/pricing'

type ActionResult = { success: true } | { success: false; error: string }

const LOCKED_ERROR = 'This booking is cancelled and can no longer be changed.'

// Only these two are offered in the Record Payment and New Booking forms
// now (point 2 of the payments follow-up) — the booking_payments CHECK
// constraint stays broader so historical rows (card/other, or a
// saved-card charge's 'card') keep displaying and nothing already
// written needs to change.
const RECORDABLE_METHODS: BookingPaymentMethod[] = ['pos', 'transfer']

/**
 * Nights between two ISO dates — duplicated from the same small helper
 * already repeated per-file elsewhere (BookingForm.tsx, etc.) rather than
 * a shared util, matching that existing convention.
 */
function nightsBetween(checkIn: string, checkOut: string): number {
  const ms = new Date(checkOut).getTime() - new Date(checkIn).getTime()
  return Math.max(1, Math.round(ms / (1000 * 60 * 60 * 24)))
}

const NON_CANCELLABLE_STATUSES = ['cancelled', 'checked_out', 'no_show']

/**
 * Fetches one booking's full detail (every field, plus its room) for the
 * "View" detail panel — shared by both the bookings table and the
 * notification dropdown, which only ever has a booking_id on hand, not a
 * full row already in memory. Uses the same bookingsQuery() the table and
 * Today's Check-ins/Check-outs pages already share, so this view can never
 * show a different shape of data than either of those.
 *
 * A server action's return value is serialized to the client like any
 * other prop — this strips the two actual card tokens
 * (card_authorization_code, the legacy payment_token) out of what's sent,
 * replacing them with derived booleans the UI actually needs
 * (has_card_on_file, card_chargeable). Anything that needs to charge the
 * card looks the token up itself, server-side, by booking id (see
 * chargeSavedCard above) — it never flows through this client-visible
 * object.
 *
 * Doesn't use the shared bookingsQuery()/BOOKINGS_WITH_ROOM_SELECT (which
 * selects every column via '*') — the admin UI no longer displays card
 * details or consent at all, so card_last4/card_brand/card_exp/
 * card_consent_at/card_email/card_consent_policy_version aren't selected
 * here in the first place, not just hidden client-side. card_reusable is
 * still selected (needed to compute card_chargeable below) but stripped
 * before returning, same as the two token fields.
 *
 * cancelled_at (supabase/migrations/20261015_add_cancelled_at_and_resync_payments.sql)
 * is requested but NOT assumed to exist — on a database where that
 * migration hasn't been run yet, selecting an unknown column fails the
 * whole query (Postgres 42703, "column does not exist"), which used to
 * surface here as "Couldn't load this booking" for every single booking,
 * not just cancelled ones. If that specific error comes back, this
 * retries once without cancelled_at so the rest of the detail view keeps
 * working; the "cancelled at" timestamp just won't show until the
 * migration is actually applied.
 */
const BOOKING_DETAIL_COLUMNS =
  'id, room_id, guest_name, guest_phone, guest_email, check_in, check_out, status, source, payment_status, charge_type, amount_charged, created_by, created_at, reminder_sent, special_requests, total_amount, amount_paid, payment_token, card_authorization_code, card_reusable, Rooms(room_number, name, room_type, price_per_night)'

// Columns added by migrations that may not have been run yet, grouped by
// the migration that adds them. fetchBookingDetailRow requests them all
// at once and, only if that hits a missing column, falls back to one
// group at a time — so a database that's run some migrations but not
// others still shows everything it does have.
const OPTIONAL_DETAIL_COLUMN_GROUPS = [
  ['cancelled_at'], // 20261015
  ['early_checkin_fee', 'late_checkout_fee'], // 20261028
  ['discount_amount', 'discount_percent', 'discount_reason'], // 20261030
  ['payment_option'], // 20261124
] as const

type OptionalDetailColumns = {
  cancelled_at: string | null
  early_checkin_fee: number | null
  late_checkout_fee: number | null
  discount_amount: number | null
  discount_percent: number | null
  discount_reason: string | null
  payment_option: 'pay_online' | 'pay_in_person'
}

const EMPTY_OPTIONAL_DETAIL: OptionalDetailColumns = {
  cancelled_at: null,
  early_checkin_fee: null,
  late_checkout_fee: null,
  discount_amount: null,
  discount_percent: null,
  discount_reason: null,
  payment_option: 'pay_in_person',
}

export type GetBookingDetailResult =
  | {
    status: 'ok'
    booking: NonNullable<Awaited<ReturnType<typeof fetchBookingDetailRow>>>
    // Active promotions, so the detail view's previews (edit dates,
    // early checkout) price exactly as the server will.
    promotions: Promotion[]
  }
  | { status: 'not_found' }
  | { status: 'error' }

async function fetchBookingDetailRow(bookingId: string) {
  const supabase = await createClient()

  const { data: baseData, error } = await supabase
    .from('Bookings')
    .select(BOOKING_DETAIL_COLUMNS)
    .eq('id', bookingId)
    .single()

  if (error) {
    console.error('getBookingDetail query failed:', {
      bookingId,
      message: error.message,
      code: error.code,
      details: error.details,
      hint: error.hint,
    })
    throw error
  }
  if (!baseData) return null

  const optional = await fetchOptionalDetailColumns(supabase, bookingId)
  const data = { ...baseData, ...optional }

  const { payment_token, card_authorization_code, card_reusable, ...safe } = data
  return {
    ...safe,
    has_card_on_file: Boolean(payment_token ?? card_authorization_code),
    card_chargeable: Boolean(payment_token ?? card_authorization_code) && card_reusable !== false,
  }
}

async function fetchOptionalDetailColumns(
  supabase: Awaited<ReturnType<typeof createClient>>,
  bookingId: string
): Promise<OptionalDetailColumns> {
  const all = OPTIONAL_DETAIL_COLUMN_GROUPS.flat().join(', ')
  const first = await supabase.from('Bookings').select(all).eq('id', bookingId).single()
  if (!first.error && first.data) {
    return { ...EMPTY_OPTIONAL_DETAIL, ...normalizeOptional(first.data as unknown as Record<string, unknown>) }
  }
  if (!isMissingColumnError(first.error)) return EMPTY_OPTIONAL_DETAIL

  let result = { ...EMPTY_OPTIONAL_DETAIL }
  for (const group of OPTIONAL_DETAIL_COLUMN_GROUPS) {
    const res = await supabase.from('Bookings').select(group.join(', ')).eq('id', bookingId).single()
    if (!res.error && res.data) {
      result = { ...result, ...normalizeOptional(res.data as unknown as Record<string, unknown>) }
    }
  }
  return result
}

function normalizeOptional(row: Record<string, unknown>): Partial<OptionalDetailColumns> {
  const out: Partial<OptionalDetailColumns> = {}
  if ('cancelled_at' in row) out.cancelled_at = (row.cancelled_at as string | null) ?? null
  for (const key of ['early_checkin_fee', 'late_checkout_fee', 'discount_amount', 'discount_percent'] as const) {
    if (key in row) out[key] = num(row[key])
  }
  if ('discount_reason' in row) out.discount_reason = (row.discount_reason as string | null) ?? null
  if ('payment_option' in row) out.payment_option = row.payment_option === 'pay_online' ? 'pay_online' : 'pay_in_person'
  return out
}

export async function getBookingDetail(bookingId: string): Promise<GetBookingDetailResult> {
  try {
    const booking = await fetchBookingDetailRow(bookingId)
    if (!booking) return { status: 'not_found' }
    const promotions = await getPromotions(await createClient())
    return { status: 'ok', booking, promotions }
  } catch {
    // Already logged with full detail inside fetchBookingDetailRow — this
    // catch only decides what the client sees (a generic failure, not
    // the raw Postgres error) and keeps a thrown query error from ever
    // reaching the client as an unhandled rejection.
    return { status: 'error' }
  }
}

export type CreateManualBookingResult =
  | { success: true }
  | { success: false; error: string; overpayment?: boolean }

/**
 * Manual booking entry — used for walk-ins and phone bookings. Unlike the
 * guest-facing form, there's no Paystack card verification here: a walk-in
 * pays at the front desk (POS or transfer), and a phone booking either pays by
 * transfer or the receptionist takes card details over a payment link
 * outside this system entirely.
 *
 * An amount paid at booking time is optional — if given, it's recorded as
 * the booking's first booking_payments row in the same operation. There's
 * no real multi-statement transaction available over PostgREST, so this
 * is a compensating rollback instead: if the ledger insert fails after
 * the booking insert already succeeded, the just-created booking is
 * deleted and a clean error returned, rather than leaving a booking on
 * file that claims a payment with no ledger row behind it.
 */
export async function createManualBooking(formData: FormData): Promise<CreateManualBookingResult> {
  const supabase = await createClient()

  const {
    data: { user },
  } = await supabase.auth.getUser()

  const roomId = formData.get('room_id') as string
  const guestName = formData.get('guest_name') as string
  const guestPhone = formData.get('guest_phone') as string
  const guestEmail = (formData.get('guest_email') as string) || null
  const checkIn = formData.get('check_in') as string
  const checkOut = formData.get('check_out') as string
  const source = formData.get('source') as 'walk_in' | 'phone'

  const amountPaidRaw = (formData.get('amount_paid') as string) || ''
  const amountPaid = amountPaidRaw ? Number(amountPaidRaw) : 0
  const paymentMethod = ((formData.get('payment_method') as string) || 'transfer') as BookingPaymentMethod
  const paymentDate = (formData.get('payment_date') as string) || todayInLagos()
  const allowOverpayment = formData.get('allow_overpayment') === 'true'
  const wantsEarlyCheckin = formData.get('early_checkin') === 'true'
  const wantsLateCheckout = formData.get('late_checkout') === 'true'

  if (!roomId || !guestName || !guestPhone || !checkIn || !checkOut || !source) {
    return { success: false, error: 'Please fill in all required fields.' }
  }
  if (checkOut <= checkIn) {
    return { success: false, error: 'Check-out must be after check-in.' }
  }
  // Earliest check-in is the current HOTEL night: between midnight and
  // 12:00 PM Lagos that's yesterday, so a 1 AM walk-in is booked for last
  // night (1 night, out at 12:00 PM today). See hotelTodayInLagos.
  if (checkIn < hotelTodayInLagos()) {
    return { success: false, error: 'Check-in can’t be before the current hotel night.' }
  }
  if (amountPaid < 0 || Number.isNaN(amountPaid)) {
    return { success: false, error: 'Amount paid cannot be negative.' }
  }
  if (amountPaid > 0 && !RECORDABLE_METHODS.includes(paymentMethod)) {
    return { success: false, error: 'Choose a valid payment method.' }
  }

  const available = await isRoomAvailable(roomId, checkIn, checkOut)
  if (!available) {
    return { success: false, error: 'This room is not available for those dates.' }
  }

  const { data: room } = await supabase
    .from('Rooms')
    .select('name, price_per_night')
    .eq('id', roomId)
    .single()
  // Early check-in / late check-out fees are fixed at the moment they're
  // added — a flat EARLY_LATE_FEE each (see pricing.ts).
  const earlyCheckinFee = wantsEarlyCheckin ? earlyLateFee(room) : null
  const lateCheckoutFee = wantsLateCheckout ? earlyLateFee(room) : null
  // Optional staff discount (amount or %, reason required) — see
  // setBookingDiscount below for the same rules on an existing booking.
  const discountInput = parseDiscountInput(
    formData.get('discount_type') as string | null,
    formData.get('discount_value') as string | null,
    formData.get('discount_reason') as string | null
  )
  if (!discountInput.ok) {
    return { success: false, error: discountInput.error }
  }
  const promos = await getPromotions(supabase)
  const roomTotal = room ? stayTotal(room, checkIn, checkOut, promos) : 0
  const discountFields = discountInput.discount
    ? {
      discount_amount: discountInput.discount.type === 'amount' ? discountInput.discount.value : null,
      discount_percent: discountInput.discount.type === 'percent' ? discountInput.discount.value : null,
    }
    : {}
  if (discountInput.discount?.type === 'amount' && discountInput.discount.value > roomTotal) {
    return { success: false, error: `The discount can't be more than the room total (₦${roomTotal.toLocaleString()}).` }
  }
  const { total: totalAmount, discount: discountAmount } = bookingTotal(roomTotal, {
    early_checkin_fee: earlyCheckinFee,
    late_checkout_fee: lateCheckoutFee,
    ...discountFields,
  })

  if (amountPaid > totalAmount && !allowOverpayment) {
    return {
      success: false,
      error: `This is more than the total (₦${totalAmount.toLocaleString()}).`,
      overpayment: true,
    }
  }

  // Generated up front (rather than left to the DB default) so it's
  // available below for the guest's "manage your booking" email link,
  // matching the same pattern the guest-facing booking flow already uses.
  const bookingId = crypto.randomUUID()
  const paymentStatus = computePaymentStatus(amountPaid, totalAmount)

  const { error } = await supabase.from('Bookings').insert({
    id: bookingId,
    room_id: roomId,
    guest_name: guestName,
    guest_phone: guestPhone,
    guest_email: guestEmail,
    check_in: checkIn,
    check_out: checkOut,
    status: 'confirmed', // staff-entered bookings are confirmed on the spot
    source,
    payment_method: paymentMethod,
    payment_status: paymentStatus,
    total_amount: totalAmount,
    amount_paid: amountPaid,
    created_by: user?.email ?? null,
    // Only sent when actually used, so a manual booking without either
    // still works on a database that hasn't had the fee-columns migration.
    ...(earlyCheckinFee != null ? { early_checkin_fee: earlyCheckinFee } : {}),
    ...(lateCheckoutFee != null ? { late_checkout_fee: lateCheckoutFee } : {}),
    ...(discountInput.discount
      ? {
        discount_amount: discountAmount,
        discount_percent: discountInput.discount.type === 'percent' ? discountInput.discount.value : null,
        discount_reason: discountInput.discount.reason,
      }
      : {}),
  })

  if (error) {
    console.error('Manual booking insert failed:', error)
    return { success: false, error: 'Something went wrong. Please try again.' }
  }

  if (amountPaid > 0) {
    // Same date-handling rule as recordPayment: the actual recorded
    // instant, not a UTC-midnight stand-in for the chosen calendar date.
    const { error: ledgerError } = await supabase.from('booking_payments').insert({
      booking_id: bookingId,
      amount: amountPaid,
      method: paymentMethod,
      type: 'payment',
      note: 'Collected at booking (manual entry)',
      recorded_by: user?.email ?? null,
      status: 'success',
      created_at: paymentMomentForDate(paymentDate),
    })
    if (ledgerError) {
      console.error('Manual booking ledger entry failed, rolling back booking:', ledgerError)
      await supabase.from('Bookings').delete().eq('id', bookingId)
      return {
        success: false,
        error: 'Something went wrong recording the payment. Please try again.',
      }
    }
  }

  // Booking is already recorded at this point — email is a nice-to-have on
  // top, so a failure here must never turn a successful booking into an
  // error response. Staff already know a booking came in (they just
  // created it), so only the guest gets emailed here.
  if (guestEmail) {
    try {
      const { data: roomData } = await supabase
        .from('Rooms')
        .select('name')
        .eq('id', roomId)
        .single()
      const roomName = displayRoomName(roomData?.name, 'your room')

      const guestEmailContent = buildGuestConfirmationEmail({
        guestName,
        roomName,
        checkIn,
        checkOut,
        bookingId,
      })
      await sendEmail({ to: guestEmail, ...guestEmailContent })
    } catch (emailError) {
      console.error('Booking confirmation email failed to send:', emailError)
    }
  }

  revalidatePath('/admin/bookings')
  revalidatePath('/admin/check-in/check-out')
  return { success: true }
}

/**
 * Lists every room annotated with whether it's free for the given date
 * range — used by the manual booking form so staff can see the full room
 * list (with unavailable ones greyed out) instead of a silently filtered
 * one. Reuses the same overlap check `createManualBooking` relies on as
 * its final safety net.
 */
export async function getAvailableRooms(
  checkIn: string,
  checkOut: string
): Promise<(Room & { available: boolean })[]> {
  const supabase = await createClient()
  const { data: rooms, error } = await supabase
    .from('Rooms')
    .select('*')
    .order('room_number', { ascending: true })

  if (error || !rooms) {
    console.error('Failed to fetch rooms:', error)
    return []
  }

  return Promise.all(
    (rooms as Room[]).map(async (room) => ({
      ...room,
      available: await isRoomAvailable(room.id, checkIn, checkOut),
    }))
  )
}

export type RecordPaymentResult =
  | { success: true }
  | { success: false; error: string; overpayment?: boolean }

/**
 * Appends a manual payment (POS or transfer) to a booking's ledger — the
 * primary way a stay gets marked paid now, replacing the old single
 * "Mark as paid" toggle. Works just as well for a partial payment (e.g. 2
 * weeks of a month-long stay) as a full one; payment_status is derived
 * from the ledger total afterward, never set directly here.
 */
export async function recordPayment(
  bookingId: string,
  input: {
    amount: number
    method: BookingPaymentMethod
    note: string
    date?: string
    // Set once the admin has seen the overpayment warning this function
    // returns on a first attempt and chosen to proceed anyway.
    allowOverpayment?: boolean
  }
): Promise<RecordPaymentResult> {
  if (!(input.amount > 0)) {
    return { success: false, error: 'Enter a payment amount greater than zero.' }
  }
  if (!RECORDABLE_METHODS.includes(input.method)) {
    return { success: false, error: 'Choose a valid payment method.' }
  }

  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()

  const { data: booking, error: fetchError } = await supabase
    .from('Bookings')
    .select('status, total_amount, amount_paid, check_in, check_out, Rooms(name, price_per_night)')
    .eq('id', bookingId)
    .single()

  if (fetchError || !booking) {
    return { success: false, error: 'Booking not found.' }
  }
  if (isBookingLocked(booking)) {
    return { success: false, error: LOCKED_ERROR }
  }

  const room = Array.isArray(booking.Rooms) ? booking.Rooms[0] : booking.Rooms
  const totalAmount = resolveTotalAmount(booking, room)
  const newAmountPaid = Number(booking.amount_paid) + input.amount
  if (newAmountPaid > totalAmount && !input.allowOverpayment) {
    const over = newAmountPaid - totalAmount
    return {
      success: false,
      error: `This exceeds the remaining balance by ₦${over.toLocaleString()}.`,
      overpayment: true,
    }
  }

  // The chosen calendar date (today or a past date, never future — see
  // DateRangePicker's allowPast/maxDate) maps to an actual stored instant
  // via paymentMomentForDate: "now" if today, otherwise midday Africa/
  // Lagos on that date — never midnight, which previously displayed as
  // 1:00 AM once read back in Lagos time.
  const { error } = await supabase.from('booking_payments').insert({
    booking_id: bookingId,
    amount: input.amount,
    method: input.method,
    type: 'payment',
    note: input.note || null,
    recorded_by: user?.email ?? null,
    status: 'success',
    ...(input.date ? { created_at: paymentMomentForDate(input.date) } : {}),
  })
  if (error) return { success: false, error: error.message }

  const totalsResult = await recalculateBookingTotals(supabase, bookingId)
  if (!totalsResult.success) return totalsResult

  revalidatePath('/admin/bookings')
  revalidatePath('/admin/check-in/check-out')
  return { success: true }
}

/**
 * Reverses a ledger entry without deleting it — inserts a new,
 * negative-amount row referencing the original, so the full history stays
 * intact (booking_payments has no update/delete RLS policy at all; this
 * is the only way to "undo" an entry). Only a successful entry can be
 * voided — a failed charge attempt has already affected nothing to
 * reverse.
 */
export async function voidPayment(
  bookingId: string,
  paymentId: string,
  note: string
): Promise<ActionResult> {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()

  const { data: booking, error: bookingFetchError } = await supabase
    .from('Bookings')
    .select('status')
    .eq('id', bookingId)
    .single()

  if (bookingFetchError || !booking) {
    return { success: false, error: 'Booking not found.' }
  }
  if (isBookingLocked(booking)) {
    return { success: false, error: LOCKED_ERROR }
  }

  const { data: original, error: fetchError } = await supabase
    .from('booking_payments')
    .select('*')
    .eq('id', paymentId)
    .eq('booking_id', bookingId)
    .single()

  if (fetchError || !original) {
    return { success: false, error: 'Payment not found.' }
  }
  if (original.status !== 'success') {
    return { success: false, error: 'Only a successful payment can be voided.' }
  }

  const { error } = await supabase.from('booking_payments').insert({
    booking_id: bookingId,
    amount: -Number(original.amount),
    method: original.method,
    type: 'refund',
    reference: original.id,
    note:
      note ||
      `Void of ${original.type.replace('_', ' ')} from ${new Date(original.created_at).toLocaleDateString()}`,
    recorded_by: user?.email ?? null,
    status: 'success',
  })
  if (error) return { success: false, error: error.message }

  const totalsResult = await recalculateBookingTotals(supabase, bookingId)
  if (!totalsResult.success) return totalsResult

  revalidatePath('/admin/bookings')
  revalidatePath('/admin/check-in/check-out')
  return { success: true }
}

// A credit GRANT that came out of this booking (cancelled / no-show Pay
// online booking, or a "hold as credit" disposition) — shown in the
// Payments history so Paid vs. where-the-money-went balances.
export type BookingCreditGrant = { id: string; amount: number; note: string | null; created_at: string }

export type GetBookingPaymentsResult = {
  payments: BookingPayment[]
  credits: BookingCreditGrant[]
  failed: boolean
}

/**
 * Most-recent-first payment history for a booking's Payments section.
 * Returns `failed: true` on a real query error (distinct from a booking
 * that genuinely has no payments yet) — PaymentsSection.tsx shows a
 * "Couldn't load payments" note in that case rather than silently
 * reading as "No payments recorded yet", and the rest of the booking
 * detail view still renders regardless, since this never throws.
 */
export async function getBookingPayments(bookingId: string): Promise<GetBookingPaymentsResult> {
  const supabase = await createClient()
  const { data, error } = await supabase
    .from('booking_payments')
    .select('*')
    .eq('booking_id', bookingId)
    .order('created_at', { ascending: false })

  if (error) {
    console.error('getBookingPayments failed:', {
      bookingId,
      message: error.message,
      code: error.code,
      details: error.details,
      hint: error.hint,
    })
    return { payments: [], credits: [], failed: true }
  }

  const { data: creditRows } = await supabase
    .from('guest_credits')
    .select('id, amount, note, created_at')
    .eq('source_booking_id', bookingId)
    .gt('amount', 0)
    .order('created_at', { ascending: false })

  return {
    payments: (data ?? []) as BookingPayment[],
    credits: (creditRows ?? []).map((c) => ({
      id: c.id as string,
      amount: Number(c.amount),
      note: (c.note as string | null) ?? null,
      created_at: c.created_at as string,
    })),
    failed: false,
  }
}

export type ChargeSavedCardReason = 'cancellation_fee' | 'no_show' | 'other'

const CHARGE_REASON_LABELS: Record<ChargeSavedCardReason, string> = {
  cancellation_fee: 'Cancellation fee',
  no_show: 'No-show fee',
  other: 'Other charge',
}

/**
 * Charges the card verified and held at booking time — for a
 * cancellation, no-show, or other fee only, never for the stay itself
 * (that's paid manually and tracked via recordPayment). Looks up the
 * authorization code and guest email SERVER-SIDE by booking id — the
 * client only ever supplies bookingId/amount/reason/note, never the card
 * token itself, so it can't appear in a client bundle or a server
 * action's request payload. Never retried automatically: a failure is
 * recorded (status 'failed', balance untouched) and returned to the
 * admin to decide what to do next.
 */
export async function chargeSavedCard(
  bookingId: string,
  amountNaira: number,
  reason: ChargeSavedCardReason,
  note: string
): Promise<ActionResult> {
  if (!(amountNaira > 0)) {
    return { success: false, error: 'Enter an amount greater than zero.' }
  }

  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()

  const { data: booking, error: fetchError } = await supabase
    .from('Bookings')
    .select('card_authorization_code, payment_token, card_reusable, card_email, guest_email, guest_name, card_last4')
    .eq('id', bookingId)
    .single()

  if (fetchError || !booking) {
    return { success: false, error: 'Booking not found.' }
  }

  // card_reusable is only ever explicitly false for a card we know for
  // certain can't be charged again; null/undefined covers bookings made
  // before this field existed, where the legacy payment_token may still
  // be perfectly chargeable — only a confirmed-false blocks the attempt.
  const authCode = getChargeableAuthCode(booking)
  if (!authCode || booking.card_reusable === false) {
    return { success: false, error: 'No chargeable card on file for this booking.' }
  }
  const email = booking.card_email ?? booking.guest_email
  if (!email) {
    return { success: false, error: 'No email on file to run this charge.' }
  }

  const reasonLabel = CHARGE_REASON_LABELS[reason]
  const fullNote = note ? `${reasonLabel}: ${note}` : reasonLabel

  const result = await chargeAuthorization(authCode, amountNaira, email)

  // booking_payments.type only has 3 values (payment/cancellation_fee/
  // refund) — a no-show or "other" charge is still recorded as
  // cancellation_fee (the only non-payment charge type), with the real
  // reason kept in the note text instead.
  const { error: ledgerError } = await supabase.from('booking_payments').insert({
    booking_id: bookingId,
    amount: amountNaira,
    method: 'card',
    type: 'cancellation_fee',
    reference: result.success ? result.reference : null,
    note: fullNote,
    recorded_by: user?.email ?? null,
    status: result.success ? 'success' : 'failed',
  })
  if (ledgerError) {
    console.error('Charge ledger entry failed:', ledgerError)
  }

  if (!result.success) {
    return { success: false, error: result.error ?? 'Charge failed.' }
  }

  const totalsResult = await recalculateBookingTotals(supabase, bookingId)
  if (!totalsResult.success) return totalsResult

  // Best-effort receipt — an email failure must never undo or hide an
  // already-successful charge.
  try {
    await sendEmail({
      to: email,
      ...buildChargeReceiptEmail({
        guestName: booking.guest_name,
        amount: amountNaira,
        reasonLabel,
        cardLast4: booking.card_last4 ?? '',
      }),
    })
  } catch (emailError) {
    console.error('Charge receipt email failed to send:', emailError)
  }

  revalidatePath('/admin/bookings')
  revalidatePath('/admin/check-in/check-out')
  return { success: true }
}

/**
 * Plain status update — confirming, checking a guest in/out, or cancelling.
 * No payment logic involved, just moves the booking through its lifecycle.
 */
export async function updateBookingStatus(
  bookingId: string,
  status: string
): Promise<ActionResult> {
  const supabase = await createClient()

  const { data: booking, error: fetchError } = await supabase
    .from('Bookings')
    .select('status')
    .eq('id', bookingId)
    .single()

  if (fetchError || !booking) {
    return { success: false, error: 'Booking not found.' }
  }
  if (isBookingLocked(booking)) {
    return { success: false, error: LOCKED_ERROR }
  }

  // No-show has money rules of its own (Pay online → credit).
  if (status === 'no_show') return markNoShow(bookingId)

  const { error } = await supabase
    .from('Bookings')
    .update({ status })
    .eq('id', bookingId)

  if (error) return { success: false, error: error.message }
  revalidatePath('/admin/bookings')
  revalidatePath('/admin/check-in/check-out')
  return { success: true }
}

export type MarkNoShowResult =
  | { success: true; creditAmount: number; creditError?: string }
  | { success: false; error: string }

/**
 * Marks a confirmed booking whose guest never arrived as a no-show.
 *
 * Pay online: everything paid becomes guest credit (never refunded, no
 * fee) — convertOnlinePaymentToCredit. Pay in person: just the status
 * change, as before; any no-show fee is still a separate, manual
 * "Charge saved card".
 *
 * The status change is a conditional update (only from 'confirmed'), so a
 * double-click can't grant the credit twice.
 */
export async function markNoShow(bookingId: string): Promise<MarkNoShowResult> {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()

  const { data: claimed, error } = await supabase
    .from('Bookings')
    .update({ status: 'no_show' })
    .eq('id', bookingId)
    .eq('status', 'confirmed')
    .select('id, guest_name, guest_email, guest_phone, check_in, check_out, amount_paid, payment_option')
    .maybeSingle()

  if (error) return { success: false, error: 'Something went wrong. Please try again.' }
  if (!claimed) {
    return { success: false, error: 'Only a confirmed booking (guest not yet checked in) can be marked as a no-show.' }
  }

  let creditAmount = 0
  let creditError: string | undefined
  if (claimed.payment_option === 'pay_online' && Number(claimed.amount_paid ?? 0) > 0) {
    const credit = await convertOnlinePaymentToCredit(supabase, claimed, 'no_show', user?.email ?? null)
    creditAmount = credit.amount
    if (!credit.success) {
      creditError = `Marked as no-show, but saving the ₦${credit.amount.toLocaleString()} paid online as guest credit failed: ${credit.error}. The guest is still owed this as credit — handle it manually.`
    }
  }

  revalidatePath('/admin/bookings')
  revalidatePath('/admin/check-in/check-out')
  revalidatePath('/admin/calendar')
  return { success: true, creditAmount, creditError }
}

/**
 * Edits an existing booking's stay dates. A 'confirmed' booking (guest
 * hasn't arrived yet) can have both dates changed; a 'checked_in' one can
 * only have its check-out moved, since check-in already happened and no
 * longer reflects a future action — enforced here too, not just hidden
 * from the form, in case the client sends a stale check-in.
 *
 * Doesn't touch payment in any way: staff collect any payment difference
 * entirely outside the system (POS, transfer), the same way a
 * walk-in pays today. The only guard is availability, checked against
 * every OTHER booking for the room — this booking's own current dates are
 * excluded via isRoomAvailable's excludeBookingId, so it never conflicts
 * with itself.
 */
export async function editBookingDates(
  bookingId: string,
  newCheckIn: string,
  newCheckOut: string
): Promise<ActionResult> {
  const supabase = await createClient()
  const { data: booking, error: fetchError } = await supabase
    .from('Bookings')
    .select('room_id, check_in, check_out, status, Rooms (name, price_per_night)')
    .eq('id', bookingId)
    .single()

  if (fetchError || !booking) {
    return { success: false, error: 'Booking not found.' }
  }
  if (isBookingLocked(booking)) {
    return { success: false, error: LOCKED_ERROR }
  }

  if (!['confirmed', 'checked_in'].includes(booking.status)) {
    return {
      success: false,
      error: 'Only a confirmed or currently checked-in booking can have its dates edited.',
    }
  }

  if (booking.status === 'checked_in' && newCheckIn !== booking.check_in) {
    return { success: false, error: "Check-in can't be changed once a guest has checked in." }
  }

  if (newCheckOut <= newCheckIn) {
    return { success: false, error: 'Check-out must be after check-in.' }
  }

  // Moving check-in (confirmed bookings only) can't go before the current
  // hotel night — yesterday's date is still fine before 12:00 PM Lagos.
  // An unchanged check-in is never re-validated, so a stay already under
  // way can still have its check-out edited.
  if (newCheckIn !== booking.check_in && newCheckIn < hotelTodayInLagos()) {
    return { success: false, error: 'Check-in can’t be moved before the current hotel night.' }
  }

  const available = await isRoomAvailable(booking.room_id, newCheckIn, newCheckOut, bookingId)
  if (!available) {
    return {
      success: false,
      error: 'This room is already booked for part of that range. Choose different dates.',
    }
  }

  const room = Array.isArray(booking.Rooms) ? booking.Rooms[0] : booking.Rooms
  if (!room) return { success: false, error: 'Room not found for this booking.' }

  // Same pricing as changeBookingRoom: promo-aware night-by-night total,
  // plus any early check-in / late check-out fees, minus any discount.
  const promos = await getPromotions(supabase)
  const adjustments = await fetchAdjustments(supabase, bookingId)
  const { total: newTotal, discountUpdate } = priceWithAdjustments(
    stayTotal(room, newCheckIn, newCheckOut, promos),
    adjustments
  )

  const { error } = await supabase
    .from('Bookings')
    .update({ check_in: newCheckIn, check_out: newCheckOut, total_amount: newTotal, ...discountUpdate })
    .eq('id', bookingId)

  if (error) return { success: false, error: 'Something went wrong. Please try again.' }

  // Re-derive amount_paid / payment_status from the ledger against the new
  // total — e.g. an extended stay that was paid in full becomes 'partial'.
  const totalsResult = await recalculateBookingTotals(supabase, bookingId)
  if (!totalsResult.success) return totalsResult

  revalidatePath('/admin/bookings')
  revalidatePath('/admin/check-in/check-out')
  revalidatePath('/admin/calendar')
  return { success: true }
}

/**
 * Fetches the date ranges that currently block a booking's room — the
 * same "pending"/"confirmed"/"checked_in" statuses isRoomAvailable()
 * treats as blocking — so the "Edit dates" calendar can grey out
 * already-booked dates up front, the same way the guest-facing room page
 * already does. Excludes the booking being edited itself, the same
 * exclusion isRoomAvailable() applies via its excludeBookingId parameter,
 * so a booking's own current stay never shows as blocked on its own edit
 * calendar.
 */
export async function getRoomBlockedRangesForEdit(
  bookingId: string
): Promise<{ checkIn: string; checkOut: string }[]> {
  const supabase = await createClient()
  const { data: booking, error: fetchError } = await supabase
    .from('Bookings')
    .select('room_id')
    .eq('id', bookingId)
    .single()

  if (fetchError || !booking) return []

  const { data, error } = await supabase
    .from('Bookings')
    .select('check_in, check_out')
    .eq('room_id', booking.room_id)
    .in('status', ACTIVE_BOOKING_STATUSES)
    .neq('id', bookingId)

  if (error || !data) return []

  return data.map((b) => ({ checkIn: b.check_in as string, checkOut: b.check_out as string }))
}

const CANCELLABLE_STATUSES = ['pending', 'confirmed']

export type CancelBookingResult =
  | {
    success: true
    feeCharged: boolean
    feeAmount: number
    chargeError?: string
    // Set only on the "already paid" path (amount_paid > 0) — tells the
    // UI which disposition was actually applied, so it can show the
    // right confirmation wording without re-deriving it.
    moneyDisposition?: MoneyDisposition
  }
  | { success: false; error: string }

/**
 * Staff-initiated cancellation from the admin dashboard — mirrors the
 * guest-facing cancelBooking action (src/app/(site)/booking/[id]/actions.ts)
 * but runs under the authenticated admin session instead of the
 * service-role client, and revalidates the admin bookings page instead of
 * the guest's manage-booking page.
 *
 * Two mutually exclusive paths, chosen by whether anything has actually
 * been paid (booking.amount_paid > 0) — not by what the caller passes:
 *  - Nothing paid: the normal fee-to-card flow. Never charges
 *    automatically — `feeAmount` is an explicit figure the admin confirms
 *    in the UI (BookingActions.tsx pre-fills it from the cancellation
 *    policy's suggested fee but lets the admin edit or zero it out before
 *    confirming). 0 (or any booking with no chargeable card on file,
 *    regardless of what's passed) cancels without a charge.
 *  - Already paid: feeAmount is ignored and the card is never charged —
 *    charging a cancellation/no-show fee on top of money already in hand
 *    doesn't make sense. Instead `moneyDisposition` (required in this
 *    case; BookingActions.tsx's dialog won't let the admin confirm
 *    without choosing one) decides what happens to the amount_paid:
 *    hold it as credit, refund it, or keep it — see
 *    applyMoneyDispositionForAmount below, shared with earlyCheckout.
 *
 * Idempotency: the cancellation itself is CLAIMED atomically (a single
 * UPDATE ... WHERE status IN (cancellable)) before any charge or money
 * disposition is attempted — Postgres only lets one such UPDATE match a
 * given row at a time, so a double-click or a retried request that races
 * this function a second time finds the row no longer matches that WHERE
 * clause and is refused here, before it could ever charge the fee (or
 * apply the disposition) twice. A plain read-then-write (check status,
 * then separately update it later) would leave a real race window
 * between the two concurrent requests' reads.
 */
export async function cancelBookingByStaff(
  bookingId: string,
  feeAmount: number,
  moneyDisposition?: { disposition: MoneyDisposition; refundMethod?: 'transfer' | 'pos'; note?: string }
): Promise<CancelBookingResult> {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()

  const { data: booking, error: fetchError } = await supabase
    .from('Bookings')
    .select('*, Rooms(price_per_night, room_number, name)')
    .eq('id', bookingId)
    .single()

  if (fetchError || !booking) {
    return { success: false, error: 'Booking not found.' }
  }
  if (isBookingLocked(booking) || NON_CANCELLABLE_STATUSES.includes(booking.status)) {
    return { success: false, error: 'This booking can no longer be cancelled.' }
  }

  let { data: claimed, error: claimError } = await supabase
    .from('Bookings')
    .update({ status: 'cancelled', cancelled_at: new Date().toISOString() })
    .eq('id', bookingId)
    .in('status', CANCELLABLE_STATUSES)
    .select('id')
    .maybeSingle()

  // cancelled_at may not exist yet on this database (see
  // getBookingDetail's own comment on the same migration) — retry the
  // SAME atomic, conditional update without it rather than failing the
  // whole cancellation. The "cancelled at" timestamp just won't be
  // recorded until the migration actually runs.
  if (isMissingColumnError(claimError)) {
    const retry = await supabase
      .from('Bookings')
      .update({ status: 'cancelled' })
      .eq('id', bookingId)
      .in('status', CANCELLABLE_STATUSES)
      .select('id')
      .maybeSingle()
    claimed = retry.data
    claimError = retry.error
  }

  if (claimError) {
    console.error('cancelBookingByStaff claim update failed:', {
      bookingId,
      message: claimError.message,
      code: claimError.code,
      details: claimError.details,
      hint: claimError.hint,
    })
    return { success: false, error: 'Something went wrong. Please try again.' }
  }
  if (!claimed) {
    return {
      success: false,
      error: 'This booking was already cancelled by another request — refresh to see its current state.',
    }
  }

  // Already paid: a cancellation fee doesn't apply on top of money
  // already collected — skip straight to deciding what happens to it,
  // and never touch the saved card.
  const amountPaid = Number(booking.amount_paid ?? 0)

  // Pay online: we never refund a cancellation and never charge a fee —
  // everything paid becomes guest credit, whatever the dialog sent.
  if (amountPaid > 0 && booking.payment_option === 'pay_online') {
    const credit = await convertOnlinePaymentToCredit(supabase, booking, 'cancelled', user?.email ?? null)
    await notifyCancellationByEmail(booking, false, 0)
    revalidatePath('/admin/bookings')
    revalidatePath('/admin/check-in/check-out')
    if (!credit.success) {
      return {
        success: true,
        feeCharged: false,
        feeAmount: 0,
        chargeError: `Booking cancelled, but saving the ₦${amountPaid.toLocaleString()} paid online as guest credit failed: ${credit.error}. The guest is still owed this as credit — handle it manually.`,
      }
    }
    return { success: true, feeCharged: false, feeAmount: 0, moneyDisposition: 'hold_credit' }
  }

  if (amountPaid > 0) {
    const disposition = moneyDisposition?.disposition ?? 'keep'
    if (disposition !== 'keep') {
      const result = await applyMoneyDispositionForAmount(supabase, {
        bookingId,
        amount: amountPaid,
        disposition,
        refundMethod: moneyDisposition?.refundMethod,
        note: moneyDisposition?.note || 'Cancellation of a paid booking',
        guestEmail: booking.guest_email,
        guestPhone: booking.guest_phone,
        performedBy: user?.email ?? null,
      })
      if (!result.success) {
        // The cancellation itself already happened — surface the
        // disposition failure as a chargeError-style note rather than a
        // hard failure, same pattern as a declined card charge below.
        await notifyCancellationByEmail(booking, false, 0)
        revalidatePath('/admin/bookings')
        revalidatePath('/admin/check-in/check-out')
        return {
          success: true,
          feeCharged: false,
          feeAmount: 0,
          chargeError: `Booking cancelled, but recording what happens to the ₦${amountPaid.toLocaleString()} already paid failed: ${result.error}. Handle it manually.`,
        }
      }
    }
    await supabase.from('booking_audit_log').insert({
      booking_id: bookingId,
      event_type: 'cancellation_money',
      reason: moneyDisposition?.note || null,
      details: { amount: amountPaid, disposition },
      performed_by: user?.email ?? null,
    })
    await notifyCancellationByEmail(booking, false, 0)
    revalidatePath('/admin/bookings')
    revalidatePath('/admin/check-in/check-out')
    return { success: true, feeCharged: false, feeAmount: 0, moneyDisposition: disposition }
  }

  const hasCardOnFile = Boolean(getChargeableAuthCode(booking)) && booking.card_reusable !== false

  if (!(feeAmount > 0) || !hasCardOnFile) {
    await notifyCancellationByEmail(booking, false, 0)
    revalidatePath('/admin/bookings')
    revalidatePath('/admin/check-in/check-out')
    return { success: true, feeCharged: false, feeAmount: 0 }
  }

  // The cancellation is already committed by this point — a declined
  // card below doesn't (and can't) un-cancel the booking, it only means
  // the fee wasn't collected. chargeSavedCard still records the failed
  // attempt in the ledger (status 'failed', balance untouched); staff
  // can log it manually via Record Payment if the guest pays another way
  // — there's no separate "retry the card charge" action any more.
  const chargeResult = await chargeSavedCard(
    bookingId,
    feeAmount,
    'cancellation_fee',
    'Staff cancellation'
  )

  await notifyCancellationByEmail(booking, chargeResult.success, chargeResult.success ? feeAmount : 0)

  revalidatePath('/admin/bookings')
  revalidatePath('/admin/check-in/check-out')

  if (!chargeResult.success) {
    return {
      success: true,
      feeCharged: false,
      feeAmount: 0,
      chargeError: `Booking cancelled, but the card was declined: ${chargeResult.error}. Record the fee manually if the guest pays another way.`,
    }
  }

  return { success: true, feeCharged: true, feeAmount }
}

/**
 * Emails the hotel when staff cancel a booking — no in-app notification
 * row here, since staff already know they just did it (those are only
 * created for guest-initiated cancellations). Best-effort: never blocks
 * the cancellation, which has already succeeded by the time this runs.
 */
async function notifyCancellationByEmail(
  booking: {
    guest_name: string
    check_in: string
    check_out: string
    Rooms?: { room_number: string; name: string } | null
  },
  feeCharged: boolean,
  feeAmount: number
) {
  try {
    await sendEmail({
      to: HOTEL_EMAIL,
      ...buildCancellationNotificationEmail({
        guestName: booking.guest_name,
        roomNumber: booking.Rooms?.room_number ?? '',
        roomName: displayRoomName(booking.Rooms?.name, 'the room'),
        checkIn: booking.check_in,
        checkOut: booking.check_out,
        feeCharged,
        feeAmount,
      }),
    })
  } catch (emailError) {
    console.error('Cancellation notification email failed to send:', emailError)
  }
}

// =====================================================================
// SHARED: what happens to money already in hand — used by both
// cancelBookingByStaff (cancelling a paid booking) and earlyCheckout
// (an overpayment from shortening a stay). One function, one set of
// rules, so the two flows can never drift apart. See
// supabase/migrations/20261016_room_change_early_checkout_credit.sql.
// =====================================================================

export type MoneyDisposition = 'hold_credit' | 'refund' | 'keep'

/**
 * - hold_credit: grants the guest a credit (guest_credits, a positive
 *   row — currently never expires, see grantGuestCredit) they can later have
 *   applied to a future booking (see applyGuestCredit below).
 * - refund: records a negative booking_payments row (type 'refund',
 *   method transfer/pos — the admin physically pays it back outside
 *   this system; this just logs that they did).
 * - keep: no ledger row at all — the money simply stays with the hotel.
 *   Callers skip invoking this entirely for 'keep' (nothing to do), but
 *   it's handled here too for completeness/symmetry.
 */
async function applyMoneyDispositionForAmount(
  supabase: Awaited<ReturnType<typeof createClient>>,
  args: {
    bookingId: string
    amount: number
    disposition: MoneyDisposition
    refundMethod?: 'transfer' | 'pos'
    note: string
    guestEmail: string | null
    guestPhone: string | null
    performedBy: string | null
  }
): Promise<ActionResult> {
  if (!(args.amount > 0)) return { success: true }

  if (args.disposition === 'hold_credit') {
    return grantGuestCredit(supabase, {
      bookingId: args.bookingId,
      amount: args.amount,
      guestEmail: args.guestEmail,
      guestPhone: args.guestPhone,
      note: args.note,
      performedBy: args.performedBy,
      today: todayInLagos(),
    })
  }

  if (args.disposition === 'refund') {
    const { error } = await supabase.from('booking_payments').insert({
      booking_id: args.bookingId,
      amount: -args.amount,
      method: args.refundMethod ?? 'transfer',
      type: 'refund',
      note: args.note,
      recorded_by: args.performedBy,
      status: 'success',
    })
    if (error) return { success: false, error: error.message }
    const totalsResult = await recalculateBookingTotals(supabase, args.bookingId)
    if (!totalsResult.success) return totalsResult
    return { success: true }
  }

  // 'keep' — nothing to write.
  return { success: true }
}

// =====================================================================
// SECTION 6: change the physical room on a booking (special requests,
// guest-requested upgrades, maintenance moves, etc). Admin-only — the
// room list here includes room numbers, unlike every guest-facing room
// picker in this codebase.
// =====================================================================

const ROOM_CHANGE_LOCKED_STATUSES = ['cancelled', 'checked_out']

export type RoomChangeOption = {
  id: string
  roomNumber: string
  typeName: string
  pricePerNight: number
  // What this booking's total would become in this room — its own dates,
  // priced night by night (promo nights included), plus any early
  // check-in / late check-out fees already on the booking. Computed here
  // so the dialog's preview is exactly what changeBookingRoom will store.
  totalForBooking: number
  isCurrent: boolean
  isFree: boolean
}

export type GetRoomOptionsResult =
  | { success: true; options: RoomChangeOption[]; currentTotal: number }
  | { success: false; error: string }

/**
 * Every physical room, each flagged with whether it's free for this
 * booking's own dates (the current room always counts as free for
 * itself — isRoomAvailable's excludeBookingId param). Used to populate
 * the "Change room" dialog's room list.
 */
export async function getRoomOptionsForChange(bookingId: string): Promise<GetRoomOptionsResult> {
  const supabase = await createClient()

  const { data: booking, error: bookingError } = await supabase
    .from('Bookings')
    .select('room_id, check_in, check_out, total_amount')
    .eq('id', bookingId)
    .single()

  if (bookingError || !booking) {
    return { success: false, error: 'Booking not found.' }
  }

  const { data: rooms, error: roomsError } = await supabase
    .from('Rooms')
    .select('id, room_number, name, price_per_night')
    .order('room_number', { ascending: true })

  if (roomsError) {
    return { success: false, error: roomsError.message }
  }

  const promos = await getPromotions(supabase)
  const adjustments = await fetchAdjustments(supabase, bookingId)

  const options = await Promise.all(
    (rooms ?? []).map(async (room) => ({
      id: room.id as string,
      roomNumber: room.room_number as string,
      typeName: displayRoomName(room.name as string),
      pricePerNight: room.price_per_night as number,
      totalForBooking: priceWithAdjustments(
        stayTotal(
          { name: room.name as string, price_per_night: room.price_per_night as number },
          booking.check_in,
          booking.check_out,
          promos
        ),
        adjustments
      ).total,
      isCurrent: room.id === booking.room_id,
      isFree:
        room.id === booking.room_id ||
        (await isRoomAvailable(room.id as string, booking.check_in, booking.check_out, bookingId)),
    }))
  )

  return {
    success: true,
    options,
    currentTotal: Number(booking.total_amount ?? 0),
  }
}

export async function changeBookingRoom(
  bookingId: string,
  newRoomId: string,
  totalChoice: 'keep_original' | 'update_to_new_rate',
  reason: string,
  notifyGuest: boolean
): Promise<ActionResult> {
  const trimmedReason = reason.trim() || null

  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()

  const { data: booking, error: fetchError } = await supabase
    .from('Bookings')
    .select('room_id, check_in, check_out, total_amount, status, guest_name, guest_email, Rooms(name, price_per_night)')
    .eq('id', bookingId)
    .single()

  if (fetchError || !booking) {
    return { success: false, error: 'Booking not found.' }
  }
  if (isBookingLocked(booking) || ROOM_CHANGE_LOCKED_STATUSES.includes(booking.status)) {
    return { success: false, error: 'This booking can no longer be changed.' }
  }

  const fromRoom = Array.isArray(booking.Rooms) ? booking.Rooms[0] : booking.Rooms
  const oldTotal = resolveTotalAmount(booking, fromRoom)

  if (newRoomId === booking.room_id) {
    return { success: false, error: 'Choose a different room to change to.' }
  }

  const available = await isRoomAvailable(newRoomId, booking.check_in, booking.check_out)
  if (!available) {
    return { success: false, error: 'That room is already booked for these dates.' }
  }

  const { data: toRoom, error: toRoomError } = await supabase
    .from('Rooms')
    .select('name, price_per_night, room_number')
    .eq('id', newRoomId)
    .single()
  if (toRoomError || !toRoom) {
    return { success: false, error: 'Room not found.' }
  }

  // Same room type: the guest keeps their existing total exactly as is.
  // Only a different type gets repriced (promo-aware, night by night).
  const sameType = fromRoom?.name != null && fromRoom.name === toRoom.name

  let newTotal = oldTotal
  let discountUpdate: { discount_amount?: number } = {}

  if (!sameType) {
    const promos = await getPromotions(supabase)
    const adjustments = await fetchAdjustments(supabase, bookingId)
    const priced = priceWithAdjustments(
      stayTotal(toRoom, booking.check_in, booking.check_out, promos),
      adjustments
    )
    newTotal = priced.total
    discountUpdate = priced.discountUpdate
  }

  const { error: updateError } = await supabase
    .from('Bookings')
    .update({ room_id: newRoomId, total_amount: newTotal, ...discountUpdate })
    .eq('id', bookingId)
  if (updateError) {
    return { success: false, error: updateError.message }
  }

  const totalsResult = await recalculateBookingTotals(supabase, bookingId)
  if (!totalsResult.success) return totalsResult

  await supabase.from('booking_audit_log').insert({
    booking_id: bookingId,
    event_type: 'room_change',
    reason: trimmedReason,
    details: {
      from_room_number: fromRoom?.name ?? null,
      to_room_number: toRoom.room_number,
      from_type: displayRoomName(fromRoom?.name),
      to_type: displayRoomName(toRoom.name),
      old_total: oldTotal,
      new_total: newTotal,
      total_choice: totalChoice,
      notified_guest: notifyGuest,
    },
    performed_by: user?.email ?? null,
  })

  if (notifyGuest && booking.guest_email) {
    try {
      await sendEmail({
        to: booking.guest_email,
        ...buildRoomChangeNotificationEmail({
          guestName: booking.guest_name,
          checkIn: booking.check_in,
          checkOut: booking.check_out,
          fromRoomType: displayRoomName(fromRoom?.name),
          toRoomType: displayRoomName(toRoom.name),
          newTotal,
          totalChanged: newTotal !== oldTotal,
        }),
      })
    } catch (emailError) {
      console.error('Room change notification email failed to send:', emailError)
    }
  }

  revalidatePath('/admin/bookings')
  revalidatePath('/admin/check-in/check-out')
  revalidatePath('/admin/calendar')
  return { success: true }
}

// =====================================================================
// SECTION 7: early checkout — a checked-in guest leaves before their
// original check-out date.
// =====================================================================

export type EarlyCheckoutResult =
  | { success: true; overpaid: number }
  | { success: false; error: string }

export async function earlyCheckout(
  bookingId: string,
  newCheckOutDate: string,
  disposition: MoneyDisposition,
  refundMethod: 'transfer' | 'pos' | undefined,
  note: string
): Promise<EarlyCheckoutResult> {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()

  const { data: booking, error: fetchError } = await supabase
    .from('Bookings')
    .select('check_in, check_out, status, amount_paid, guest_email, guest_phone, payment_option, Rooms(name, price_per_night)')
    .eq('id', bookingId)
    .single()

  if (fetchError || !booking) {
    return { success: false, error: 'Booking not found.' }
  }
  if (booking.status !== 'checked_in') {
    return { success: false, error: 'Only a currently checked-in booking can check out early.' }
  }
  if (!(newCheckOutDate > booking.check_in) || !(newCheckOutDate < booking.check_out)) {
    return { success: false, error: 'Choose a departure date between check-in and the original check-out.' }
  }

  const room = Array.isArray(booking.Rooms) ? booking.Rooms[0] : booking.Rooms
  const nightsStayed = nightsBetween(booking.check_in, newCheckOutDate)
  // Any early check-in / late check-out fee stays on the booking (staff
  // can remove one from the booking actions if it no longer applies); a
  // % discount is recomputed on the shorter stay.
  const promos = await getPromotions(supabase)
  const adjustments = await fetchAdjustments(supabase, bookingId)
  const { total: newTotal, discountUpdate } = priceWithAdjustments(
    room ? stayTotal(room, booking.check_in, newCheckOutDate, promos) : 0,
    adjustments
  )
  const amountPaid = Number(booking.amount_paid ?? 0)
  const overpaid = Math.max(0, amountPaid - newTotal)

  // Pay online money is never refunded — an overpayment always becomes
  // guest credit, whatever the dialog sent.
  if (booking.payment_option === 'pay_online') disposition = 'hold_credit'

  if (overpaid > 0 && !disposition) {
    return { success: false, error: 'Choose what happens to the overpayment.' }
  }

  const { error: updateError } = await supabase
    .from('Bookings')
    .update({ check_out: newCheckOutDate, total_amount: newTotal, status: 'checked_out', ...discountUpdate })
    .eq('id', bookingId)

  if (updateError) {
    return { success: false, error: updateError.message }
  }

  const totalsResult = await recalculateBookingTotals(supabase, bookingId)
  if (!totalsResult.success) return totalsResult

  if (overpaid > 0 && disposition !== 'keep') {
    const result = await applyMoneyDispositionForAmount(supabase, {
      bookingId,
      amount: overpaid,
      disposition,
      refundMethod,
      note: note || 'Early checkout overpayment',
      guestEmail: booking.guest_email,
      guestPhone: booking.guest_phone,
      performedBy: user?.email ?? null,
    })
    if (!result.success) {
      return { success: false, error: result.error }
    }
  }

  await supabase.from('booking_audit_log').insert({
    booking_id: bookingId,
    event_type: 'early_checkout',
    reason: note || null,
    details: {
      original_check_out: booking.check_out,
      new_check_out: newCheckOutDate,
      nights_stayed: nightsStayed,
      new_total: newTotal,
      amount_paid: amountPaid,
      overpaid,
      disposition: overpaid > 0 ? disposition : null,
    },
    performed_by: user?.email ?? null,
  })

  revalidatePath('/admin/bookings')
  revalidatePath('/admin/check-in/check-out')
  revalidatePath('/admin/calendar')
  return { success: true, overpaid }
}

// =====================================================================
// SECTION 8: early check-in / late check-out — an optional extra on a
// booking, charged at a flat EARLY_LATE_FEE (₦50,000) each, regardless of
// room type or promo (see pricing.ts). Early check-in is any time
// before the standard 2:00 PM; late check-out is up to 4:00 PM.
// =====================================================================

export type EarlyLateKind = 'early_checkin' | 'late_checkout'

const EARLY_LATE_COLUMN: Record<EarlyLateKind, 'early_checkin_fee' | 'late_checkout_fee'> = {
  early_checkin: 'early_checkin_fee',
  late_checkout: 'late_checkout_fee',
}

const EARLY_LATE_EDITABLE_STATUSES = ['pending', 'confirmed', 'checked_in']

export type SetEarlyLateResult =
  | { success: true; fee: number; newTotal: number }
  | { success: false; error: string }

/**
 * Adds (enabled = true) or removes (enabled = false) an early check-in or
 * late check-out on a booking. The fee is fixed when added (the flat
 * EARLY_LATE_FEE) and stored in its own column so
 * later recalculations (edit dates, change room, early checkout) carry it
 * over unchanged. The total is adjusted by exactly the fee added or
 * removed, never re-priced from scratch, so nothing else about an
 * existing total changes as a side effect. Payment status is then
 * re-derived from the ledger as usual (adding a fee to a paid booking
 * makes it "partial" until the extra is collected).
 */
export async function setEarlyLateOption(
  bookingId: string,
  kind: EarlyLateKind,
  enabled: boolean
): Promise<SetEarlyLateResult> {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()

  const { data: booking, error: fetchError } = await supabase
    .from('Bookings')
    .select('status, total_amount, check_in, check_out, Rooms(name, price_per_night)')
    .eq('id', bookingId)
    .single()

  if (fetchError || !booking) {
    return { success: false, error: 'Booking not found.' }
  }
  if (isBookingLocked(booking)) {
    return { success: false, error: LOCKED_ERROR }
  }
  if (!EARLY_LATE_EDITABLE_STATUSES.includes(booking.status)) {
    return { success: false, error: 'Only an upcoming or checked-in booking can be changed.' }
  }
  // Early check-in can still be ADDED once the guest is checked in — staff
  // often only record an early arrival after the fact.

  // Read directly (not via fetchExtraFees) — this action can't work at
  // all without the columns, so a missing-column error should surface as
  // a clear message rather than be treated as "no fees".
  const { data: feeRow, error: feeError } = await supabase
    .from('Bookings')
    .select('early_checkin_fee, late_checkout_fee')
    .eq('id', bookingId)
    .single()
  if (feeError) {
    if (isMissingColumnError(feeError)) {
      return {
        success: false,
        error:
          'Early check-in / late check-out isn\'t set up in the database yet. Run the 20261028 migration in Supabase first.',
      }
    }
    return { success: false, error: feeError.message }
  }

  const column = EARLY_LATE_COLUMN[kind]
  const existingFee = feeRow[column] != null ? Number(feeRow[column]) : null
  if (enabled && existingFee != null) {
    return { success: false, error: 'This is already on the booking.' }
  }
  if (!enabled && existingFee == null) {
    return { success: false, error: 'This isn\'t on the booking.' }
  }

  const room = Array.isArray(booking.Rooms) ? booking.Rooms[0] : booking.Rooms
  const fee = enabled ? earlyLateFee(room) : (existingFee as number)
  const currentTotal = resolveTotalAmount(
    { ...booking, early_checkin_fee: feeRow.early_checkin_fee, late_checkout_fee: feeRow.late_checkout_fee },
    room
  )
  const newTotal = enabled ? currentTotal + fee : Math.max(0, currentTotal - fee)

  const { error: updateError } = await supabase
    .from('Bookings')
    .update({ [column]: enabled ? fee : null, total_amount: newTotal })
    .eq('id', bookingId)
  if (updateError) {
    return { success: false, error: updateError.message }
  }

  const totalsResult = await recalculateBookingTotals(supabase, bookingId)
  if (!totalsResult.success) return totalsResult

  await supabase.from('booking_audit_log').insert({
    booking_id: bookingId,
    event_type: kind,
    reason: null,
    details: {
      action: enabled ? 'added' : 'removed',
      fee,
      old_total: currentTotal,
      new_total: newTotal,
    },
    performed_by: user?.email ?? null,
  })

  revalidatePath('/admin/bookings')
  revalidatePath('/admin/check-in/check-out')
  return { success: true, fee, newTotal }
}

// =====================================================================
// SECTION 9: staff discounts — an amount or a percentage off a booking's
// ROOM total (not off early check-in / late check-out fees), always with
// a reason. A % discount is recomputed whenever the stay is repriced
// (dates edited, room changed, early checkout), so 10% stays 10%.
// =====================================================================

export type DiscountInput = { type: 'amount' | 'percent'; value: number; reason: string }

/**
 * Validates a discount from form fields. An empty value means "no
 * discount" (ok, discount null). Shared by createManualBooking (form
 * fields) and setBookingDiscount (via its own object input).
 */
function parseDiscountInput(
  type: string | null,
  rawValue: string | null,
  rawReason: string | null
): { ok: true; discount: DiscountInput | null } | { ok: false; error: string } {
  const valueText = (rawValue ?? '').trim()
  if (!valueText) return { ok: true, discount: null }
  return validateDiscount({
    type: type === 'percent' ? 'percent' : 'amount',
    value: Number(valueText),
    reason: rawReason ?? '',
  })
}

function validateDiscount(
  input: DiscountInput
): { ok: true; discount: DiscountInput } | { ok: false; error: string } {
  const reason = input.reason.trim()
  if (!Number.isFinite(input.value) || input.value <= 0) {
    return { ok: false, error: 'Enter a discount greater than zero.' }
  }
  if (input.type === 'percent' && input.value >= 100) {
    return { ok: false, error: 'A percentage discount must be less than 100%.' }
  }
  if (!reason) {
    return { ok: false, error: 'Add a reason for the discount (e.g. regular guest, long stay).' }
  }
  const value = input.type === 'amount' ? Math.round(input.value) : Math.round(input.value * 100) / 100
  return { ok: true, discount: { type: input.type, value, reason } }
}

const DISCOUNT_LOCKED_STATUSES = ['cancelled', 'no_show']

export type SetDiscountResult =
  | { success: true; discount: number; newTotal: number }
  | { success: false; error: string }

/**
 * Adds, changes or (input = null) removes a booking's discount. Works
 * from the booking's CURRENT stored total — the room part is recovered
 * as total − fees + current discount — rather than repricing the stay
 * from scratch, so a booking made before a promo, or a total someone set
 * by hand, isn't silently repriced as a side effect of adding a discount.
 */
export async function setBookingDiscount(
  bookingId: string,
  input: DiscountInput | null
): Promise<SetDiscountResult> {
  let discount: DiscountInput | null = null
  if (input) {
    const checked = validateDiscount(input)
    if (!checked.ok) return { success: false, error: checked.error }
    discount = checked.discount
  }

  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()

  const { data: booking, error: fetchError } = await supabase
    .from('Bookings')
    .select('status, total_amount, check_in, check_out, Rooms(name, price_per_night)')
    .eq('id', bookingId)
    .single()
  if (fetchError || !booking) {
    return { success: false, error: 'Booking not found.' }
  }
  if (isBookingLocked(booking) || DISCOUNT_LOCKED_STATUSES.includes(booking.status)) {
    return { success: false, error: 'This booking can no longer be changed.' }
  }

  // This action can't work without the discount columns, so check for
  // them explicitly and say so, rather than treating them as "no discount".
  const probe = await supabase
    .from('Bookings')
    .select('discount_amount, discount_percent, discount_reason')
    .eq('id', bookingId)
    .single()
  if (probe.error) {
    if (isMissingColumnError(probe.error)) {
      return {
        success: false,
        error: "Discounts aren't set up in the database yet. Run the 20261030 migration in Supabase first.",
      }
    }
    return { success: false, error: probe.error.message }
  }
  if (!discount && probe.data.discount_amount == null && probe.data.discount_percent == null) {
    return { success: false, error: "This booking doesn't have a discount." }
  }

  const room = Array.isArray(booking.Rooms) ? booking.Rooms[0] : booking.Rooms
  const adjustments = await fetchAdjustments(supabase, bookingId)
  const currentTotal = resolveTotalAmount(booking, room)
  const fees = Number(adjustments.early_checkin_fee ?? 0) + Number(adjustments.late_checkout_fee ?? 0)
  const currentDiscount = Number(adjustments.discount_amount ?? 0)
  const roomTotal = Math.max(0, currentTotal - fees + currentDiscount)

  const newFields = discount
    ? {
      discount_amount: discount.type === 'amount' ? discount.value : null,
      discount_percent: discount.type === 'percent' ? discount.value : null,
    }
    : { discount_amount: null, discount_percent: null }
  if (discount?.type === 'amount' && discount.value > roomTotal) {
    return {
      success: false,
      error: `The discount can't be more than the room total (₦${roomTotal.toLocaleString()}).`,
    }
  }
  const newDiscount = discount ? discountFor(newFields, roomTotal) : 0
  const newTotal = roomTotal + fees - newDiscount

  const { error: updateError } = await supabase
    .from('Bookings')
    .update({
      discount_amount: discount ? newDiscount : null,
      discount_percent: newFields.discount_percent,
      discount_reason: discount ? discount.reason : null,
      total_amount: newTotal,
    })
    .eq('id', bookingId)
  if (updateError) return { success: false, error: updateError.message }

  const totalsResult = await recalculateBookingTotals(supabase, bookingId)
  if (!totalsResult.success) return totalsResult

  await supabase.from('booking_audit_log').insert({
    booking_id: bookingId,
    event_type: 'discount',
    reason: discount ? discount.reason : probe.data.discount_reason ?? null,
    details: {
      action: !discount ? 'removed' : currentDiscount > 0 || probe.data.discount_percent != null ? 'changed' : 'added',
      type: discount?.type ?? null,
      percent: discount?.type === 'percent' ? discount.value : null,
      amount: newDiscount,
      previous_amount: currentDiscount,
      old_total: currentTotal,
      new_total: newTotal,
    },
    performed_by: user?.email ?? null,
  })

  revalidatePath('/admin/bookings')
  revalidatePath('/admin/check-in/check-out')
  return { success: true, discount: newDiscount, newTotal }
}

// =====================================================================
// SECTION 10: guest details — correcting the name/contact/source/notes
// on a booking from the "Edit booking" panel.
// =====================================================================

const NOT_SIGNED_IN_ERROR = 'Your session has expired. Sign in again and retry.'

const GUEST_SOURCES: Booking['source'][] = ['online', 'walk_in', 'phone']
const GUEST_DETAIL_FIELDS = ['guest_name', 'guest_phone', 'guest_email', 'special_requests', 'source'] as const
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export type GuestDetailsInput = {
  guest_name: string
  guest_phone: string
  guest_email: string | null
  special_requests: string | null
  source: Booking['source']
}

export type UpdateGuestDetailsResult =
  | { success: true; changed: (keyof GuestDetailsInput)[] }
  | { success: false; error: string }

/**
 * Updates a booking's guest name, phone, email, special requests and
 * source. Only fields that actually changed are written, and the change
 * history gets one 'guest_details_updated' entry listing each old → new
 * value.
 *
 * guest_credits are matched on guest_email / guest_phone (see
 * getGuestCreditBalance), and this deliberately does NOT rewrite any
 * guest_credits rows. Changing the email/phone here can therefore stop this
 * booking from finding credit held under the old contact details. That's
 * intended: a credit belongs to the guest who earned it, and silently
 * moving it to whatever contact a booking now shows would be worse.
 */
export async function updateGuestDetails(
  bookingId: string,
  input: GuestDetailsInput
): Promise<UpdateGuestDetailsResult> {
  const next: GuestDetailsInput = {
    guest_name: (input.guest_name ?? '').trim(),
    guest_phone: (input.guest_phone ?? '').trim(),
    guest_email: (input.guest_email ?? '').trim() || null,
    special_requests: (input.special_requests ?? '').trim() || null,
    source: input.source,
  }
  if (!next.guest_name) return { success: false, error: 'Guest name is required.' }
  if (!next.guest_phone) return { success: false, error: 'Phone number is required.' }
  if (next.guest_email && !EMAIL_PATTERN.test(next.guest_email)) {
    return { success: false, error: 'Enter a valid email address.' }
  }
  if (!GUEST_SOURCES.includes(next.source)) {
    return { success: false, error: 'Choose a valid source.' }
  }

  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return { success: false, error: NOT_SIGNED_IN_ERROR }

  const { data: booking, error: fetchError } = await supabase
    .from('Bookings')
    .select('status, guest_name, guest_phone, guest_email, special_requests, source')
    .eq('id', bookingId)
    .single()
  if (fetchError || !booking) {
    return { success: false, error: 'Booking not found.' }
  }
  if (isBookingLocked(booking)) {
    return { success: false, error: LOCKED_ERROR }
  }

  const update: Partial<GuestDetailsInput> = {}
  const changes: Record<string, { from: string | null; to: string | null }> = {}
  for (const key of GUEST_DETAIL_FIELDS) {
    // Treat a stored empty string the same as null, so an untouched blank
    // optional field never counts as a change.
    const before = ((booking[key] as string | null) ?? '').trim() || null
    const after = next[key]
    if (before !== after) {
      ; (update as Record<string, string | null>)[key] = after
      changes[key] = { from: before, to: after }
    }
  }

  const changed = Object.keys(update) as (keyof GuestDetailsInput)[]
  if (changed.length === 0) return { success: true, changed }

  const { error: updateError } = await supabase.from('Bookings').update(update).eq('id', bookingId)
  if (updateError) {
    console.error('updateGuestDetails update failed:', updateError)
    return { success: false, error: 'Something went wrong. Please try again.' }
  }

  const { error: auditError } = await supabase.from('booking_audit_log').insert({
    booking_id: bookingId,
    event_type: 'guest_details_updated',
    reason: null,
    details: { changes },
    performed_by: user.email ?? null,
  })
  if (auditError) {
    // The edit itself is saved; most likely the 20261111 migration (which
    // allows this event_type) hasn't been run yet.
    console.error('updateGuestDetails audit log insert failed:', auditError)
  }

  revalidatePath('/admin/bookings')
  revalidatePath('/admin/check-in/check-out')
  revalidatePath('/admin/calendar')
  return { success: true, changed }
}

// =====================================================================
// SECTION 11: permanently delete a booking — for duplicates/test entries,
// NOT for real cancellations (that's cancelBookingByStaff, which keeps the
// record). The work happens in the delete_booking() Postgres function
// (supabase/migrations/20261111_guest_details_and_delete_booking.sql) so
// payments, history and notifications go in one transaction, and the
// append-only tables never need a general DELETE policy.
// =====================================================================

export async function deleteBooking(bookingId: string): Promise<ActionResult> {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return { success: false, error: NOT_SIGNED_IN_ERROR }

  const { data, error } = await supabase.rpc('delete_booking', { p_booking_id: bookingId })

  if (error) {
    console.error('deleteBooking rpc failed:', {
      bookingId,
      message: error.message,
      code: error.code,
      details: error.details,
      hint: error.hint,
    })
    // PGRST202: PostgREST can't find the function; 42883: Postgres can't.
    if (error.code === 'PGRST202' || error.code === '42883') {
      return {
        success: false,
        error: "Deleting bookings isn't set up in the database yet. Run the 20261111 migration in Supabase first.",
      }
    }
    if (error.code === '23503') {
      return {
        success: false,
        error: "Something else in the database still points at this booking, so it can't be deleted.",
      }
    }
    return { success: false, error: 'Something went wrong. Please try again.' }
  }

  const result = (data ?? {}) as { ok?: boolean; error?: string; total?: number; status?: string }
  if (!result.ok) {
    if (result.error === 'has_payments') {
      const total = `₦${Number(result.total ?? 0).toLocaleString()}`
      return {
        success: false,
        error:
          result.status === 'cancelled'
            ? `This cancelled booking still has ${total} in payments recorded, so it has to stay on file.`
            : `This booking has ${total} in payments recorded. Void them in the Payments section first, then delete.`,
      }
    }
    if (result.error === 'not_found') {
      return { success: false, error: 'This booking no longer exists. Refresh the list.' }
    }
    if (result.error === 'not_authorized') return { success: false, error: NOT_SIGNED_IN_ERROR }
    return { success: false, error: 'Something went wrong. Please try again.' }
  }

  revalidatePath('/admin/bookings')
  revalidatePath('/admin/check-in/check-out')
  revalidatePath('/admin/calendar')
  return { success: true }
}

// =====================================================================
// Guest credit — balance lookup and spending it as a payment on another
// booking. Granting credit happens inside applyMoneyDispositionForAmount
// above (the 'hold_credit' branch); this is the other half.
// =====================================================================

export async function getGuestCreditBalance(
  guestEmail: string | null,
  guestPhone: string | null
): Promise<{ balance: number }> {
  if (!guestEmail && !guestPhone) return { balance: 0 }

  const supabase = await createClient()
  let query = supabase.from('guest_credits').select('amount, expires_at')
  query = guestEmail && guestPhone
    ? query.or(`guest_email.eq.${guestEmail},guest_phone.eq.${guestPhone}`)
    : guestEmail
      ? query.eq('guest_email', guestEmail)
      : query.eq('guest_phone', guestPhone as string)

  const { data, error } = await query
  if (error || !data) return { balance: 0 }

  return { balance: computeCreditBalance(data, todayInLagos()) }
}

export async function applyGuestCredit(
  bookingId: string,
  amount: number,
  note: string
): Promise<ActionResult> {
  if (!(amount > 0)) {
    return { success: false, error: 'Enter an amount greater than zero.' }
  }

  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()

  const { data: booking, error: fetchError } = await supabase
    .from('Bookings')
    .select('status, guest_email, guest_phone')
    .eq('id', bookingId)
    .single()

  if (fetchError || !booking) {
    return { success: false, error: 'Booking not found.' }
  }
  if (isBookingLocked(booking)) {
    return { success: false, error: LOCKED_ERROR }
  }

  const { balance } = await getGuestCreditBalance(booking.guest_email, booking.guest_phone)
  if (amount > balance) {
    return { success: false, error: `This guest only has ₦${balance.toLocaleString()} in credit.` }
  }

  const { error: paymentError } = await supabase.from('booking_payments').insert({
    booking_id: bookingId,
    amount,
    method: 'credit',
    type: 'payment',
    note: note || 'Applied from guest credit',
    recorded_by: user?.email ?? null,
    status: 'success',
  })
  if (paymentError) return { success: false, error: paymentError.message }

  const { error: creditError } = await supabase.from('guest_credits').insert({
    guest_email: booking.guest_email,
    guest_phone: booking.guest_phone,
    amount: -amount,
    applied_booking_id: bookingId,
    note: note || 'Applied to a booking',
    performed_by: user?.email ?? null,
  })
  if (creditError) return { success: false, error: creditError.message }

  const totalsResult = await recalculateBookingTotals(supabase, bookingId)
  if (!totalsResult.success) return totalsResult

  revalidatePath('/admin/bookings')
  revalidatePath('/admin/check-in/check-out')
  return { success: true }
}

// =====================================================================
// Change history — read-only, shown on the booking detail (section 6's
// "Show this change history on the booking").
// =====================================================================

export type BookingAuditEntry = {
  id: string
  eventType:
  | 'room_change'
  | 'early_checkout'
  | 'cancellation_money'
  | 'early_checkin'
  | 'late_checkout'
  | 'discount'
  | 'promo_reprice'
  | 'guest_details_updated'
  | 'online_payment_credit'
  reason: string | null
  details: Record<string, unknown>
  performedBy: string | null
  createdAt: string
}

export async function getBookingAuditLog(bookingId: string): Promise<{ entries: BookingAuditEntry[] }> {
  const supabase = await createClient()
  const { data, error } = await supabase
    .from('booking_audit_log')
    .select('id, event_type, reason, details, performed_by, created_at')
    .eq('booking_id', bookingId)
    .order('created_at', { ascending: false })

  if (error || !data) return { entries: [] }

  return {
    entries: data.map((row) => ({
      id: row.id as string,
      eventType: row.event_type as BookingAuditEntry['eventType'],
      reason: row.reason as string | null,
      details: (row.details as Record<string, unknown>) ?? {},
      performedBy: row.performed_by as string | null,
      createdAt: row.created_at as string,
    })),
  }
}
