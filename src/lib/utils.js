export function cn(...parts) {
  return parts.filter(Boolean).join(' ')
}

export function uid(prefix = '') {
  return `${prefix}${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`
}

export function titleCase(value = '') {
  return String(value)
    .split(/[\s_-]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ')
}

export function initialsOf(name = '') {
  return name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part.charAt(0).toUpperCase())
    .join('')
}

/* ------------------------------------------------------------------ money */

export function currencySymbol(currency = 'USD') {
  const map = {
    USD: '$',
    EUR: '€',
    GBP: '£',
    ZAR: 'R',
    KES: 'KSh',
    NGN: '₦',
    GHS: 'GH₵',
    ZMW: 'ZK',
    TZS: 'TSh',
    UGX: 'USh',
    BWP: 'P',
    MWK: 'MK',
    AUD: 'A$',
    CAD: 'C$',
  }
  return map[currency] || currency + ' '
}

export function formatMoney(amount, currency = 'USD') {
  const value = Number(amount)
  if (!Number.isFinite(value)) return `${currencySymbol(currency)}0.00`
  return `${currencySymbol(currency)}${value.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`
}

export function formatNumber(amount) {
  const value = Number(amount)
  if (!Number.isFinite(value)) return '0'
  return value.toLocaleString('en-US')
}

/* ------------------------------------------------------------------ dates */

export function toDate(value) {
  if (!value) return null
  // A bare calendar date has no timezone, so it is built in the viewer's
  // local day rather than parsed as UTC (which shifts the day west of UTC).
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const [year, month, day] = value.split('-').map(Number)
    return new Date(year, month - 1, day)
  }
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

export function formatDate(value) {
  const date = toDate(value)
  if (!date) return '—'
  return date.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })
}

