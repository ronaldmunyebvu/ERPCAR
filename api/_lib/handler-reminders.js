/**
 * Daily due-date reminders.
 *
 * Vercel Cron calls this once a day (see `crons` in vercel.json). It emails each
 * company's admins a single message listing every vehicle whose Zinara licence
 * or scheduled maintenance falls inside the warning window, plus rentals that
 * are due back soon, overdue, or still carrying an unpaid balance. The
 * per-record markers written back afterwards mean a given due date or balance
 * is only sent once, while changing it naturally schedules the next reminder.
 *
 * `runReminders` accepts its collaborators so it can be exercised without a
 * database or an SMTP server. `dryRun` reports what would be sent without
 * writing any markers.
 */
import { query as dbQuery } from './db.js'
import { mail } from './mailer.js'
import { LICENSE_WARNING_DAYS, RENTAL_WARNING_DAYS } from '../../src/lib/utils.js'

const json = (body, status = 200) => ({
  statusCode: status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  body: JSON.stringify(body),
})

const RENTAL_DUE_SQL = `
  WITH balances AS (
    SELECT r.id,
           GREATEST(
             0,
             r.total_amount
             + COALESCE((SELECT SUM((c->>'amount')::numeric)
                           FROM jsonb_array_elements(r.additional_charges) AS c), 0)
             - COALESCE(p.paid, 0)
           ) AS balance
      FROM rentals r
      LEFT JOIN (SELECT rental_id, SUM(amount) AS paid FROM payments GROUP BY rental_id) p
        ON p.rental_id = r.id
  )
  SELECT r.id, r.company_id, r.reference, r.status, r.expected_return_at, r.actual_return_at,
         r.expected_return_at::date AS return_due_date,
         r.return_reminder_for, r.balance_reminder_for,
         cu.full_name AS customer_name, ca.registration,
         co.name AS company_name, co.email AS company_email, co.currency AS company_currency,
         (r.expected_return_at::date - current_date)::int AS days_to_return,
         b.balance
    FROM rentals r
    JOIN balances b ON b.id = r.id
    JOIN customers cu ON cu.id = r.customer_id
    JOIN cars ca ON ca.id = r.car_id
    JOIN companies co ON co.id = r.company_id
   WHERE r.status <> 'cancelled'
     AND (
       (r.status IN ('active', 'overdue')
        AND r.actual_return_at IS NULL
        AND r.expected_return_at::date <= current_date + $1::int
        AND (r.return_reminder_for IS NULL
             OR r.return_reminder_for <> r.expected_return_at::date))
       OR (b.balance > 0
           AND (r.balance_reminder_for IS NULL
                OR r.balance_reminder_for <> b.balance))
     )
   ORDER BY r.company_id, r.expected_return_at`

let schemaReady = null

/**
 * Older deployments created before servicing reminders existed need the extra
 * columns. Every statement is idempotent, and the promise is cached so a warm
 * instance pays the round trip at most once.
 */
function ensureSchema(query) {
  if (!schemaReady) {
    schemaReady = (async () => {
      await query(`ALTER TABLE cars ADD COLUMN IF NOT EXISTS maintenance_interval_days int
                   CHECK (maintenance_interval_days >= 0)`)
      await query(`ALTER TABLE cars ADD COLUMN IF NOT EXISTS maintenance_due_on date`)
      await query(`ALTER TABLE cars ADD COLUMN IF NOT EXISTS maintenance_reminder_for date`)
      await query(`ALTER TABLE cars ADD COLUMN IF NOT EXISTS license_reminder_for date`)
      await query(`ALTER TABLE rentals ADD COLUMN IF NOT EXISTS return_reminder_for date`)
      await query(`ALTER TABLE rentals ADD COLUMN IF NOT EXISTS balance_reminder_for numeric(12,2)`)
    })().catch((error) => {
      schemaReady = null
      throw error
    })
  }
  return schemaReady
}