export function formatDateTime(value) {
  const date = toDate(value)
  if (!date) return '—'
  return date.toLocaleString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

/** Local ISO string (no timezone suffix) suitable for `datetime-local` inputs. */
export function toDateTimeInput(value) {
  const date = toDate(value) ?? new Date()
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`
}

export function toDateInput(value) {
  const date = toDate(value) ?? new Date()
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

export function startOfDay(value = new Date()) {
  const date = toDate(value)
  const copy = new Date(date)
  copy.setHours(0, 0, 0, 0)
  return copy
}

/**
 * The last instant of the calendar day `value` falls on.
 *
 * A range filter that ends on a bare `YYYY-MM-DD` date must include everything
 * recorded during that day; comparing against `startOfDay` would stop at
 * midnight and drop the whole day. Pair with `<=`.
 */
export function endOfDay(value = new Date()) {
  const date = toDate(value)
  const copy = new Date(date)
  copy.setHours(23, 59, 59, 999)
  return copy
}

export function addDays(value, amount) {
  const date = toDate(value) ?? new Date()
  const copy = new Date(date)
  copy.setDate(copy.getDate() + amount)
  return copy
}

export function addMonths(value, amount) {
  const date = toDate(value) ?? new Date()
  const copy = new Date(date)
  copy.setMonth(copy.getMonth() + amount)
  return copy
}

/** 24-hour periods from `from` to `to`; a partial period counts as a full day. */
export function daysBetween(from, to) {
  const start = toDate(from)
  const end = toDate(to)
  if (!start || !end) return 0
  const diff = end.getTime() - start.getTime()
  return Math.max(0, Math.ceil(diff / 86_400_000))
}

export function relativeTime(value) {
  const date = toDate(value)
  if (!date) return '—'
  const seconds = Math.round((Date.now() - date.getTime()) / 1000)
  const steps = [
    [60, 'second', 1],
    [3600, 'minute', 60],
    [86400, 'hour', 3600],
    [604800, 'day', 86400],
    [2629800, 'week', 604800],
    [31557600, 'month', 2629800],
    [Infinity, 'year', 31557600],
  ]
  const formatter = new Intl.RelativeTimeFormat('en', { numeric: 'auto' })
  for (const [limit, unit, divisor] of steps) {
    if (Math.abs(seconds) < limit) return formatter.format(-Math.round(seconds / divisor), unit)
  }
  return formatDate(date)
}

/* ------------------------------------------------------- domain helpers */

export const RENTAL_STATUSES = ['active', 'booked', 'completed', 'overdue', 'cancelled']
export const CAR_STATUSES = ['available', 'rented', 'maintenance', 'inactive']
export const USER_ROLES = ['admin', 'member']
export const USER_STATUSES = ['active', 'inactive']
export const FLEET_OWNERSHIP = ['owned', 'sub_lease']

/** Fuel shown on the gauge at handover. `bars` records the count separately. */
export const FUEL_LEVELS = [
  { value: 'full', label: 'Full tank' },
  { value: 'half', label: 'Half tank' },
  { value: 'empty', label: 'Empty' },
  { value: 'bars', label: 'Bars on gauge' },
]

/** Human-readable fuel level, including the bar count when one was recorded. */
export function fuelLevelLabel(level, bars) {
  if (level === 'full') return 'Full tank'
  if (level === 'half') return 'Half tank'
  if (level === 'empty') return 'Empty'
  if (level === 'bars') {
    const count = Number(bars)
    if (Number.isFinite(count) && count > 0) {
      return `${formatNumber(count)} bar${count === 1 ? '' : 's'}`
    }
    return 'Bars on gauge'
  }
  return 'Not recorded'
}

/** Licences at or past this many days left surface on the dashboard. */
export const LICENSE_WARNING_DAYS = 5
/** Rental returns enter the reminder window this many days before they are due. */
export const RENTAL_WARNING_DAYS = 5
/** A subscription payment restarts the licence window at this many days. */
export const LICENSE_RENEWAL_DAYS = 90
export const PAYMENT_METHODS = [
  'cash',
  'card',
  'ecocash',
  'paynow',
  'bank_transfer',
  'mobile_money',
  'stripe',
]

/** A rental is overdue when it has not come back and the expected return has passed. */
export function isOverdue(rental, now = new Date()) {
  if (!rental || rental.status === 'completed' || rental.status === 'cancelled') return false
  if (rental.actual_return_at) return false
  const due = toDate(rental.expected_return_at)
  return Boolean(due && due.getTime() < now.getTime())
}

export function effectiveStatus(rental, now = new Date()) {
  return isOverdue(rental, now) ? 'overdue' : rental.status
}

export function rentalDays(rental) {
  const end = rental.actual_return_at || rental.expected_return_at
  return Math.max(1, daysBetween(rental.pickup_at, end))
}

/**
 * Compares the distance driven with the rental's daily mileage allowance.
 *
 * The allowance is `expected_km_per_day × days`. Anything beyond it is billed
 * at `daily_rate / expected_km_per_day` per kilometre, i.e. a full day's
 * allowance over the limit costs exactly one extra day's rate.
 *
 * Returns `null` when the rental has no per-day limit or the odometer readings
 * are incomplete, so callers can skip the calculation for legacy rentals.
 */
export function excessMileageInfo(rental, days = null) {
  const expectedPerDay = Number(rental?.expected_km_per_day) || 0
  if (!(expectedPerDay > 0)) return null

  const start = rental?.start_mileage == null ? NaN : Number(rental.start_mileage)
  const end = rental?.end_mileage == null ? NaN : Number(rental.end_mileage)
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null

  const rentalDays = Math.max(1, Number(days ?? rental?.days) || 1)
  const distanceKm = Math.max(0, end - start)
  const allowanceKm = expectedPerDay * rentalDays
  const excessKm = Math.max(0, distanceKm - allowanceKm)
  const dailyRate = Number(rental?.daily_rate) || 0
  const ratePerKm = dailyRate / expectedPerDay
  const charge = Math.round(excessKm * ratePerKm * 100) / 100

  return {
    expected_per_day: expectedPerDay,
    days: rentalDays,
    distance_km: distanceKm,
    allowance_km: allowanceKm,
    excess_km: excessKm,
    rate_per_km: ratePerKm,
    charge,
    exceeded: excessKm > 0,
  }
}

/** The additional-charge entry for excess mileage, or `null` when within allowance. */
export function excessMileageCharge(info) {
  if (!info?.exceeded || !(info.charge > 0)) return null
  return {
    label: `Excess mileage (${formatNumber(info.excess_km)} km over ${formatNumber(
      info.allowance_km,
    )} km allowance)`,
    amount: info.charge,
  }
}

/** Total bill = rental fee + extras + late/damage fees, minus nothing (payments tracked separately). */
export function rentalTotal(rental) {
  const charges = (rental.additional_charges || []).reduce(
    (sum, charge) => sum + (Number(charge.amount) || 0),
    0,
  )
  return (Number(rental.total_amount) || 0) + charges
}

export function rentalBalance(rental) {
  const paid = (rental.payments || []).reduce((sum, p) => sum + (Number(p.amount) || 0), 0)
  return Math.max(0, rentalTotal(rental) - paid)
}

/**
 * Quotes an extension without changing the rental.
 *
 * The extension is billed by extending the base rental fee, not by adding a
 * second line charge: the existing `total_amount` already covers the original
 * days, so the difference is exactly the extra days at the daily rate. Other
 * charges and every payment already recorded are left in place, which means the
 * new balance is simply the new total minus what the customer has already paid.
 */
export function extensionQuote(rental, expectedReturnAt) {
  const due = toDate(rental?.expected_return_at)
  const next = toDate(expectedReturnAt)
  if (!due || !next || next.getTime() <= due.getTime() || next.getTime() <= Date.now()) return null

  const extraDays = daysBetween(due, next)
  const totalDays = Math.max(1, daysBetween(rental.pickup_at, next))
  const rate = Math.max(0, Number(rental?.daily_rate) || 0)
  const round = (value) => Math.round(value * 100) / 100
  const newBase = round(rate * totalDays)
  const otherCharges = (rental?.additional_charges || []).reduce(
    (sum, charge) => sum + (Number(charge.amount) || 0),
    0,
  )
  const paid = Number(rental?.computed_paid) || 0
  const newTotal = round(newBase + otherCharges)

  return {
    extraDays,
    totalDays,
    extensionFee: Math.max(0, round(newBase - (Number(rental?.total_amount) || 0))),
    otherCharges: round(otherCharges),
    newBase,
    newTotal,
    paid,
    newBalance: Math.max(0, round(newTotal - paid)),
  }
}

export function matchesSearch(haystack, term) {
  if (!term) return true
  return String(haystack ?? '')
    .toLowerCase()
    .includes(term.trim().toLowerCase())
}

/* ------------------------------------------- ownership + Zinara licences */

/** Days until a licence expires; negative once it has, `null` when unrecorded. */
export function licenseDaysLeft(value, now = new Date()) {
  const until = toDate(value)
  if (!until) return null
  return Math.round((startOfDay(until) - startOfDay(now)) / 86_400_000)
}

/** `none` | `expired` | `expiring` (within `LICENSE_WARNING_DAYS`) | `valid`. */
export function licenseState(value, now = new Date()) {
  const days = licenseDaysLeft(value, now)
  if (days === null) return { days: null, state: 'none' }
  if (days < 0) return { days, state: 'expired' }
  if (days <= LICENSE_WARNING_DAYS) return { days, state: 'expiring' }
  return { days, state: 'valid' }
}

/** The sub-lease owner's full name, or `''` for a vehicle the company owns. */
export function ownerFullName(car) {
  if (!car || (car.ownership || 'owned') !== 'sub_lease') return ''
  return [car.owner_first_name, car.owner_last_name].filter(Boolean).join(' ').trim()
}

/** UI label for an ownership value, defaulting legacy rows to `Owned`. */
export function ownershipLabel(value) {
  return value === 'sub_lease' ? 'Sub-lease' : 'Owned'
}

/** The share of a vehicle's revenue the company keeps; the owner gets the rest. */
export function companySharePercent(car) {
  if (!car || (car.ownership || 'owned') !== 'sub_lease') return 100
  const value = Number(car.company_share_percent)
  return Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : 0
}

/** Splits a revenue figure into the company's cut and the owner's cut. */
export function splitRevenue(revenue, car) {
  const total = Number(revenue) || 0
  const companyPercent = companySharePercent(car)
  return {
    company_percent: companyPercent,
    owner_percent: 100 - companyPercent,
    company_amount: (total * companyPercent) / 100,
    owner_amount: (total * (100 - companyPercent)) / 100,
  }
}

/* ---------------------------------------------------------------- exports */

function escapeCell(value) {
  if (value === null || value === undefined) return ''
  const str = String(value)
  return /[",\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str
}

export function downloadCsv(filename, columns, rows) {
  const header = columns.map((column) => escapeCell(column.label)).join(',')
  const body = rows
    .map((row) => columns.map((column) => escapeCell(column.value(row))).join(','))
    .join('\r\n')
  const blob = new Blob(['\uFEFF', header, '\r\n', body], {
    type: 'text/csv;charset=utf-8;',
  })
  triggerDownload(blob, filename.endsWith('.csv') ? filename : `${filename}.csv`)
}

export function downloadJson(filename, data) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
  triggerDownload(blob, filename.endsWith('.json') ? filename : `${filename}.json`)
}

function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(url)
}

export function debounce(fn, wait = 250) {
  let timer
  return (...args) => {
    clearTimeout(timer)
    timer = setTimeout(() => fn(...args), wait)
  }
}