export async function runReminders({
  query = dbQuery,
  mailer = mail,
  warningDays = LICENSE_WARNING_DAYS,
  rentalWarningDays = RENTAL_WARNING_DAYS,
  dryRun = false,
} = {}) {
  const enabled = typeof mailer.enabled === 'function' ? mailer.enabled() : mailer.enabled
  if (!enabled) {
    return { ok: true, skipped: 'mail is not configured', companies: 0, sent: 0 }
  }

  await ensureSchema(query)

  const rows = await query(
    `SELECT ca.id, ca.company_id, ca.registration, ca.make, ca.model,
            ca.license_valid_to, ca.license_reminder_for,
            ca.maintenance_due_on, ca.maintenance_reminder_for,
            c.name AS company_name, c.email AS company_email, c.currency AS company_currency,
            (ca.license_valid_to - current_date)::int AS license_days_left,
            (ca.maintenance_due_on - current_date)::int AS maintenance_days_left
       FROM cars ca
       JOIN companies c ON c.id = ca.company_id
      WHERE (ca.license_valid_to IS NOT NULL
             AND ca.license_valid_to <= current_date + $1::int
             AND (ca.license_reminder_for IS NULL
                  OR ca.license_reminder_for <> ca.license_valid_to))
         OR (ca.maintenance_due_on IS NOT NULL
             AND ca.maintenance_due_on <= current_date + $1::int
             AND (ca.maintenance_reminder_for IS NULL
                  OR ca.maintenance_reminder_for <> ca.maintenance_due_on))
      ORDER BY c.name, ca.registration`,
    [warningDays],
  )
  const rentalRows = await query(RENTAL_DUE_SQL, [rentalWarningDays])

  const companies = new Map()
  const companyFor = (row) => {
    if (!companies.has(row.company_id)) {
      companies.set(row.company_id, {
        id: row.company_id,
        name: row.company_name,
        email: row.company_email,
        currency: row.company_currency,
        licenses: [],
        maintenance: [],
        rentals: [],
        balances: [],
      })
    }
    return companies.get(row.company_id)
  }

  for (const row of rows) {
    const company = companyFor(row)
    if (
      row.license_valid_to &&
      row.license_days_left !== null &&
      row.license_days_left <= warningDays &&
      row.license_reminder_for !== row.license_valid_to
    ) {
      company.licenses.push(row)
    }
    if (
      row.maintenance_due_on &&
      row.maintenance_days_left !== null &&
      row.maintenance_days_left <= warningDays &&
      row.maintenance_reminder_for !== row.maintenance_due_on
    ) {
      company.maintenance.push(row)
    }
  }
  for (const row of rentalRows) {
    const company = companyFor(row)
    const days = Number(row.days_to_return)
    if (
      (row.status === 'active' || row.status === 'overdue') &&
      !row.actual_return_at &&
      row.expected_return_at &&
      row.return_due_date &&
      Number.isFinite(days) &&
      days <= rentalWarningDays &&
      row.return_reminder_for !== row.return_due_date
    ) {
      company.rentals.push(row)
    }
    const balance = Number(row.balance)
    if (
      Number.isFinite(balance) &&
      balance > 0 &&
      Number(row.balance_reminder_for ?? -1) !== balance
    ) {
      company.balances.push(row)
    }
  }

  let sent = 0
  let failed = 0
  let licenses = 0
  let maintenance = 0
  let rentals = 0
  let balances = 0

  for (const company of companies.values()) {
    if (
      !company.licenses.length &&
      !company.maintenance.length &&
      !company.rentals.length &&
      !company.balances.length
    ) {
      continue
    }

    try {
      const admins = await query(
        `SELECT email FROM users
          WHERE company_id = $1 AND role = 'admin' AND status = 'active'
            AND email IS NOT NULL
          ORDER BY created_at`,
        [company.id],
      )
      const to = admins.map((user) => user.email).filter(Boolean)
      if (!to.length && company.email) to.push(company.email)
      if (!to.length) continue

      const delivered = await mailer.fleetReminder({
        to,
        company: company.name,
        currency: company.currency,
        licenses: company.licenses,
        maintenance: company.maintenance,
        rentals: company.rentals,
        balances: company.balances,
      })
      if (!delivered) {
        failed += 1
        continue
      }
      sent += 1

      if (company.licenses.length) {
        if (!dryRun) {
          await query(
            `UPDATE cars SET license_reminder_for = license_valid_to
              WHERE id = ANY($1::uuid[])`,
            [company.licenses.map((car) => car.id)],
          )
        }
        licenses += company.licenses.length
      }
      if (company.maintenance.length) {
        if (!dryRun) {
          await query(
            `UPDATE cars SET maintenance_reminder_for = maintenance_due_on
              WHERE id = ANY($1::uuid[])`,
            [company.maintenance.map((car) => car.id)],
          )
        }
        maintenance += company.maintenance.length
      }
      if (company.rentals.length) {
        if (!dryRun) {
          await query(
            `UPDATE rentals SET return_reminder_for = expected_return_at::date
              WHERE id = ANY($1::uuid[])`,
            [company.rentals.map((rental) => rental.id)],
          )
        }
        rentals += company.rentals.length
      }
      if (company.balances.length) {
        if (!dryRun) {
          await query(
            `UPDATE rentals r SET balance_reminder_for = b.balance
               FROM unnest($1::uuid[], $2::numeric[]) AS b(id, balance)
              WHERE r.id = b.id`,
            [
              company.balances.map((rental) => rental.id),
              company.balances.map((rental) => rental.balance),
            ],
          )
        }
        balances += company.balances.length
      }
    } catch (error) {
      // One company's failure must not stop the others from being reminded.
      console.error(`[reminders] company ${company.id} failed`, error?.message)
      failed += 1
    }
  }

  return {
    ok: true,
    warning_days: warningDays,
    rental_warning_days: rentalWarningDays,
    dry_run: dryRun,
    companies: sent,
    failed,
    licenses,
    maintenance,
    rentals,
    balances,
  }
}

export default async function handler(event) {
  const method = (event?.httpMethod || event?.method || 'GET').toUpperCase()
  if (method !== 'GET') return json({ error: 'Method not allowed.' }, 405)

  const secret = process.env.CRON_SECRET
  if (secret) {
    const header = event?.headers?.authorization || event?.headers?.Authorization || ''
    if (header !== `Bearer ${secret}`) return json({ error: 'Unauthorized.' }, 401)
  }

  try {
    return json(await runReminders())
  } catch (error) {
    console.error('[reminders] run failed', error?.message)
    return json({ error: 'Reminder run failed.' }, 500)
  }
}
