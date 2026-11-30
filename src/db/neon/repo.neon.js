/**
 * Relative specifiers, not the `@/` alias: this module is executed inside the
 * Vercel function by Node, which does not resolve the Vite alias.
 *
 * `src/lib/crypto.js` runs unmodified on Node because it is built entirely on
 * WebCrypto and `btoa`/`atob`, all of which are globals there. Reusing it keeps
 * the stored PBKDF2 hashes valid - the format has not changed, only the side
 * that computes it.
 */
import { hashPassword, verifyPassword, randomDigits } from '../../lib/crypto.js'
import { approvalMessage, INITIAL_FEE, MONTHLY_SUBSCRIPTION_FEE } from '../../lib/platform.js'
import { normaliseDuties } from '../../lib/duties.js'
import {
  isOverdue,
  rentalTotal,
  rentalBalance,
  extensionQuote,
  excessMileageInfo,
  excessMileageCharge,
  startOfDay,
  addDays,
  daysBetween,
  toDate,
  ownerFullName,
  splitRevenue,
  LICENSE_RENEWAL_DAYS,
  LICENSE_WARNING_DAYS,
} from '../../lib/utils.js'

/**
 * Neon (PostgreSQL) data source.
 *
 * This module is SERVER ONLY. It is loaded by `api/data.js` inside the Vercel
 * function, never by the browser bundle: the connection string it is given is
 * read from a non-`VITE_` environment variable and must not be shipped to
 * clients. `VITE_DATA_SOURCE=api` makes the browser proxy these methods over
 * HTTP instead of importing this file.
 *
 * Every statement goes through `sql.query()` with bound parameters, so user
 * input is never concatenated into SQL text. The method contract is identical
 * to `src/db/mock/repo.mock.js` — the UI cannot tell them apart.
 *
 * Note: the HTTP driver opens a connection per statement, so multi-statement
 * transactions are unavailable. Each write below is idempotent and safe to retry.
 */

const PUBLIC_USER_COLUMNS = `
  id, company_id, full_name, email, phone, role, status, avatar_url,
  email_verified, duties, last_login_at, created_at, updated_at
`

function num(value, fallback = 0) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

/** The company's share of a sub-lease vehicle's revenue, clamped to 0–100. */
function sharePercent(value, fallback = 0) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(100, Math.max(0, parsed))
}

/**
 * Fluent filter builder that keeps SQL text and bound parameters in sync, so
 * dynamic WHERE clauses can never be built by string concatenation.
 */
function filters() {
  const clauses = []
  const params = []
  const api = {
    params,
    eq(column, value) {
      if (value === undefined || value === null || value === '') return api
      params.push(value)
      clauses.push(`${column} = $${params.length}`)
      return api
    },
    op(column, operator, value) {
      if (value === undefined || value === null || value === '') return api
      // A bare calendar date (`YYYY-MM-DD`) carries no time. Used as an upper
      // bound it would mean midnight *starting* that day, silently dropping
      // everything recorded during it. The bound is therefore moved to the
      // start of the following day and made exclusive, so the whole day is
      // included. Lower bounds already behave correctly (midnight is the
      // first instant of the day).
      const bareDate = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
      if (bareDate && operator === '<=') {
        const next = new Date(`${value}T00:00:00Z`)
        next.setUTCDate(next.getUTCDate() + 1)
        params.push(next.toISOString().slice(0, 10))
        clauses.push(`${column} < $${params.length}`)
        return api
      }
      params.push(value)
      clauses.push(`${column} ${operator} $${params.length}`)
      return api
    },
    /** `raw(sql, values)` renumbers the `$n` placeholders inside `sql`. */
    raw(sql, values = []) {
      if (!sql) return api
      const offset = params.length
      values.forEach((value) => params.push(value))
      clauses.push(sql.replace(/\$(\d+)/g, (_, index) => `$${offset + Number(index)}`))
      return api
    },
    where() {
      return clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''
    },
  }
  return api
}

/**
 * @param {string} connectionString - the pooled Postgres URL
 * @param {{ query(text: string, params?: unknown[]): Promise<unknown> }} sql -
 *   the executor to run statements through, normally supplied by `api/_lib/db.js`
 * @param {{ confirmation(msg): Promise<boolean>, resetCode(msg): Promise<boolean> }} [mail] -
 *   outgoing mail handle from `api/_lib/mailer.js`; omitted means nothing is
 *   ever sent, which is how the verification scripts run.
 */
export async function createNeonRepository(connectionString, sql, mail = null) {
  if (!connectionString) {
    throw new Error(
      'No database connection string was supplied to the repository. Set DATABASE_URL in the Vercel project environment variables.',
    )
  }
  // The `sql` executor is injected by the caller rather than constructed here.
  // Both drivers in use are WebSocket-based and stall on Vercel's runtime, so
  // the API layer passes in a plain TLS executor built on `pg` instead. This
  // keeps the repository free of any driver dependency, and means this file
  // runs unchanged on Node, in tests, and on any other host.
  if (!sql || typeof sql.query !== 'function') {
    throw new Error('createNeonRepository requires a `sql` executor with a query() method.')
  }

  async function rows(text, params = []) {
    const result = await sql.query(text, params)
    // `pg` resolves to a `{ rows }` envelope, while the serverless driver
    // resolves straight to the row array. Both are accepted so either
    // executor can be supplied.
    if (Array.isArray(result)) return result
    return result?.rows ?? []
  }

  async function one(text, params = []) {
    const found = await rows(text, params)
    return found[0] ?? null
  }

  // Databases created before fuel capture, advance bookings and servicing
  // reminders were added are missing the enum value and columns. Applying the
  // additive changes lazily keeps existing installations working without a
  // manual migration; every statement is idempotent, so once the schema is
  // current this costs nothing after the first call on each instance.
  let schemaReady = null
  function ensureSchema() {
    if (!schemaReady) {
      schemaReady = (async () => {
        await rows(`ALTER TYPE rental_status ADD VALUE IF NOT EXISTS 'booked'`)
        await rows(`ALTER TABLE rentals ADD COLUMN IF NOT EXISTS fuel_level text
                    CHECK (fuel_level IN ('full', 'half', 'empty', 'bars'))`)
        await rows(`ALTER TABLE rentals ADD COLUMN IF NOT EXISTS fuel_bars int
                    CHECK (fuel_bars >= 0)`)
        await rows(`ALTER TABLE cars ADD COLUMN IF NOT EXISTS maintenance_interval_days int
                    CHECK (maintenance_interval_days >= 0)`)
        await rows(`ALTER TABLE cars ADD COLUMN IF NOT EXISTS maintenance_due_on date`)
        await rows(`ALTER TABLE cars ADD COLUMN IF NOT EXISTS maintenance_reminder_for date`)
        await rows(`ALTER TABLE cars ADD COLUMN IF NOT EXISTS license_reminder_for date`)
        await rows(`ALTER TABLE cars ADD COLUMN IF NOT EXISTS insurance_valid_from date`)
        await rows(`ALTER TABLE cars ADD COLUMN IF NOT EXISTS insurance_valid_to date`)
        await rows(`ALTER TABLE cars ADD COLUMN IF NOT EXISTS photo_key text`)
        await rows(`ALTER TABLE companies ADD COLUMN IF NOT EXISTS logo_key text`)
        await rows(`ALTER TABLE companies ADD COLUMN IF NOT EXISTS representative_id text`)
        await rows(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS id_document_key text`)
        await rows(`ALTER TABLE rental_photos ADD COLUMN IF NOT EXISTS object_key text`)
        await rows(`ALTER TABLE rental_photos ALTER COLUMN data_url DROP NOT NULL`)
      })().catch((error) => {
        schemaReady = null
        throw error
      })
    }
    return schemaReady
  }

  async function logActivity(entry) {
    await rows(
      `INSERT INTO activity_log (company_id, user_id, action, entity, entity_id, summary, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
      [
        entry.company_id,
        entry.user_id ?? null,
        entry.action,
        entry.entity,
        entry.entity_id ?? null,
        entry.summary,
        JSON.stringify(entry.metadata ?? {}),
      ],
    )
  }

  /**
   * Validates the eight fixed-angle inspection photos on the server as well as
   * in the browser, so a hand-crafted request cannot create a rental without a
   * complete handover record.
   */
  function normalisePhotos(photos, phase, optional = false) {
    if (optional && !Array.isArray(photos)) return []
    if (optional && photos.length === 0) return []
    if (!Array.isArray(photos) || (!optional && photos.length !== 8) || photos.length > 8) {
      throw new Error(`8 ${phase} inspection photos must be captured before continuing.`)
    }
    const seen = new Set()
    return photos.map((photo) => {
      const slot = Number(photo?.slot)
      if (!Number.isInteger(slot) || slot < 1 || slot > 8) {
        throw new Error(`Every ${phase} photo must use one of the 8 inspection angles.`)
      }
      if (seen.has(slot)) {
        throw new Error(`Only one ${phase} photo can be captured for each angle.`)
      }
      seen.add(slot)
      const dataUrl = String(photo?.data_url || '')
      const objectKey = String(photo?.object_key || '')
      const validDataUrl = /^data:image\/(jpeg|jpg|png|webp);base64,/i.test(dataUrl) && dataUrl.length <= 600_000
      const validObjectKey = /^[0-9a-f-]{36}\/rentals\/[0-9a-f-]{36}\/[^/]+$/i.test(objectKey)
      if (!validDataUrl && !validObjectKey) {
        throw new Error(`Every ${phase} photo must be a valid image.`)
      }
      return {
        slot,
        label: String(photo.label || `Photo ${slot}`).slice(0, 80),
        data_url: validDataUrl ? dataUrl : null,
        object_key: validObjectKey ? objectKey : null,
        width: Number(photo.width) || null,
        height: Number(photo.height) || null,
        captured_at: photo.captured_at || new Date().toISOString(),
      }
    })
  }

  async function storePhotos(rentalId, companyId, phase, photos) {
    for (const photo of photos) {
      await rows(
        `INSERT INTO rental_photos
           (company_id, rental_id, phase, slot, label, data_url, object_key, width, height, captured_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT (rental_id, phase, slot) DO UPDATE SET
           label = EXCLUDED.label,
           data_url = EXCLUDED.data_url,
           object_key = EXCLUDED.object_key,
           width = EXCLUDED.width,
           height = EXCLUDED.height,
           captured_at = EXCLUDED.captured_at`,
        [
          companyId,
          rentalId,
          phase,
          photo.slot,
          photo.label,
          photo.data_url,
          photo.object_key,
          photo.width,
          photo.height,
          photo.captured_at,
        ],
      )
    }
  }

  /**
   * Hands a message to the mail server, reporting whether it actually went.
   * A transport that is missing or unhappy is never allowed to fail the write
   * that triggered it — callers fall back to showing the secret on screen.
   */
  async function deliver(kind, payload) {
    if (!mail || typeof mail[kind] !== 'function') return false
    try {
      return Boolean(await mail[kind](payload))
    } catch (error) {
      console.error('[mail] delivery failed', error?.message)
      return false
    }
  }

  /**
   * Stores a single-use credential for a user.
   *
   * `token_hash` is unique, so when two accounts draw the same six digit code
   * the loser of the race simply draws another rather than failing the whole
   * request. `makeSecret` is called again for each attempt.
   */
  async function storeCredential(userId, purpose, ttlMinutes, makeSecret) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const secret = makeSecret()
      try {
        await rows(
          `INSERT INTO password_resets (user_id, token_hash, expires_at, purpose)
           VALUES ($1, $2, now() + make_interval(mins => $3::int), $4)`,
          [userId, secret, ttlMinutes, purpose],
        )
        return secret
      } catch (error) {
        if (error?.code !== '23505') throw error
      }
    }
    throw new Error('Could not issue a security code. Please try again.')
  }

  function decorateRental(rental) {
    if (!rental) return null
    const damageReport =
      rental.damage_report && typeof rental.damage_report === 'string'
        ? JSON.parse(rental.damage_report)
        : rental.damage_report || null
    const shaped = {
      ...rental,
      daily_rate: num(rental.daily_rate),
      total_amount: num(rental.total_amount),
      deposit_amount: num(rental.deposit_amount),
      additional_charges: Array.isArray(rental.additional_charges)
        ? rental.additional_charges
        : JSON.parse(rental.additional_charges || '[]'),
      damage_report: damageReport,
      pickup_photo_count: num(rental.pickup_photo_count),
      return_photo_count: num(rental.return_photo_count),
      payments: rental.payments || [],
    }
    const paid = shaped.payments.reduce((sum, payment) => sum + num(payment.amount), 0)
    return {
      ...shaped,
      is_overdue: isOverdue(shaped),
      computed_status: isOverdue(shaped) ? 'overdue' : shaped.status,
      computed_total: rentalTotal(shaped),
      computed_paid: paid,
      computed_balance: rentalBalance({ ...shaped, payments: shaped.payments }),
    }
  }

  /** Shared rental projection: rental + car + customer + creator + payments. */
  const RENTAL_SELECT = `
    SELECT
      r.*,
      to_jsonb(c.*) - 'company_id' AS car,
      to_jsonb(cu.*) - 'company_id' AS customer,
      to_jsonb(u.*) - 'company_id' - 'password_hash' AS created_by_user,
      COALESCE((
        SELECT jsonb_agg(to_jsonb(p.*) - 'company_id')
        FROM payments p WHERE p.rental_id = r.id
      ), '[]'::jsonb) AS payments,
      (SELECT count(*)::int FROM rental_photos rp
        WHERE rp.rental_id = r.id AND rp.phase = 'pickup') AS pickup_photo_count,
      (SELECT count(*)::int FROM rental_photos rp
        WHERE rp.rental_id = r.id AND rp.phase = 'return') AS return_photo_count
    FROM rentals r
    LEFT JOIN cars c      ON c.id = r.car_id
    LEFT JOIN customers cu ON cu.id = r.customer_id
    LEFT JOIN users u     ON u.id = r.created_by
  `

  function shapePaymentRow(payment) {
    return { ...payment, amount: num(payment.amount) }
  }

  /** Numeric and null normalisation shared by every car projection. */
  function shapeCar(car) {
    if (!car) return car
    return {
      ...car,
      daily_rate: num(car.daily_rate),
      daily_mileage_limit: num(car.daily_mileage_limit),
      ownership: car.ownership || 'owned',
      owner_first_name: car.owner_first_name || '',
      owner_last_name: car.owner_last_name || '',
      company_share_percent: num(car.company_share_percent, 100),
      license_valid_from: car.license_valid_from || null,
      license_valid_to: car.license_valid_to || null,
      license_renewed_at: car.license_renewed_at || null,
      license_reminder_for: car.license_reminder_for || null,
      insurance_valid_from: car.insurance_valid_from || null,
      insurance_valid_to: car.insurance_valid_to || null,
      maintenance_interval_days: car.maintenance_interval_days ?? null,
      maintenance_due_on: car.maintenance_due_on || null,
      maintenance_reminder_for: car.maintenance_reminder_for || null,
    }
  }

  /** Positive whole days, or null when the interval was cleared. */
  function normaliseIntervalDays(value) {
    if (value === null || value === undefined || value === '') return null
    const parsed = Number(value)
    return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : null
  }

  /**
   * Validates the fuel level captured at pickup. A bar gauge reading must carry
   * the number of bars shown, so the count is only kept for that option.
   */
  function normaliseFuel(input) {
    const level = String(input.fuel_level ?? '').trim()
    if (!['full', 'half', 'empty', 'bars'].includes(level)) {
      throw new Error('Choose the fuel level at pickup.')
    }
    if (level !== 'bars') return { fuel_level: level, fuel_bars: null }
    const bars = Number(input.fuel_bars)
    if (!Number.isInteger(bars) || bars < 1) {
      throw new Error('Enter the number of bars shown on the fuel gauge.')
    }
    return { fuel_level: level, fuel_bars: bars }
  }

  return {
    mode: 'neon',

    async bootstrap() {
      await one('SELECT 1')
      return true
    },
    onChange() {
      return () => {}
    },
    async resetDemoData() {
      throw new Error('Demo data cannot be reset in Neon mode.')
    },
    async importDemoData() {
      throw new Error('Demo data import is only available in mock mode.')
    },
    exportData() {
      throw new Error('Raw exports are only available in mock mode.')
    },

    /* ================================================================ auth */
    auth: {
      async isSetupComplete() {
        const row = await one('SELECT count(*)::int AS count FROM companies')
        return num(row?.count) > 0
      },

      /**
       * Starts a company registration: the owner enters their personal email
       * and we create the (still pending) company plus a password-less owner,
       * then email a six digit code that proves the address.
       *
       * The company cannot sign in until a super admin approves it, so creating
       * it before the password is chosen is safe. Calling this again with the
       * same address resends the code and refreshes the details, which is also
       * how the setup screen supports "send a new code".
       */
      async requestCompanySetup({ company, owner }) {
        await ensureSchema()
        const email = String(owner?.email || '').trim().toLowerCase()
        if (!company?.name || !owner?.full_name || !email) {
          throw new Error('Company name, your name and email address are all required.')
        }

        let user = await one('SELECT * FROM users WHERE lower(email) = $1', [email])
        let record

        if (user) {
          // A company whose own contact email is the owner's address is allowed
          // to re-enter setup with that same address, so the business email and
          // the sign-in email can be one and the same. Otherwise only a
          // registration that has not chosen a password yet may be resumed.
          const existingCompany = await one('SELECT * FROM companies WHERE id = $1', [
            user.company_id,
          ])
          const sameAsCompanyEmail =
            existingCompany &&
            String(existingCompany.email || '').trim().toLowerCase() === email
          if (
            !existingCompany ||
            existingCompany.approval_status === 'approved' ||
            (!sameAsCompanyEmail && (user.password_hash || user.email_verified !== false))
          ) {
            throw new Error(
              'An account with that email address already exists. Sign in instead, or use another email address.',
            )
          }
          record = await one(
            `UPDATE companies
                SET name = $2, email = $3, phone = $4, address = $5, city = $6,
                    country = $7, logo_url = $8, logo_key = $9, currency = $10, updated_at = now()
              WHERE id = $1 RETURNING *`,
            [
              existingCompany.id,
              company.name,
              company.email || null,
              company.phone || null,
              company.address || null,
              company.city || null,
              company.country || null,
              company.logo_url || null,
              company.logo_key || null,
              company.currency || 'USD',
            ],
          )
          user = await one(
            `UPDATE users SET full_name = $2, phone = $3, updated_at = now()
              WHERE id = $1 RETURNING ${PUBLIC_USER_COLUMNS}`,
            [user.id, owner.full_name, owner.phone || null],
          )
        } else {
          record = await one(
             `INSERT INTO companies
                (name, email, phone, address, city, country, logo_url, logo_key, currency, timezone,
                 approval_status, initial_fee_amount, subscription_amount, subscription_status)
              VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'pending',$11,$12,'inactive') RETURNING *`,
            [
              company.name,
              company.email || null,
              company.phone || null,
              company.address || null,
              company.city || null,
              company.country || null,
              company.logo_url || null,
              company.logo_key || null,
              company.currency || 'USD',
              company.timezone || 'UTC',
              INITIAL_FEE,
              MONTHLY_SUBSCRIPTION_FEE,
            ],
          )
          user = await one(
            `INSERT INTO users (company_id, full_name, email, phone, password_hash, role, email_verified)
             VALUES ($1,$2,$3,$4,NULL,'admin',false) RETURNING ${PUBLIC_USER_COLUMNS}`,
            [record.id, owner.full_name, email, owner.phone || null],
          )
        }

        // A fresh code retires the previous one, so an older email stops working
        // the moment "send a new code" is used.
        await rows(
          `UPDATE password_resets SET used_at = now()
            WHERE user_id = $1 AND purpose = 'company_setup' AND used_at IS NULL`,
          [user.id],
        )
        const code = await storeCredential(user.id, 'company_setup', 10, () => randomDigits(6))
        const delivered = await deliver('companySetupCode', {
          to: user.email,
          name: user.full_name,
          company: record.name,
          code,
        })

        return {
          ok: true,
          email_sent: delivered,
          // Handed back only when the mail server did not take it, so a local
          // build with no mail server can still finish the registration.
          token: delivered ? null : code,
          email: user.email,
          company: record.name,
        }
      },

      /**
       * Confirms the six digit code without spending it, so the setup screen can
       * move on to the password step. Wrong guesses are still counted and the
       * code is killed after five.
       */
      async verifyCompanySetupCode({ email, token }) {
        const secret = String(token ?? '')
        const user = await one('SELECT * FROM users WHERE lower(email) = lower($1)', [
          String(email || '').trim(),
        ])
        const fail = () =>
          new Error('This verification code is invalid or has expired. Please request a new one.')
        if (!user) throw fail()

        const credential = await one(
          `SELECT * FROM password_resets
            WHERE user_id = $1 AND purpose = 'company_setup'
              AND used_at IS NULL AND expires_at > now()
            ORDER BY created_at DESC LIMIT 1`,
          [user.id],
        )
        if (!credential) throw fail()
        if (num(credential.attempts) >= 5) {
          await rows('UPDATE password_resets SET used_at = now() WHERE id = $1', [credential.id])
          throw new Error('Too many attempts. Please request a new code.')
        }
        if (credential.token_hash !== secret) {
          const attempts = num(credential.attempts) + 1
          await rows(
            `UPDATE password_resets SET attempts = $2, used_at = CASE WHEN $2 >= 5 THEN now() ELSE used_at END
              WHERE id = $1`,
            [credential.id, attempts],
          )
          throw new Error(
            attempts >= 5
              ? 'Too many attempts. Please request a new code.'
              : 'That code is incorrect. Please try again.',
          )
        }
        return { ok: true }
      },

      /**
       * Finishes the registration: re-checks the code, stores the chosen
       * password and marks the address confirmed. No session is issued because
       * the company is still pending super admin approval.
       */
      async completeCompanySetup({ email, token, password }) {
        const secret = String(token ?? '')
        if (String(password || '').length < 8) {
          throw new Error('Choose a password with at least 8 characters.')
        }
        const user = await one('SELECT * FROM users WHERE lower(email) = lower($1)', [
          String(email || '').trim(),
        ])
        const fail = () =>
          new Error('This verification code is invalid or has expired. Please request a new one.')
        if (!user) throw fail()

        const credential = await one(
          `SELECT * FROM password_resets
            WHERE user_id = $1 AND purpose = 'company_setup'
              AND used_at IS NULL AND expires_at > now()
            ORDER BY created_at DESC LIMIT 1`,
          [user.id],
        )
        if (!credential) throw fail()
        if (num(credential.attempts) >= 5) {
          await rows('UPDATE password_resets SET used_at = now() WHERE id = $1', [credential.id])
          throw new Error('Too many attempts. Please request a new code.')
        }
        if (credential.token_hash !== secret) {
          const attempts = num(credential.attempts) + 1
          await rows(
            `UPDATE password_resets SET attempts = $2, used_at = CASE WHEN $2 >= 5 THEN now() ELSE used_at END
              WHERE id = $1`,
            [credential.id, attempts],
          )
          throw new Error(
            attempts >= 5
              ? 'Too many attempts. Please request a new code.'
              : 'That code is incorrect. Please try again.',
          )
        }

        const updated = await one(
          `UPDATE users SET password_hash = $2, email_verified = true, updated_at = now()
            WHERE id = $1 RETURNING ${PUBLIC_USER_COLUMNS}`,
          [user.id, await hashPassword(password)],
        )
        await rows(
          `UPDATE password_resets SET used_at = now()
            WHERE user_id = $1 AND purpose = 'company_setup' AND used_at IS NULL`,
          [user.id],
        )
        const company = await one('SELECT * FROM companies WHERE id = $1', [user.company_id])
        await logActivity({
          company_id: user.company_id,
          user_id: user.id,
          action: 'auth.company_registered',
          entity: 'user',
          entity_id: user.id,
          summary: `${user.full_name} registered ${company?.name || 'a company'}`,
        })
        return { user: updated ?? user, company }
      },

      /**
       * Sign in with email + password. Members additionally name their company,
       * which is checked against the tenant the email belongs to — without it a
       * stolen email guess would work across every company on the platform.
       */
      async signIn({ email, password, role, company }) {
        const user = await one(
          `SELECT * FROM users WHERE lower(email) = lower($1)`,
          [String(email).trim()],
        )
        if (!user) throw new Error('No account found for that email address.')
        if (user.status !== 'active') {
          throw new Error('This account has been deactivated. Contact your admin.')
        }
        if (!user.password_hash) {
          throw new Error(
            'This account has no password yet. Use "Set up your account" on the sign-in page first.',
          )
        }
        if (role === 'member' && company) {
          const ownCompany = await one('SELECT name FROM companies WHERE id = $1', [user.company_id])
          const matches =
            ownCompany &&
            String(ownCompany.name).trim().toLowerCase() === String(company).trim().toLowerCase()
          if (!matches) throw new Error('No account found for that email address.')
        }
        if (!(await verifyPassword(password, user.password_hash))) {
          throw new Error('Incorrect password. Please try again.')
        }
        // The sign-in screen asks the user to pick a role, so the choice must
        // match the account. Checked after the password so a wrong role cannot
        // be used to probe who has an account. `role` is absent in scripts.
        if (role && role !== user.role) {
          throw new Error(
            `This account is registered as ${user.role === 'admin' ? 'an Owner/Admin' : 'a Staff member'}. ` +
              'Choose the matching option and try again.',
          )
        }
        // Password checked first: an unconfirmed address must not become a way
        // to probe who has an account. The emailed link, or the reset code
        // posted to the same inbox, is what unlocks it.
        if (user.email_verified === false) {
          throw new Error(
            `Confirm your email address before signing in — we sent a link to ${user.email}. ` +
              'If it is gone, use "Forgot password" to verify with a code instead.',
          )
        }
        const companyRecord = await one('SELECT * FROM companies WHERE id = $1', [user.company_id])
        if (!companyRecord) throw new Error('Your company record could not be found. Contact your admin.')
        if (companyRecord.approval_status && companyRecord.approval_status !== 'approved') {
          throw new Error(approvalMessage(companyRecord.approval_status))
        }
        await rows(`UPDATE users SET last_login_at = now(), updated_at = now() WHERE id = $1`, [user.id])
        await logActivity({
          company_id: user.company_id,
          user_id: user.id,
          action: 'auth.login',
          entity: 'user',
          entity_id: user.id,
          summary: `${user.full_name} signed in`,
        })
        const { password_hash, ...safe } = user
        void password_hash
        return { user: safe, company: companyRecord }
      },

      async signOut() {},

      /**
       * Redeems the emailed sign-in link issued at company creation.
       *
       * Single use and time limited: the credential is marked spent in the same
       * breath as the session it produces, so a copy of the link from an inbox
       * is worthless after the first click.
       */
      async confirmEmail(token) {
        const secret = String(token || '')
        const credential = secret
          ? await one(
              `SELECT * FROM password_resets
                WHERE token_hash = $1 AND purpose = 'email_confirm'
                  AND used_at IS NULL AND expires_at > now()`,
              [secret],
            )
          : null
        if (!credential) {
          throw new Error('This confirmation link is invalid or has expired. Please sign in instead.')
        }
        const user = await one(
          `SELECT ${PUBLIC_USER_COLUMNS} FROM users WHERE id = $1`,
          [credential.user_id],
        )
        if (!user || user.status !== 'active') {
          throw new Error('This confirmation link is invalid or has expired. Please sign in instead.')
        }

        const company = await one('SELECT * FROM companies WHERE id = $1', [user.company_id])
        const awaitingApproval =
          company?.approval_status && company.approval_status !== 'approved'

        // Prove the address and spend the link either way. A company that is
        // still pending must not receive a session, but the owner should not
        // have to find the email again once the super admin has approved them.
        await rows(
          'UPDATE password_resets SET used_at = now() WHERE id = $1',
          [credential.id],
        )
        await rows(
          'UPDATE users SET email_verified = true, updated_at = now() WHERE id = $1',
          [user.id],
        )
        await logActivity({
          company_id: user.company_id,
          user_id: user.id,
          action: 'auth.email_confirmed',
          entity: 'user',
          entity_id: user.id,
          summary: `${user.full_name} confirmed their email address`,
        })

        if (awaitingApproval) throw new Error(approvalMessage(company.approval_status))

        await rows('UPDATE users SET last_login_at = now() WHERE id = $1', [user.id])
        // Read back: the row fetched above was fetched before the update, and
        // the caller signs in with exactly what is returned here.
        const updated = await one(`SELECT ${PUBLIC_USER_COLUMNS} FROM users WHERE id = $1`, [
          user.id,
        ])
        return { user: updated ?? user, company }
      },

      async findUserById(id) {
        const user = await one(`SELECT ${PUBLIC_USER_COLUMNS} FROM users WHERE id = $1`, [id])
        if (!user) return null
        const company = await one('SELECT * FROM companies WHERE id = $1', [user.company_id])
        if (!company) return null
        if (company.approval_status && company.approval_status !== 'approved') return null
        return { user, company }
      },

      async createUser(input) {
        const email = String(input.email).trim().toLowerCase()
        const existing = await one('SELECT id FROM users WHERE lower(email) = $1', [email])
        if (existing) throw new Error('A user with that email address already exists.')
        if (input.role === 'admin') {
          const admins = await one(
            `SELECT count(*)::int AS count FROM users
             WHERE company_id = $1 AND role = 'admin' AND status = 'active'`,
            [input.company_id],
          )
          if (num(admins?.count) > 0) {
            throw new Error('This company already has an active owner/admin account.')
          }
        }
        const duties = normaliseDuties(input.duties, input.role || 'member')
        const user = await one(
          `INSERT INTO users (company_id, full_name, email, phone, password_hash, role, status, duties)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ${PUBLIC_USER_COLUMNS}`,
          [
            input.company_id,
            input.full_name,
            email,
            input.phone || null,
            // Staff pick their own password on first sign-in, so an admin
            // creating an account does not supply one.
            input.password ? await hashPassword(input.password) : null,
            input.role || 'member',
            input.status || 'active',
            duties,
          ],
        )
        await logActivity({
          company_id: input.company_id,
          user_id: input.created_by || null,
          action: 'user.created',
          entity: 'user',
          entity_id: user.id,
          summary: `Created ${user.role} account ${user.email}`,
          metadata: { email, role: user.role, duties },
        })
        return { ...user, has_password: Boolean(input.password) }
      },

      async updateUser(id, patch, actor) {
        const current = await one('SELECT * FROM users WHERE id = $1', [id])
        if (!current) throw new Error('User not found')

        if (patch.email) {
          const clash = await one('SELECT id FROM users WHERE lower(email) = lower($1) AND id <> $2', [
            patch.email,
            id,
          ])
          if (clash) throw new Error('A user with that email address already exists.')
        }
        if (patch.role && patch.role !== 'admin' && current.role === 'admin') {
          const admins = await one(
            `SELECT count(*)::int AS count FROM users
             WHERE company_id = $1 AND role = 'admin' AND status = 'active'`,
            [current.company_id],
          )
          if (num(admins?.count) <= 1) {
            throw new Error('You cannot remove the last active admin of this company.')
          }
        }

        const duties =
          patch.duties === undefined ? null : normaliseDuties(patch.duties, patch.role || current.role)
        const user = await one(
          `UPDATE users SET
             full_name = COALESCE($2, full_name),
             email     = COALESCE(lower($3), email),
             phone     = COALESCE($4, phone),
             role      = COALESCE($5, role),
             status    = COALESCE($6, status),
             avatar_url= COALESCE($7, avatar_url),
             password_hash = COALESCE($8, password_hash),
             duties    = COALESCE($9, duties),
             updated_at = now()
           WHERE id = $1
           RETURNING ${PUBLIC_USER_COLUMNS}`,
          [
            id,
            patch.full_name ?? null,
            patch.email ?? null,
            patch.phone ?? null,
            patch.role ?? null,
            patch.status ?? null,
            patch.avatar_url ?? null,
            patch.password ? await hashPassword(patch.password) : null,
            duties,
          ],
        )

        await logActivity({
          company_id: current.company_id,
          user_id: actor?.id || null,
          action: patch.password ? 'user.password_reset' : 'user.updated',
          entity: 'user',
          entity_id: id,
          summary: patch.password
            ? `Reset password for ${user.full_name}`
            : `Updated ${user.role} account ${user.full_name}`,
          metadata: { status: user.status, role: user.role },
        })
        return user
      },

      async removeUser(id, actor) {
        const user = await one('SELECT * FROM users WHERE id = $1', [id])
        if (!user) throw new Error('User not found')
        if (user.role === 'admin') {
          const admins = await one(
            `SELECT count(*)::int AS count FROM users
             WHERE company_id = $1 AND role = 'admin' AND status = 'active'`,
            [user.company_id],
          )
          if (num(admins?.count) <= 1) {
            throw new Error('You cannot remove the last active admin of this company.')
          }
        }
        const linked = await one(
          'SELECT count(*)::int AS count FROM rentals WHERE created_by = $1',
          [id],
        )
        const hardDeleted = num(linked?.count) === 0
        if (hardDeleted) {
          await rows('DELETE FROM users WHERE id = $1', [id])
        } else {
          await rows(`UPDATE users SET status = 'inactive', updated_at = now() WHERE id = $1`, [id])
        }
        await logActivity({
          company_id: user.company_id,
          user_id: actor?.id || null,
          action: hardDeleted ? 'user.deleted' : 'user.deactivated',
          entity: 'user',
          entity_id: id,
          summary: hardDeleted
            ? `Deleted account ${user.full_name}`
            : `Deactivated ${user.full_name} (has ${num(linked.count)} rental records)`,
          metadata: { email: user.email },
        })
        return { removed: true, hardDeleted }
      },

      /**
       * Starts a password reset by emailing a six digit code.
       *
       * The response is identical whether or not the address exists — the code
       * itself is stripped by the caller's guard in production, and here it is
       * returned only so a build with no mail server can still show it.
       * Requesting a new code kills the one still outstanding, so a leaked
       * older code stops working the moment a fresh one is asked for.
       */
      async requestPasswordReset(email) {
        const user = await one('SELECT * FROM users WHERE lower(email) = lower($1)', [
          String(email).trim(),
        ])
        if (!user) return { ok: true, token: null, user: null, email: String(email).trim().toLowerCase() }
        await rows(
          `UPDATE password_resets SET used_at = now()
            WHERE user_id = $1 AND purpose = 'password_reset' AND used_at IS NULL`,
          [user.id],
        )
        const code = await storeCredential(user.id, 'password_reset', 10, () => randomDigits(6))
        await deliver('resetCode', { to: user.email, name: user.full_name, code })
        const { password_hash, ...safe } = user
        void password_hash
        return { ok: true, token: code, user: safe, email: user.email }
      },

      /**
       * Finishes a reset. `email` scopes the check to that account's live code
       * so wrong guesses can be counted and the code killed after five — a six
       * digit code that could be tried unlimited times is no defence at all.
       * Omitting `email` keeps the link-shaped path working for old emails.
       */
      async completePasswordReset({ token, password, email }) {
        const secret = String(token ?? '')
        if (String(password || '').length < 8) {
          throw new Error('Choose a password with at least 8 characters.')
        }

        let reset = null
        if (email) {
          const owner = await one('SELECT id FROM users WHERE lower(email) = lower($1)', [
            String(email).trim(),
          ])
          reset = owner
            ? await one(
                `SELECT * FROM password_resets
                  WHERE user_id = $1 AND purpose = 'password_reset'
                    AND used_at IS NULL AND expires_at > now()
                  ORDER BY created_at DESC LIMIT 1`,
                [owner.id],
              )
            : null
          if (reset) {
            if (num(reset.attempts) >= 5) {
              await rows('UPDATE password_resets SET used_at = now() WHERE id = $1', [reset.id])
              throw new Error('Too many attempts. Please request a new code.')
            }
            if (reset.token_hash !== secret) {
              const attempts = num(reset.attempts) + 1
              await rows(
                `UPDATE password_resets SET attempts = $2, used_at = CASE WHEN $2 >= 5 THEN now() ELSE used_at END
                  WHERE id = $1`,
                [reset.id, attempts],
              )
              throw new Error(
                attempts >= 5
                  ? 'Too many attempts. Please request a new code.'
                  : 'That code is incorrect. Please try again.',
              )
            }
          }
        } else {
          reset = await one(
            `SELECT * FROM password_resets
              WHERE token_hash = $1 AND purpose = 'password_reset'
                AND used_at IS NULL AND expires_at > now()`,
            [secret],
          )
        }
        if (!reset) {
          throw new Error('This reset code is invalid or has expired. Please request a new one.')
        }

        // The code was posted to this address, so the inbox is proven as well
        // as the password — which is also how a lost confirmation link is
        // recovered.
        const user = await one(
          `UPDATE users SET password_hash = $2, email_verified = true, updated_at = now()
           WHERE id = $1 RETURNING ${PUBLIC_USER_COLUMNS}`,
          [reset.user_id, await hashPassword(password)],
        )
        await rows(
          `UPDATE password_resets SET used_at = now()
            WHERE user_id = $1 AND purpose = 'password_reset' AND used_at IS NULL`,
          [reset.user_id],
        )
        await logActivity({
          company_id: user.company_id,
          user_id: user.id,
          action: 'user.password_reset',
          entity: 'user',
          entity_id: user.id,
          summary: `${user.full_name} reset their password`,
        })
        return user
      },

      async changeOwnPassword({ userId, currentPassword, newPassword }) {
        const user = await one('SELECT * FROM users WHERE id = $1', [userId])
        if (!user) throw new Error('User not found')
        if (!(await verifyPassword(currentPassword, user.password_hash))) {
          throw new Error('Your current password is incorrect.')
        }
        await rows('UPDATE users SET password_hash = $2, updated_at = now() WHERE id = $1', [
          userId,
          await hashPassword(newPassword),
        ])
        return { ok: true }
      },

      /**
       * Starts first-time member verification: the staff member names their
       * company and email, and gets a six digit code (the same token policy as
       * a password reset, so a demo build shows it on screen). The response is
       * identical whether or not the account exists.
       */
      async requestMemberVerification({ email, company }) {
        const user = await one('SELECT * FROM users WHERE lower(email) = lower($1)', [
          String(email || '').trim(),
        ])
        const email_out = String(email || '').trim().toLowerCase()
        if (!user || !company) return { ok: true, token: null, user: null, email: email_out }
        const ownCompany = await one('SELECT name FROM companies WHERE id = $1', [user.company_id])
        const matches =
          ownCompany &&
          String(ownCompany.name).trim().toLowerCase() === String(company).trim().toLowerCase()
        if (!matches) return { ok: true, token: null, user: null, email: email_out }

        await rows(
          `UPDATE password_resets SET used_at = now()
            WHERE user_id = $1 AND purpose = 'member_setup' AND used_at IS NULL`,
          [user.id],
        )
        const code = await storeCredential(user.id, 'member_setup', 10, () => randomDigits(6))
        await deliver('memberSetupCode', { to: user.email, name: user.full_name, code })
        const { password_hash, ...safe } = user
        void password_hash
        return { ok: true, token: code, user: safe, email: user.email }
      },

      /**
       * Finishes first-time verification: code proves the inbox, then the
       * member chooses their password and is signed in. Same attempt counting
       * as a password reset — an unbounded guess is no defence.
       */
      async completeMemberVerification({ email, company, token, password }) {
        const secret = String(token ?? '')
        if (String(password || '').length < 8) {
          throw new Error('Choose a password with at least 8 characters.')
        }
        const user = await one('SELECT * FROM users WHERE lower(email) = lower($1)', [
          String(email || '').trim(),
        ])
        const fail = () =>
          new Error('This verification code is invalid or has expired. Please request a new one.')
        if (!user || !company) throw fail()
        const ownCompany = await one('SELECT * FROM companies WHERE id = $1', [user.company_id])
        if (
          !ownCompany ||
          String(ownCompany.name).trim().toLowerCase() !== String(company).trim().toLowerCase()
        ) {
          throw fail()
        }
        if (ownCompany.approval_status && ownCompany.approval_status !== 'approved') {
          throw new Error(approvalMessage(ownCompany.approval_status))
        }

        const credential = await one(
          `SELECT * FROM password_resets
            WHERE user_id = $1 AND purpose = 'member_setup'
              AND used_at IS NULL AND expires_at > now()
            ORDER BY created_at DESC LIMIT 1`,
          [user.id],
        )
        if (!credential) throw fail()
        if (num(credential.attempts) >= 5) {
          await rows('UPDATE password_resets SET used_at = now() WHERE id = $1', [credential.id])
          throw new Error('Too many attempts. Please request a new code.')
        }
        if (credential.token_hash !== secret) {
          const attempts = num(credential.attempts) + 1
          await rows(
            `UPDATE password_resets SET attempts = $2, used_at = CASE WHEN $2 >= 5 THEN now() ELSE used_at END
              WHERE id = $1`,
            [credential.id, attempts],
          )
          throw new Error(
            attempts >= 5
              ? 'Too many attempts. Please request a new code.'
              : 'That code is incorrect. Please try again.',
          )
        }

        await rows(
          `UPDATE users SET password_hash = $2, email_verified = true, last_login_at = now(), updated_at = now()
            WHERE id = $1`,
          [user.id, await hashPassword(password)],
        )
        await rows(
          `UPDATE password_resets SET used_at = now()
            WHERE user_id = $1 AND purpose = 'member_setup' AND used_at IS NULL`,
          [user.id],
        )
        await logActivity({
          company_id: user.company_id,
          user_id: user.id,
          action: 'user.setup_completed',
          entity: 'user',
          entity_id: user.id,
          summary: `${user.full_name} completed first-time account setup`,
        })
        const updated = await one(`SELECT ${PUBLIC_USER_COLUMNS} FROM users WHERE id = $1`, [
          user.id,
        ])
        const companyRow = await one('SELECT * FROM companies WHERE id = $1', [user.company_id])
        return { user: updated ?? user, company: companyRow }
      },
    },

    /* ========================================================== companies */
    companies: {
      async list() {
        return rows('SELECT * FROM companies ORDER BY created_at')
      },
      async get(id) {
        return one('SELECT * FROM companies WHERE id = $1', [id])
      },
      async update(id, patch, actor) {
        await ensureSchema()
        const company = await one(
          `UPDATE companies SET
             name = COALESCE($2, name),
             email = COALESCE($3, email),
             phone = COALESCE($4, phone),
             address = COALESCE($5, address),
             city = COALESCE($6, city),
             country = COALESCE($7, country),
             logo_url = COALESCE($8, logo_url),
             currency = COALESCE($9, currency),
             timezone = COALESCE($10, timezone),
             members_see_all_rentals = COALESCE($11, members_see_all_rentals),
             members_edit_own_rentals = COALESCE($12, members_edit_own_rentals),
             members_manage_fleet = COALESCE($13, members_manage_fleet),
              password_reset_enabled = COALESCE($14, password_reset_enabled),
              logo_key = COALESCE($15, logo_key),
              representative_id = COALESCE($16, representative_id),
              updated_at = now()
           WHERE id = $1 RETURNING *`,
          [
            id,
            patch.name ?? null,
            patch.email ?? null,
            patch.phone ?? null,
            patch.address ?? null,
            patch.city ?? null,
            patch.country ?? null,
            patch.logo_url ?? null,
            patch.currency ?? null,
            patch.timezone ?? null,
            patch.members_see_all_rentals ?? null,
            patch.members_edit_own_rentals ?? null,
             patch.members_manage_fleet ?? null,
             patch.password_reset_enabled ?? null,
             patch.logo_key ?? null,
             patch.representative_id ?? null,
           ],
        )
        await logActivity({
          company_id: id,
          user_id: actor?.id || null,
          action: 'company.updated',
          entity: 'company',
          entity_id: id,
          summary: 'Updated company settings',
          metadata: { fields: Object.keys(patch) },
        })
        return company
      },
    },

    /* =============================================================== users */
    users: {
      async list({ companyId, role, status, search } = {}) {
        const f = filters().eq('company_id', companyId).eq('role', role).eq('status', status)
        if (search) {
          f.raw('(full_name ILIKE $1 OR email ILIKE $1 OR phone ILIKE $1)', [`%${search}%`])
        }
        return rows(
          `SELECT ${PUBLIC_USER_COLUMNS},
             (users.password_hash IS NOT NULL) AS has_password,
             (SELECT count(*)::int FROM rentals r WHERE r.created_by = users.id) AS rentals_captured
           FROM users${f.where()}
           ORDER BY full_name`,
          f.params,
        )
      },
      async get(id) {
        return one(`SELECT ${PUBLIC_USER_COLUMNS} FROM users WHERE id = $1`, [id])
      },
    },

    /* ================================================================ cars */
    cars: {
      async list({ companyId, status, category, search } = {}) {
        const f = filters().eq('c.company_id', companyId).eq('c.category', category)
        if (status && status !== 'all') f.eq('c.status', status)
        if (search) {
          f.raw(
            '(c.registration ILIKE $1 OR c.make ILIKE $1 OR c.model ILIKE $1 OR c.color ILIKE $1)',
            [`%${search}%`],
          )
        }
        const list = await rows(
          `SELECT c.*, to_jsonb(r) - 'company_id' AS current_rental
           FROM cars c
           LEFT JOIN LATERAL (
             SELECT * FROM rentals
             WHERE car_id = c.id AND status IN ('active','overdue')
             ORDER BY pickup_at DESC LIMIT 1
           ) r ON TRUE${f.where()}
           ORDER BY c.registration`,
          f.params,
        )
        const hydrated = await Promise.all(
          list.map(async (car) => ({
            ...shapeCar(car),
            current_rental: car.current_rental
              ? decorateRental(
                  await one(`${RENTAL_SELECT} WHERE r.id = $1`, [car.current_rental.id]),
                )
              : null,
          })),
        )
        return hydrated
      },

      async get(id) {
        const car = await one('SELECT * FROM cars WHERE id = $1', [id])
        return shapeCar(car)
      },

      async create(input, actor) {
        await ensureSchema()
        if (input.id) {
          const existing = await one('SELECT * FROM cars WHERE id = $1', [input.id])
          if (existing) return shapeCar(existing)
        }
        const registration = String(input.registration).trim().toUpperCase()
        const clash = await one(
          'SELECT id FROM cars WHERE company_id = $1 AND lower(registration) = lower($2)',
          [input.company_id, registration],
        )
        if (clash) throw new Error(`Registration ${registration} already exists in the fleet.`)
        const subLease = input.ownership === 'sub_lease'
        const maintenanceDays = normaliseIntervalDays(input.maintenance_interval_days)
        const car = await one(
          `INSERT INTO cars (id, company_id, make, model, year, registration, color, category,
                             daily_rate, daily_mileage_limit, status, photo_url, notes,
                              ownership, owner_first_name, owner_last_name, company_share_percent,
                              license_valid_from, license_valid_to,
                               insurance_valid_from, insurance_valid_to,
                               maintenance_interval_days, maintenance_due_on, photo_key)
            VALUES (COALESCE($1::uuid, gen_random_uuid()),$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,
                    $14,$15,$16,$17,$18::date,$19::date,$20::date,$21::date,$22::int,
                    CASE WHEN $22::int IS NULL THEN NULL ELSE current_date + $22::int END,$23)
           RETURNING *`,

          [
            input.id || null,
            input.company_id,
            input.make,
            input.model,
            Number(input.year),
            registration,
            input.color || null,
            input.category || 'sedan',
            Number(input.daily_rate) || 0,
            Number(input.daily_mileage_limit) || 0,
            input.status || 'available',
            input.photo_url || null,
            input.notes || null,
            subLease ? 'sub_lease' : 'owned',
            subLease ? String(input.owner_first_name || '').trim() : '',
            subLease ? String(input.owner_last_name || '').trim() : '',
            subLease ? sharePercent(input.company_share_percent) : 100,
            input.license_valid_from || null,
            input.license_valid_to || null,
            input.insurance_valid_from || null,
            input.insurance_valid_to || null,
            maintenanceDays,
            input.photo_key || null,
          ],
        )
        await logActivity({
          company_id: input.company_id,
          user_id: actor?.id || null,
          action: 'car.created',
          entity: 'car',
          entity_id: car.id,
          summary: `Added ${car.make} ${car.model} (${car.registration}) to the fleet`,
          metadata: {
            registration: car.registration,
            ownership: car.ownership,
            owner: ownerFullName(car),
            license_valid_to: car.license_valid_to,
          },
        })
        return shapeCar(car)
      },

      async update(id, patch, actor) {
        await ensureSchema()
        const previous = await one('SELECT * FROM cars WHERE id = $1', [id])
        if (!previous) throw new Error('Vehicle not found')
        if (patch.registration) {
          const clash = await one(
            'SELECT id FROM cars WHERE company_id = $1 AND lower(registration) = lower($2) AND id <> $3',
            [previous.company_id, patch.registration, id],
          )
          if (clash) throw new Error(`Registration ${patch.registration} already exists in the fleet.`)
        }
        const nextOwnership =
          patch.ownership !== undefined && patch.ownership !== null
            ? patch.ownership === 'sub_lease'
              ? 'sub_lease'
              : 'owned'
            : previous.ownership || 'owned'
        const subLease = nextOwnership === 'sub_lease'
        // Ownership is assigned rather than COALESCEd so that switching a
        // vehicle back to `owned` always clears the owner and restores the
        // company's share, whatever the client sent.
        const ownerFirst = subLease
          ? String(patch.owner_first_name ?? previous.owner_first_name ?? '').trim()
          : ''
        const ownerLast = subLease
          ? String(patch.owner_last_name ?? previous.owner_last_name ?? '').trim()
          : ''
        const share = subLease
          ? sharePercent(patch.company_share_percent ?? previous.company_share_percent, 0)
          : 100
        const validFrom =
          patch.license_valid_from === undefined
            ? previous.license_valid_from || null
            : patch.license_valid_from || null
        const validTo =
          patch.license_valid_to === undefined
            ? previous.license_valid_to || null
            : patch.license_valid_to || null
        const insuranceFrom =
          patch.insurance_valid_from === undefined
            ? previous.insurance_valid_from || null
            : patch.insurance_valid_from || null
        const insuranceTo =
          patch.insurance_valid_to === undefined
            ? previous.insurance_valid_to || null
            : patch.insurance_valid_to || null
        // Passing the existing value when the field was omitted keeps the
        // scheduled date; only a changed interval restarts the countdown.
        const maintenanceDays =
          patch.maintenance_interval_days === undefined
            ? normaliseIntervalDays(previous.maintenance_interval_days)
            : normaliseIntervalDays(patch.maintenance_interval_days)

        const car = await one(
          `UPDATE cars SET
             make = COALESCE($2, make),
             model = COALESCE($3, model),
             year = COALESCE($4, year),
             registration = COALESCE(upper($5), registration),
             color = COALESCE($6, color),
             category = COALESCE($7, category),
             daily_rate = COALESCE($8, daily_rate),
             daily_mileage_limit = COALESCE($9, daily_mileage_limit),
             status = COALESCE($10, status),
              photo_url = COALESCE($11, photo_url),
              photo_key = COALESCE($22, photo_key),
              notes = COALESCE($12, notes),
             ownership = $13,
             owner_first_name = $14,
             owner_last_name = $15,
             company_share_percent = $16,
              license_valid_from = $17::date,
              license_valid_to = $18::date,
              license_reminder_for = CASE WHEN license_valid_to IS DISTINCT FROM $18::date
                                          THEN NULL ELSE license_reminder_for END,
              insurance_valid_from = $19::date,
              insurance_valid_to = $20::date,
              maintenance_interval_days = $21::int,
              maintenance_due_on = CASE WHEN maintenance_interval_days IS DISTINCT FROM $21::int
                                        THEN CASE WHEN $21::int IS NULL THEN NULL
                                                  ELSE current_date + $21::int END
                                        ELSE maintenance_due_on END,
              maintenance_reminder_for = CASE WHEN maintenance_interval_days IS DISTINCT FROM $21::int
                                              THEN NULL ELSE maintenance_reminder_for END,
              updated_at = now()
            WHERE id = $1 RETURNING *`,

          [
            id,
            patch.make ?? null,
            patch.model ?? null,
            patch.year !== undefined ? Number(patch.year) : null,
            patch.registration ?? null,
            patch.color ?? null,
            patch.category ?? null,
            patch.daily_rate !== undefined ? Number(patch.daily_rate) : null,
            patch.daily_mileage_limit !== undefined ? Number(patch.daily_mileage_limit) : null,
            patch.status ?? null,
            patch.photo_url ?? null,
            patch.notes ?? null,
            nextOwnership,
            ownerFirst,
            ownerLast,
            share,
            validFrom,
            validTo,
            insuranceFrom,
            insuranceTo,
            maintenanceDays,
            patch.photo_key ?? null,
          ],
        )
        await logActivity({
          company_id: car.company_id,
          user_id: actor?.id || null,
          action: 'car.updated',
          entity: 'car',
          entity_id: id,
          summary:
            previous.status !== car.status
              ? `Moved ${car.make} ${car.model} (${car.registration}) to ${car.status}`
              : `Updated ${car.make} ${car.model} (${car.registration})`,
          metadata: {
            status: car.status,
            ownership: car.ownership,
            owner: ownerFullName(car),
            license_valid_to: car.license_valid_to,
          },
        })
        return shapeCar(car)
      },

      async remove(id, actor) {
        const car = await one('SELECT * FROM cars WHERE id = $1', [id])
        if (!car) throw new Error('Vehicle not found')
        const linked = await one('SELECT count(*)::int AS count FROM rentals WHERE car_id = $1', [id])
        if (num(linked.count) > 0) {
          throw new Error(
            `This vehicle has ${num(linked.count)} rental record(s). Mark it inactive instead of deleting it.`,
          )
        }
        await rows('DELETE FROM cars WHERE id = $1', [id])
        await logActivity({
          company_id: car.company_id,
          user_id: actor?.id || null,
          action: 'car.deleted',
          entity: 'car',
          entity_id: id,
          summary: `Removed ${car.make} ${car.model} (${car.registration}) from the fleet`,
        })
        return { removed: true }
      },

      async categories({ companyId }) {
        const result = await rows(
          'SELECT DISTINCT category FROM cars WHERE company_id = $1 ORDER BY category',
          [companyId],
        )
        return result.map((row) => row.category)
      },

      /**
       * Records the licence payment and restarts the Zinara window: the new
       * term runs for 90 days from `onDate`, the subscriber's own calendar day,
       * which the browser sends so the row is dated identically in the mock
       * build and in Neon (the function host's clock is UTC).
       */
      async renewLicense(id, onDate, actor) {
        await ensureSchema()
        const car = await one('SELECT * FROM cars WHERE id = $1', [id])
        if (!car) throw new Error('Vehicle not found')
        const start = /^\d{4}-\d{2}-\d{2}$/.test(String(onDate || '')) ? onDate : null
        const renewed = await one(
          `UPDATE cars
              SET license_valid_from = COALESCE($2::date, current_date),
                  license_valid_to = COALESCE($2::date, current_date) + $3::int * interval '1 day',
                  license_reminder_for = NULL,
                  license_renewed_at = now(),
                  updated_at = now()
            WHERE id = $1
            RETURNING *`,
          [id, start, LICENSE_RENEWAL_DAYS],
        )
        await logActivity({
          company_id: car.company_id,
          user_id: actor?.id || null,
          action: 'car.license_renewed',
          entity: 'car',
          entity_id: id,
          summary: `Subscribed to a new Zinara licence for ${car.registration} — valid to ${renewed.license_valid_to}`,
          metadata: { valid_to: renewed.license_valid_to, days: LICENSE_RENEWAL_DAYS },
        })
        return shapeCar(renewed)
      },
    },

    /* ========================================================== customers */
    customers: {
      async list({ companyId, search } = {}) {
        const params = [companyId]
        let text = `SELECT c.*,
             (SELECT count(*)::int FROM rentals r WHERE r.customer_id = c.id AND r.status <> 'cancelled') AS rentals,
             COALESCE((SELECT SUM(r.total_amount
                 + COALESCE((SELECT SUM((x->>'amount')::numeric)
                             FROM jsonb_array_elements(r.additional_charges) AS x), 0))
                 FROM rentals r WHERE r.customer_id = c.id AND r.status <> 'cancelled'), 0)::float AS spend,
             (SELECT max(r.pickup_at) FROM rentals r WHERE r.customer_id = c.id) AS last_rental
           FROM customers c WHERE c.company_id = $1`
        if (search) {
          params.push(`%${search}%`)
          text += ` AND (full_name ILIKE $2 OR phone ILIKE $2 OR email ILIKE $2 OR id_number ILIKE $2 OR driver_license ILIKE $2)`
        }
        const list = await rows(`${text} ORDER BY c.full_name`, params)
        return list.map((customer) => ({ ...customer, spend: num(customer.spend) }))
      },

      async get(id) {
        return one('SELECT * FROM customers WHERE id = $1', [id])
      },

      async create(input, actor) {
        await ensureSchema()
        if (input.id) {
          const existing = await one('SELECT * FROM customers WHERE id = $1', [input.id])
          if (existing) return existing
        }
        const customer = await one(
          `INSERT INTO customers (id, company_id, full_name, phone, email, id_number, driver_license, id_document_key, address, notes)
           VALUES (COALESCE($1::uuid, gen_random_uuid()),$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
          [
            input.id || null,
            input.company_id,
            input.full_name,
            input.phone || null,
            input.email || null,
            input.id_number || null,
            input.driver_license || null,
            input.id_document_key || null,
            input.address || null,
            input.notes || null,
          ],
        )
        await logActivity({
          company_id: input.company_id,
          user_id: actor?.id || null,
          action: 'customer.created',
          entity: 'customer',
          entity_id: customer.id,
          summary: `Added customer ${customer.full_name}`,
        })
        return customer
      },

      async update(id, patch, actor) {
        await ensureSchema()
        const customer = await one(
          `UPDATE customers SET
             full_name = COALESCE($2, full_name),
             phone = COALESCE($3, phone),
             email = COALESCE($4, email),
             id_number = COALESCE($5, id_number),
             driver_license = COALESCE($6, driver_license),
             address = COALESCE($7, address),
              notes = COALESCE($8, notes),
              id_document_key = COALESCE($9, id_document_key),
              updated_at = now()
           WHERE id = $1 RETURNING *`,
          [
            id,
            patch.full_name ?? null,
            patch.phone ?? null,
            patch.email ?? null,
            patch.id_number ?? null,
            patch.driver_license ?? null,
            patch.address ?? null,
            patch.notes ?? null,
            patch.id_document_key ?? null,
          ],
        )
        if (!customer) throw new Error('Customer not found')
        await logActivity({
          company_id: customer.company_id,
          user_id: actor?.id || null,
          action: 'customer.updated',
          entity: 'customer',
          entity_id: id,
          summary: `Updated customer ${customer.full_name}`,
        })
        return customer
      },

      async remove(id, actor) {
        const customer = await one('SELECT * FROM customers WHERE id = $1', [id])
        if (!customer) throw new Error('Customer not found')
        const linked = await one(
          'SELECT count(*)::int AS count FROM rentals WHERE customer_id = $1',
          [id],
        )
        if (num(linked.count) > 0) {
          throw new Error(`This customer has ${num(linked.count)} rental record(s) and cannot be deleted.`)
        }
        await rows('DELETE FROM customers WHERE id = $1', [id])
        await logActivity({
          company_id: customer.company_id,
          user_id: actor?.id || null,
          action: 'customer.deleted',
          entity: 'customer',
          entity_id: id,
          summary: `Deleted customer ${customer.full_name}`,
        })
        return { removed: true }
      },

      async history(customerId, { companyId } = {}) {
        const f = filters().eq('r.customer_id', customerId).eq('r.company_id', companyId)
        const list = await rows(`${RENTAL_SELECT}${f.where()} ORDER BY r.pickup_at DESC`, f.params)
        return list.map((rental) =>
          decorateRental({ ...rental, payments: (rental.payments || []).map(shapePaymentRow) }),
        )
      },
    },

    /* ============================================================ rentals */
    rentals: {
      async list({
        companyId,
        status,
        search,
        from,
        to,
        carId,
        customerId,
        createdBy,
        limit,
      } = {}) {
        const f = filters()
          .eq('r.company_id', companyId)
          .eq('r.car_id', carId)
          .eq('r.customer_id', customerId)
          .eq('r.created_by', createdBy)
          .op('r.expected_return_at', '>=', from)
          .op('r.pickup_at', '<=', to)

        if (status === 'overdue') {
          f.raw(`(r.status::text IN ('active','booked','overdue') AND r.actual_return_at IS NULL AND r.expected_return_at < now())`)
        } else if (status && status !== 'all') {
          f.raw('r.status::text = $1', [status])
        }

        if (search) {
          f.raw(
            `(r.reference ILIKE $1 OR r.notes ILIKE $1
              OR cu.full_name ILIKE $1 OR cu.phone ILIKE $1
              OR c.registration ILIKE $1
              OR (c.make || ' ' || c.model) ILIKE $1)`,
            [`%${search}%`],
          )
        }

        const text = `${RENTAL_SELECT}${f.where()}
          ORDER BY r.pickup_at DESC${limit ? ` LIMIT ${Number(limit)}` : ''}`

        const list = await rows(text, f.params)
        return list.map((rental) =>
          decorateRental({ ...rental, payments: (rental.payments || []).map(shapePaymentRow) }),
        )
      },

      async get(id, { companyId } = {}) {
        const f = filters().eq('r.id', id).eq('r.company_id', companyId)
        const rental = await one(`${RENTAL_SELECT}${f.where()}`, f.params)
        if (!rental) return null
        return decorateRental({
          ...rental,
          payments: (rental.payments || []).map(shapePaymentRow),
        })
      },

      async photos(id, { companyId } = {}) {
        const f = filters().eq('rental_id', id).eq('company_id', companyId)
        return rows(
          `SELECT id, rental_id, phase, slot, label, data_url, object_key, width, height, captured_at
           FROM rental_photos${f.where()}
           ORDER BY CASE phase WHEN 'pickup' THEN 0 ELSE 1 END, slot`,
          f.params,
        )
      },

      async create(input, actor) {
        if (input.id) {
          const existing = await one('SELECT id FROM rentals WHERE id = $1', [input.id])
          if (existing) return this.get(input.id, { companyId: input.company_id })
        }
        let startMileage = null
        if (input.start_mileage !== undefined && input.start_mileage !== null && input.start_mileage !== '') {
          const parsed = Number(input.start_mileage)
          if (!Number.isFinite(parsed) || parsed < 0) {
            throw new Error('Enter the vehicle mileage at pickup.')
          }
          startMileage = Math.trunc(parsed)
        } else if (!input.advance_booking) {
          throw new Error('Enter the vehicle mileage at pickup.')
        }
        let expectedKmPerDay = null
        if (
          input.expected_km_per_day !== undefined &&
          input.expected_km_per_day !== null &&
          input.expected_km_per_day !== ''
        ) {
          const parsed = Number(input.expected_km_per_day)
          if (!Number.isFinite(parsed) || parsed <= 0) {
            throw new Error('Enter the expected kilometres per day for this rental.')
          }
          expectedKmPerDay = Math.trunc(parsed)
        } else if (!input.advance_booking) {
          throw new Error('Enter the expected kilometres per day for this rental.')
        }
        const fuel =
          input.advance_booking && !input.fuel_level
            ? { fuel_level: null, fuel_bars: null }
            : normaliseFuel(input)
        const pickupPhotos = normalisePhotos(input.pickup_photos, 'pickup', true)
        const car = await one('SELECT * FROM cars WHERE id = $1', [input.car_id])
        if (!car) throw new Error('Vehicle not found')
        if (car.status === 'maintenance' || car.status === 'inactive') {
          throw new Error(`${car.registration} is ${car.status} and cannot be rented out.`)
        }
        if (car.status === 'rented') {
          const activeRental = await one(
            `SELECT reference, expected_return_at FROM rentals
             WHERE car_id = $1 AND status::text IN ('active','booked','overdue')
               AND $2::timestamptz < expected_return_at
               AND $3::timestamptz > pickup_at
             LIMIT 1`,
            [car.id, input.pickup_at, input.expected_return_at],
          )
          if (activeRental) {
            throw new Error(
              `${car.registration} is already on rental ${activeRental.reference} until ${activeRental.expected_return_at}.`,
            )
          }
        }
        const clash = await one(
          `SELECT reference, expected_return_at FROM rentals
           WHERE car_id = $1 AND status::text IN ('active','booked','overdue')
             AND $2::timestamptz < expected_return_at
             AND $3::timestamptz > pickup_at
           LIMIT 1`,
          [car.id, input.pickup_at, input.expected_return_at],
        )
        if (clash) {
          throw new Error(
            `${car.registration} is already on rental ${clash.reference} until ${clash.expected_return_at}.`,
          )
        }

        const days = Math.max(1, daysBetween(input.pickup_at, input.expected_return_at))
        const dailyRate = Number(input.daily_rate ?? car.daily_rate) || 0
        const year = new Date().getFullYear()
        const highest = await one(
          `SELECT coalesce(max(substring(reference from '[0-9]+$')::int), 0) AS value
           FROM rentals WHERE company_id = $1 AND reference LIKE $2`,
          [car.company_id, `RNT-${year}-%`],
        )
        const reference =
          input.reference || `RNT-${year}-${String(num(highest?.value) + 1).padStart(4, '0')}`

        await ensureSchema()
        const rental = await one(
          `INSERT INTO rentals (id, company_id, car_id, customer_id, created_by, reference, pickup_at,
                                expected_return_at, daily_rate, expected_km_per_day, days, total_amount,
                                deposit_amount, additional_charges, status, start_mileage, fuel_level,
                                fuel_bars, notes)
           VALUES (COALESCE($1::uuid, gen_random_uuid()),$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$19,$15,$16,$17,$18)
           RETURNING *`,
          [
            input.id || null,
            car.company_id,
            car.id,
            input.customer_id,
            actor?.id || input.created_by,
            reference,
            input.pickup_at,
            input.expected_return_at,
            dailyRate,
            expectedKmPerDay,
            days,
            Number(input.total_amount ?? dailyRate * days) || 0,
            Number(input.deposit_amount) || 0,
            JSON.stringify(Array.isArray(input.additional_charges) ? input.additional_charges : []),
            startMileage,
            fuel.fuel_level,
            fuel.fuel_bars,
            input.notes || null,
            input.advance_booking ? 'booked' : 'active',
          ],
        )
        if (!input.advance_booking) {
          await rows(`UPDATE cars SET status = 'rented', updated_at = now() WHERE id = $1`, [car.id])
        }
        await storePhotos(rental.id, rental.company_id, 'pickup', pickupPhotos)

        if (Number(input.amount_paid) > 0) {
          await rows(
            `INSERT INTO payments (company_id, rental_id, amount, method, note, received_by)
             VALUES ($1,$2,$3,$4,$5,$6)`,
            [
              rental.company_id,
              rental.id,
              Number(input.amount_paid),
              input.payment_method || 'cash',
              'Deposit / initial payment at booking',
              actor?.id || input.created_by,
            ],
          )
        }

        const customer = await one('SELECT full_name FROM customers WHERE id = $1', [
          input.customer_id,
        ])
        await logActivity({
          company_id: rental.company_id,
          user_id: actor?.id || null,
          action: 'rental.created',
          entity: 'rental',
          entity_id: rental.id,
          summary: `Captured rental ${rental.reference} for ${customer?.full_name ?? 'customer'} (${car.make} ${car.model})`,
          metadata: { reference, total: rental.total_amount },
        })
        return this.get(rental.id)
      },

      async update(id, patch, actor) {
        await ensureSchema()
        const current = await one('SELECT * FROM rentals WHERE id = $1', [id])
        if (!current) throw new Error('Rental not found')
        const pickup = patch.pickup_at ?? current.pickup_at
        const expected = patch.expected_return_at ?? current.expected_return_at
        if (
          patch.expected_km_per_day !== undefined &&
          patch.expected_km_per_day !== null &&
          patch.expected_km_per_day !== ''
        ) {
          const perDay = Number(patch.expected_km_per_day)
          if (!Number.isFinite(perDay) || perDay <= 0) {
            throw new Error('Enter the expected kilometres per day for this rental.')
          }
        }
        const fuel = patch.fuel_level !== undefined ? normaliseFuel(patch) : null

        const updated = await one(
          `UPDATE rentals SET
             car_id = COALESCE($2, car_id),
             customer_id = COALESCE($3, customer_id),
             pickup_at = COALESCE($4, pickup_at),
             expected_return_at = COALESCE($5, expected_return_at),
             daily_rate = COALESCE($6, daily_rate),
             days = COALESCE($7, days),
             total_amount = COALESCE($8, total_amount),
             deposit_amount = COALESCE($9, deposit_amount),
             additional_charges = COALESCE($10::jsonb, additional_charges),
             status = COALESCE($11, status),
             notes = COALESCE($12, notes),
             start_mileage = COALESCE($13, start_mileage),
             expected_km_per_day = COALESCE($14, expected_km_per_day),
             fuel_level = COALESCE($15, fuel_level),
             fuel_bars = CASE WHEN COALESCE($15, fuel_level) = 'bars'
                              THEN COALESCE($16, fuel_bars)
                              ELSE NULL END,
             updated_at = now()
           WHERE id = $1 RETURNING *`,
          [
            id,
            patch.car_id ?? null,
            patch.customer_id ?? null,
            patch.pickup_at ?? null,
            patch.expected_return_at ?? null,
            patch.daily_rate !== undefined ? Number(patch.daily_rate) : null,
            daysBetween(pickup, expected),
            patch.total_amount !== undefined ? Number(patch.total_amount) : null,
            patch.deposit_amount !== undefined ? Number(patch.deposit_amount) : null,
            patch.additional_charges ? JSON.stringify(patch.additional_charges) : null,
            patch.status ?? null,
            patch.notes ?? null,
            patch.start_mileage !== undefined && patch.start_mileage !== null && patch.start_mileage !== ''
              ? Number(patch.start_mileage)
              : null,
            patch.expected_km_per_day !== undefined &&
            patch.expected_km_per_day !== null &&
            patch.expected_km_per_day !== ''
              ? Number(patch.expected_km_per_day)
              : null,
            fuel ? fuel.fuel_level : null,
            fuel ? fuel.fuel_bars : null,
          ],
        )

        if (patch.car_id && patch.car_id !== current.car_id) {
          await rows(
            `UPDATE cars SET status = 'available' WHERE id = $1 AND status = 'rented'`,
            [current.car_id],
          )
        }
        if (updated.status === 'active' || updated.status === 'overdue') {
          await rows(`UPDATE cars SET status = 'rented', updated_at = now() WHERE id = $1`, [
            updated.car_id,
          ])
        } else if (updated.status === 'completed' || updated.status === 'cancelled') {
          await rows(
            `UPDATE cars SET status = 'available', updated_at = now()
             WHERE id = $1 AND status = 'rented'
               AND NOT EXISTS (
                 SELECT 1 FROM rentals
                 WHERE car_id = $1 AND id <> $2 AND status IN ('active','overdue')
               )`,
            [updated.car_id, updated.id],
          )
        }

        await logActivity({
          company_id: updated.company_id,
          user_id: actor?.id || null,
          action: 'rental.updated',
          entity: 'rental',
          entity_id: id,
          summary: `Updated rental ${updated.reference}`,
          metadata: { fields: Object.keys(patch) },
        })
        return this.get(id)
      },

      async returnCar(
        id,
        { actual_return_at, additional_charges, notes, end_mileage, return_photos, damage_report },
        actor,
      ) {
        const current = await one('SELECT * FROM rentals WHERE id = $1', [id])
        if (!current) throw new Error('Rental not found')
        if (current.actual_return_at) throw new Error('This rental has already been closed.')

        let endMileage = null
        if (end_mileage !== null && end_mileage !== undefined && end_mileage !== '') {
          endMileage = Number(end_mileage)
          if (!Number.isFinite(endMileage) || endMileage < 0) {
            throw new Error('The return mileage must be zero or more.')
          }
          if (current.start_mileage != null && endMileage < num(current.start_mileage)) {
            throw new Error('The return mileage must not be less than the pickup mileage.')
          }
        }
        const pickupRows = await rows(
          `SELECT slot FROM rental_photos WHERE rental_id = $1 AND phase = 'pickup'`,
          [id],
        )
        const baselineComplete =
          pickupRows.length === 8 &&
          new Set(pickupRows.map((photo) => Number(photo.slot))).size === 8
        const returnPhotos = normalisePhotos(return_photos, 'return', !baselineComplete)

        const returnedAt = actual_return_at || new Date().toISOString()
        const days = Math.max(1, daysBetween(current.pickup_at, returnedAt))
        const lateDays = Math.max(0, daysBetween(current.expected_return_at, returnedAt) - 1)
        const charges = Array.isArray(additional_charges)
          ? additional_charges
          : (current.additional_charges ?? [])
        if (lateDays > 0 && !charges.some((charge) => /late/i.test(charge.label ?? ''))) {
          charges.push({
            label: `Late return fee (${lateDays} day${lateDays > 1 ? 's' : ''})`,
            amount: Math.round(num(current.daily_rate) * 0.5 * lateDays),
          })
        }
        const mileage = excessMileageInfo(
          { ...current, end_mileage: endMileage },
          days,
        )
        const mileageCharge = excessMileageCharge(mileage)
        if (
          mileageCharge &&
          !charges.some((charge) => /(excess|mileage)/i.test(charge.label ?? ''))
        ) {
          charges.push(mileageCharge)
        }

        await rows(
          `UPDATE rentals SET actual_return_at = $2, days = $3, total_amount = $4,
                              additional_charges = $5::jsonb, status = 'completed',
                              end_mileage = $7,
                              notes = COALESCE($6, notes),
                              damage_report = $8::jsonb, updated_at = now()
           WHERE id = $1`,
          [
            id,
            returnedAt,
            days,
            num(current.daily_rate) * days,
            JSON.stringify(charges),
            notes ?? null,
            endMileage,
            damage_report ? JSON.stringify(damage_report) : null,
          ],
        )
        await rows(
          `UPDATE cars SET status = 'available', mileage = COALESCE($2, mileage), updated_at = now() WHERE id = $1`,
          [current.car_id, endMileage],
        )
        await storePhotos(id, current.company_id, 'return', returnPhotos)

        const car = await one('SELECT make, model, registration FROM cars WHERE id = $1', [
          current.car_id,
        ])
        await logActivity({
          company_id: current.company_id,
          user_id: actor?.id || null,
          action: 'rental.returned',
          entity: 'rental',
          entity_id: id,
          summary: `Returned ${car ? `${car.make} ${car.model} ${car.registration}` : 'vehicle'} for rental ${current.reference}`,
          metadata: {
            reference: current.reference,
            days,
            lateDays,
            excessMileageKm: mileage?.excess_km ?? 0,
            excessMileageCharge: mileageCharge?.amount ?? 0,
            damageDetected: Boolean(damage_report?.damage_detected),
            damageConfidence: damage_report?.confidence ?? 0,
          },
        })
        return this.get(id)
      },

      /** See the mock repository: extending never asks for mileage or photos. */
      async extend(id, { expected_return_at }, actor) {
        const current = await one('SELECT * FROM rentals WHERE id = $1', [id])
        if (!current) throw new Error('Rental not found')
        if (current.actual_return_at || !['active', 'overdue'].includes(current.status)) {
          throw new Error('The rental must still be open to extend it.')
        }

        const quote = extensionQuote(
          {
            ...current,
            additional_charges: Array.isArray(current.additional_charges)
              ? current.additional_charges
              : JSON.parse(current.additional_charges || '[]'),
          },
          expected_return_at,
        )
        if (!quote) throw new Error('The new return date must be after the current due date.')

        const previousDue = current.expected_return_at
        const note = `Extended to ${String(expected_return_at).slice(0, 10)} (+${
          quote.extraDays
        } day${quote.extraDays === 1 ? '' : 's'}, +${quote.extensionFee}).`
        await rows(
          `UPDATE rentals SET expected_return_at = $2, days = $3, total_amount = $4,
                              status = 'active', notes = $5, updated_at = now()
            WHERE id = $1`,
          [
            id,
            expected_return_at,
            quote.totalDays,
            quote.newBase,
            note + (current.notes ? `\n${current.notes}` : ''),
          ],
        )

        await logActivity({
          company_id: current.company_id,
          user_id: actor?.id || null,
          action: 'rental.extended',
          entity: 'rental',
          entity_id: id,
          summary: `Extended rental ${current.reference} ${note}`,
          metadata: {
            reference: current.reference,
            previous_due: previousDue,
            expected_return_at,
            extra_days: quote.extraDays,
            amount: quote.extensionFee,
          },
        })
        return this.get(id)
      },

      async cancel(id, reason, actor) {
        const current = await one('SELECT * FROM rentals WHERE id = $1', [id])
        if (!current) throw new Error('Rental not found')
        if (current.actual_return_at) throw new Error('A completed rental cannot be cancelled.')
        const note = reason
          ? `${current.notes ? `${current.notes}\n` : ''}Cancelled: ${reason}`
          : current.notes
        await rows(`UPDATE rentals SET status = 'cancelled', notes = $2, updated_at = now() WHERE id = $1`, [
          id,
          note,
        ])
        await rows(
          `UPDATE cars SET status = 'available', updated_at = now()
           WHERE id = $1 AND status = 'rented'`,
          [current.car_id],
        )
        await logActivity({
          company_id: current.company_id,
          user_id: actor?.id || null,
          action: 'rental.cancelled',
          entity: 'rental',
          entity_id: id,
          summary: `Cancelled rental ${current.reference}${reason ? ` — ${reason}` : ''}`,
        })
        return this.get(id)
      },

      async remove(id, actor) {
        const current = await one('SELECT * FROM rentals WHERE id = $1', [id])
        if (!current) throw new Error('Rental not found')
        await rows('DELETE FROM rentals WHERE id = $1', [id])
        await logActivity({
          company_id: current.company_id,
          user_id: actor?.id || null,
          action: 'rental.deleted',
          entity: 'rental',
          entity_id: id,
          summary: `Deleted rental ${current.reference}`,
        })
        return { removed: true }
      },
    },

    /* =========================================================== payments */
    payments: {
      async list({ companyId, rentalId, method, from, to } = {}) {
        const f = filters()
          .eq('p.company_id', companyId)
          .eq('p.rental_id', rentalId)
          .eq('p.method', method)
          .op('p.received_at', '>=', from)
          .op('p.received_at', '<=', to)
        const list = await rows(
          `SELECT p.*, r.reference AS rental_reference, cu.full_name AS customer_name,
                  (c.make || ' ' || c.model) AS car_label,
                  to_jsonb(u.*) - 'company_id' - 'password_hash' AS received_by_user
           FROM payments p
           LEFT JOIN rentals r   ON r.id = p.rental_id
           LEFT JOIN customers cu ON cu.id = r.customer_id
           LEFT JOIN cars c      ON c.id = r.car_id
           LEFT JOIN users u     ON u.id = p.received_by
           ${f.where()}
           ORDER BY p.received_at DESC`,
          f.params,
        )
        return list.map(shapePaymentRow)
      },

      async create({ id, companyId, rental_id, amount, method, reference, note }, actor) {
        if (id) {
          const existing = await one('SELECT * FROM payments WHERE id = $1', [id])
          if (existing) return shapePaymentRow(existing)
        }
        const rental = await one('SELECT * FROM rentals WHERE id = $1', [rental_id])
        if (!rental) throw new Error('Rental not found')
        const value = Number(amount)
        if (!(value > 0)) throw new Error('Payment amount must be greater than zero.')
        const payment = await one(
          `INSERT INTO payments (id, company_id, rental_id, amount, method, reference, note, received_by)
           VALUES (COALESCE($1::uuid, gen_random_uuid()),$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
          [
            id || null,
            companyId || rental.company_id,
            rental_id,
            value,
            method || 'cash',
            reference || null,
            note || null,
            actor?.id || null,
          ],
        )
        await logActivity({
          company_id: payment.company_id,
          user_id: actor?.id || null,
          action: 'payment.recorded',
          entity: 'payment',
          entity_id: payment.id,
          summary: `Recorded ${payment.method} payment on rental ${rental.reference}`,
          metadata: { amount: value, method: payment.method, reference: rental.reference },
        })
        return shapePaymentRow(payment)
      },

      async remove(id, actor) {
        const payment = await one('SELECT * FROM payments WHERE id = $1', [id])
        if (!payment) throw new Error('Payment not found')
        await rows('DELETE FROM payments WHERE id = $1', [id])
        await logActivity({
          company_id: payment.company_id,
          user_id: actor?.id || null,
          action: 'payment.deleted',
          entity: 'payment',
          entity_id: id,
          summary: 'Removed a payment record',
          metadata: { amount: payment.amount },
        })
        return { removed: true }
      },
    },

    /* =========================================================== cashbook */
    cashbook: {
      async list({ companyId, direction, scope, carId, from, to } = {}) {
        const f = filters()
          .eq('e.company_id', companyId)
          .eq('e.direction', direction)
          .eq('e.expense_scope', scope)
          .eq('e.car_id', carId)
          .op('e.occurred_at', '>=', from)
          .op('e.occurred_at', '<=', to)
        const list = await rows(
          `SELECT e.*, (c.make || ' ' || c.model) AS car_label, c.registration AS car_registration,
                  to_jsonb(u.*) - 'company_id' - 'password_hash' AS recorded_by_user
           FROM cashbook_entries e
           LEFT JOIN cars c ON c.id = e.car_id
           LEFT JOIN users u ON u.id = e.recorded_by
           ${f.where()}
           ORDER BY e.occurred_at DESC`,
          f.params,
        )
        return list.map((entry) => ({ ...entry, amount: num(entry.amount) }))
      },

      async create(input, actor) {
        if (input.id) {
          const existing = await one('SELECT * FROM cashbook_entries WHERE id = $1', [input.id])
          if (existing) return { ...existing, amount: num(existing.amount) }
        }
        const direction = input.direction === 'inflow' ? 'inflow' : 'expense'
        const value = Number(input.amount)
        if (!(value > 0)) throw new Error('Amount must be greater than zero.')
        if (!String(input.category || '').trim()) throw new Error('Choose a category.')

        // An inflow is never scoped to a vehicle; a fleet expense must be.
        let scope = direction === 'inflow' ? 'company' : (input.expense_scope || 'company')
        let carId = null
        if (direction === 'expense' && scope === 'fleet') {
          const car = await one('SELECT id FROM cars WHERE id = $1 AND company_id = $2', [
            input.car_id,
            input.company_id,
          ])
          if (!car) throw new Error('Vehicle not found.')
          carId = car.id
        } else {
          scope = 'company'
        }

        const entry = await one(
          `INSERT INTO cashbook_entries
             (id, company_id, direction, expense_scope, car_id, category, description,
              amount, method, reference, occurred_at, recorded_by)
           VALUES (COALESCE($1::uuid, gen_random_uuid()),$2,$3,$4,$5,$6,$7,$8,$9,$10,COALESCE($11::timestamptz, now()),$12)
           RETURNING *`,
          [
            input.id || null,
            input.company_id,
            direction,
            scope,
            carId,
            String(input.category).trim(),
            input.description || null,
            value,
            input.method || 'cash',
            input.reference || null,
            input.occurred_at || null,
            actor?.id || null,
          ],
        )
        await logActivity({
          company_id: entry.company_id,
          user_id: actor?.id || null,
          action: direction === 'inflow' ? 'cashbook.inflow' : 'cashbook.expense',
          entity: 'cashbook',
          entity_id: entry.id,
          summary:
            direction === 'inflow'
              ? `Recorded cashbook inflow ${entry.category} (${value})`
              : `Recorded ${scope === 'fleet' ? 'fleet' : 'company'} expense ${entry.category} (${value})`,
          metadata: { amount: value, scope },
        })
        return { ...entry, amount: num(entry.amount) }
      },

      async remove(id, actor) {
        const entry = await one('SELECT * FROM cashbook_entries WHERE id = $1', [id])
        if (!entry) throw new Error('Entry not found.')
        await rows('DELETE FROM cashbook_entries WHERE id = $1', [id])
        await logActivity({
          company_id: entry.company_id,
          user_id: actor?.id || null,
          action: 'cashbook.deleted',
          entity: 'cashbook',
          entity_id: id,
          summary: 'Removed a cashbook entry',
          metadata: { amount: num(entry.amount) },
        })
        return { removed: true }
      },
    },

    /* =========================================================== activity */
    activity: {
      async list({ companyId, userId, action, search, limit = 200 } = {}) {
        const f = filters().eq('a.company_id', companyId).eq('a.user_id', userId)
        if (action && action !== 'all') f.raw('a.action LIKE $1', [`${action}%`])
        if (search) f.raw('(a.summary ILIKE $1 OR a.action ILIKE $1)', [`%${search}%`])
        const list = await rows(
          `SELECT a.*, to_jsonb(u.*) - 'company_id' - 'password_hash' AS user
           FROM activity_log a
           LEFT JOIN users u ON u.id = a.user_id
           ${f.where()}
           ORDER BY a.created_at DESC
           LIMIT $${f.params.push(Number(limit))}`,
          f.params,
        )
        return list
      },
    },

    /* ============================================================ reports */
    reports: {
      async dashboard(companyId) {
        const [
          company,
          counts,
          money,
          overdueRows,
          dueSoonRows,
          upcomingRows,
          recentRows,
          activityRows,
          licenseRows,
        ] = await Promise.all([
            one('SELECT * FROM companies WHERE id = $1', [companyId]),
            one(
              `SELECT
                 (SELECT count(*)::int FROM cars WHERE company_id = $1) AS cars_total,
                 (SELECT count(*)::int FROM cars WHERE company_id = $1 AND status = 'available') AS cars_available,
                 (SELECT count(*)::int FROM cars WHERE company_id = $1 AND status = 'rented') AS cars_rented,
                 (SELECT count(*)::int FROM cars WHERE company_id = $1 AND status = 'maintenance') AS cars_maintenance,
                 (SELECT count(*)::int FROM cars WHERE company_id = $1 AND status = 'inactive') AS cars_inactive,
                 (SELECT count(*)::int FROM rentals WHERE company_id = $1) AS rentals_total,
                 (SELECT count(*)::int FROM rentals WHERE company_id = $1 AND status = 'active') AS rentals_active,
                 (SELECT count(*)::int FROM rentals WHERE company_id = $1 AND status = 'completed') AS rentals_completed,
                 (SELECT count(*)::int FROM rentals WHERE company_id = $1 AND status = 'cancelled') AS rentals_cancelled,
                 (SELECT count(*)::int FROM customers WHERE company_id = $1) AS customers_total,
                 (SELECT count(*)::int FROM users WHERE company_id = $1 AND role = 'member' AND status = 'active') AS members_active`,
              [companyId],
            ),
            one(
              `SELECT
                 COALESCE((SELECT SUM(amount) FROM payments
                           WHERE company_id = $1 AND received_at >= date_trunc('month', now())), 0)::float AS revenue_this_month,
                 COALESCE((SELECT SUM(amount) FROM payments WHERE company_id = $1), 0)::float AS revenue_total,
                 COALESCE((SELECT SUM(billed) FROM (
                     SELECT r.total_amount
                       + COALESCE((SELECT SUM((c->>'amount')::numeric)
                                   FROM jsonb_array_elements(r.additional_charges) AS c), 0) AS billed
                     FROM rentals r WHERE company_id = $1 AND status <> 'cancelled'
                   ) s), 0)::float AS billed_total,
                 COALESCE((SELECT SUM(balance) FROM rentals_with_balance
                           WHERE company_id = $1 AND status <> 'cancelled'), 0)::float AS outstanding,
                 COALESCE((SELECT SUM(deposit_amount) FROM rentals
                           WHERE company_id = $1 AND status = 'active'), 0)::float AS deposits_held`,
              [companyId],
            ),
            rows(
              `${RENTAL_SELECT} WHERE r.company_id = $1
                AND r.status::text IN ('active','booked','overdue') AND r.actual_return_at IS NULL
                AND r.expected_return_at < now()
                ORDER BY r.expected_return_at`,
              [companyId],
            ),
            rows(
              `${RENTAL_SELECT} WHERE r.company_id = $1
                AND r.status = 'active' AND r.actual_return_at IS NULL
                AND r.expected_return_at BETWEEN now() AND now() + interval '1 day'
                ORDER BY r.expected_return_at`,
              [companyId],
            ),
            rows(
              `${RENTAL_SELECT} WHERE r.company_id = $1 AND r.status = 'active'
                AND r.actual_return_at IS NULL AND r.expected_return_at >= now()
                ORDER BY r.expected_return_at LIMIT 6`,
              [companyId],
            ),
            rows(`${RENTAL_SELECT} WHERE r.company_id = $1 ORDER BY r.created_at DESC LIMIT 6`, [
              companyId,
            ]),
            rows(
              `SELECT a.*, to_jsonb(u.*) - 'company_id' - 'password_hash' AS user
               FROM activity_log a LEFT JOIN users u ON u.id = a.user_id
               WHERE a.company_id = $1 ORDER BY a.created_at DESC LIMIT 8`,
              [companyId],
            ),
            // Zinara licences at or past the warning window, soonest first.
            rows(
              `SELECT id, registration, make, model, ownership, owner_first_name, owner_last_name,
                      license_valid_from, license_valid_to, license_renewed_at,
                      (license_valid_to - current_date)::int AS days_left
                 FROM cars
                WHERE company_id = $1
                  AND license_valid_to IS NOT NULL
                  AND license_valid_to <= current_date + $2::int
                ORDER BY license_valid_to`,
              [companyId, LICENSE_WARNING_DAYS],
            ),
          ])

        const shape = (rental) =>
          decorateRental({ ...rental, payments: (rental.payments || []).map(shapePaymentRow) })

        const shapeLicense = (row) => ({
          id: row.id,
          registration: row.registration,
          make: row.make,
          model: row.model,
          ownership: row.ownership || 'owned',
          owner: ownerFullName(row),
          license_valid_from: row.license_valid_from || null,
          license_valid_to: row.license_valid_to || null,
          license_renewed_at: row.license_renewed_at || null,
          days_left: num(row.days_left),
        })

        return {
          currency: company?.currency || 'USD',
          counts: {
            ...counts,
            cars_total: num(counts.cars_total),
            cars_available: num(counts.cars_available),
            cars_rented: num(counts.cars_rented),
            cars_maintenance: num(counts.cars_maintenance),
            cars_inactive: num(counts.cars_inactive),
            rentals_total: num(counts.rentals_total),
            rentals_active: num(counts.rentals_active),
            rentals_overdue: overdueRows.length,
            rentals_completed: num(counts.rentals_completed),
            rentals_cancelled: num(counts.rentals_cancelled),
            customers_total: num(counts.customers_total),
            members_active: num(counts.members_active),
          },
          money: {
            revenue_this_month: num(money.revenue_this_month),
            revenue_total: num(money.revenue_total),
            billed_total: num(money.billed_total),
            outstanding: num(money.outstanding),
            deposits_held: num(money.deposits_held),
          },
          attention: {
            due_soon: dueSoonRows.map(shape),
            overdue: overdueRows.map(shape),
            licenses: licenseRows.map(shapeLicense),
          },
          upcoming: upcomingRows.map(shape),
          recent: recentRows.map(shape),
          top_cars: (await this.utilization(companyId)).slice(0, 5),
          recent_activity: activityRows,
        }
      },

      async revenue(companyId, { from, to } = {}) {
        const start = from ? startOfDay(new Date(from)) : startOfDay(addDays(new Date(), -29))
        const end = to ? startOfDay(new Date(to)) : startOfDay(new Date())
        const series = await rows(
          `WITH span AS (
             SELECT generate_series($2::date, $3::date, interval '1 day')::date AS day
           ),
           collected AS (
             SELECT date(received_at) AS day, sum(amount) AS amount
             FROM payments WHERE company_id = $1 AND received_at >= $2::timestamptz
               AND received_at < $3::timestamptz + interval '1 day'
             GROUP BY 1
           ),
           billed AS (
             SELECT date(pickup_at) AS day,
                    sum(total_amount + COALESCE((SELECT SUM((c->>'amount')::numeric)
                      FROM jsonb_array_elements(additional_charges) AS c), 0)) AS amount,
                    count(*) AS rentals
             FROM rentals WHERE company_id = $1 AND status <> 'cancelled'
               AND pickup_at >= $2::timestamptz AND pickup_at < $3::timestamptz + interval '1 day'
             GROUP BY 1
           )
           SELECT to_char(span.day, 'YYYY-MM-DD') AS date,
                  COALESCE(collected.amount, 0)::float AS collected,
                  COALESCE(billed.amount, 0)::float AS billed,
                  COALESCE(billed.rentals, 0)::int AS rentals
           FROM span
           LEFT JOIN collected ON collected.day = span.day
           LEFT JOIN billed    ON billed.day    = span.day
           ORDER BY span.day`,
          [companyId, start.toISOString(), end.toISOString()],
        )

        const totalsRow = await one(
          `SELECT
             (SELECT count(*)::int FROM rentals WHERE company_id = $1 AND status <> 'cancelled'
               AND pickup_at >= $2::timestamptz AND pickup_at < $3::timestamptz + interval '1 day') AS rentals,
             (SELECT coalesce(avg(total_amount), 0)::float FROM rentals
               WHERE company_id = $1 AND status <> 'cancelled'
                 AND pickup_at >= $2::timestamptz AND pickup_at < $3::timestamptz + interval '1 day') AS avg_value,
             (SELECT coalesce(sum(balance), 0)::float FROM rentals_with_balance
               WHERE company_id = $1 AND status <> 'cancelled'
                 AND pickup_at >= $2::timestamptz AND pickup_at < $3::timestamptz + interval '1 day') AS outstanding`,
          [companyId, start.toISOString(), end.toISOString()],
        )

        const statusRows = await rows(
          `SELECT status,
                  (status::text IN ('active','booked','overdue') AND actual_return_at IS NULL
                    AND expected_return_at < now()) AS derived_overdue,
                  count(*)::int AS count
           FROM rentals
           WHERE company_id = $1 AND status <> 'cancelled'
             AND pickup_at >= $2::timestamptz AND pickup_at < $3::timestamptz + interval '1 day'
           GROUP BY 1, 2`,
          [companyId, start.toISOString(), end.toISOString()],
        )

        const methodRows = await rows(
          `SELECT method, sum(amount)::float AS amount FROM payments
           WHERE company_id = $1 AND received_at >= $2::timestamptz
             AND received_at < $3::timestamptz + interval '1 day'
           GROUP BY method ORDER BY amount DESC`,
          [companyId, start.toISOString(), end.toISOString()],
        )

        return {
          from: start.toISOString(),
          to: end.toISOString(),
          series,
          totals: {
            collected: series.reduce((sum, bucket) => sum + num(bucket.collected), 0),
            billed: series.reduce((sum, bucket) => sum + num(bucket.billed), 0),
            rentals: num(totalsRow.rentals),
            average_rental_value: num(totalsRow.avg_value),
            outstanding: num(totalsRow.outstanding),
          },
          by_status: ['active', 'booked', 'completed', 'overdue', 'cancelled'].map((status) => ({
            status,
            count: statusRows
              .filter((row) => (row.derived_overdue ? 'overdue' : row.status) === status)
              .reduce((sum, row) => sum + num(row.count), 0),
          })),
          by_method: methodRows.map((row) => ({ method: row.method, amount: num(row.amount) })),
        }
      },

      async utilization(companyId, { from, to } = {}) {
        const start = from ? startOfDay(new Date(from)) : startOfDay(addDays(new Date(), -89))
        const end = to ? startOfDay(new Date(to)) : startOfDay(new Date())
        const windowDays = Math.max(1, Math.round((end - start) / 86_400_000) + 1)

        const list = await rows(
          `SELECT c.id, c.registration, (c.make || ' ' || c.model) AS car_label, c.category, c.status,
                  c.daily_rate::float AS daily_rate,
                  count(r.id)::int AS rentals,
                  COALESCE(sum(LEAST(GREATEST(
                    EXTRACT(EPOCH FROM (coalesce(r.actual_return_at, r.expected_return_at) - r.pickup_at))::numeric / 86400,
                    1), $3)) FILTER (WHERE r.id IS NOT NULL), 0)::float AS days_rented,
                  COALESCE(sum(r.total_amount
                    + COALESCE((SELECT SUM((x->>'amount')::numeric)
                                FROM jsonb_array_elements(r.additional_charges) AS x), 0)), 0)::float AS revenue
           FROM cars c
           LEFT JOIN rentals r ON r.car_id = c.id AND r.status <> 'cancelled'
             AND r.pickup_at <= $2::timestamptz + interval '1 day'
           WHERE c.company_id = $1
           GROUP BY c.id
           ORDER BY revenue DESC`,
          [companyId, end.toISOString(), windowDays],
        )

        const outstanding = await rows(
          `SELECT car_id, coalesce(sum(balance), 0)::float AS outstanding
           FROM rentals_with_balance
           WHERE company_id = $1 AND status <> 'cancelled'
             AND pickup_at >= $2::timestamptz AND pickup_at <= $3::timestamptz + interval '1 day'
           GROUP BY car_id`,
          [companyId, start.toISOString(), end.toISOString()],
        )
        const outstandingByCar = new Map(outstanding.map((row) => [row.car_id, num(row.outstanding)]))

        return list.map((row) => {
          const daysRented = Math.round(num(row.days_rented))
          return {
            id: row.id,
            registration: row.registration,
            label: row.car_label,
            category: row.category,
            status: row.status,
            daily_rate: num(row.daily_rate),
            rentals: num(row.rentals),
            days_rented: daysRented,
            utilization: Math.min(100, Math.round((daysRented / windowDays) * 100)),
            revenue: num(row.revenue),
            outstanding: outstandingByCar.get(row.id) ?? 0,
          }
        })
      },

      /**
       * Revenue earned per vehicle in a period, split between the company and
       * the owner of a sub-leased vehicle.
       *
       * `carId`, `owner` and `ownership` narrow which vehicles are reported on
       * — "show me Ronald's fleet" is `owner: 'Ronald Munyebvu'` — but they can
       * never widen the read past `companyId`, which the manifest forces first.
       */
      async fleetPerformance(companyId, { from, to, carId, owner, ownership } = {}) {
        const start = from ? startOfDay(toDate(from)) : startOfDay(addDays(new Date(), -29))
        const end = to ? startOfDay(toDate(to)) : startOfDay(new Date())
        const windowDays = Math.max(1, Math.round((end - start) / 86_400_000) + 1)

        const params = [companyId, start.toISOString(), end.toISOString(), windowDays]
        // Only predicates on `cars` belong in the WHERE clause: the period
        // lives in the JOIN, so a vehicle with no rentals in the window still
        // reports with zeros instead of being filtered out by an outer join.
        const clauses = ['c.company_id = $1']
        if (carId) {
          params.push(carId)
          clauses.push(`c.id = $${params.length}`)
        }
        if (ownership === 'owned' || ownership === 'sub_lease') {
          params.push(ownership)
          clauses.push(`c.ownership = $${params.length}`)
        }
        if (owner) {
          params.push(String(owner).trim().toLowerCase())
          clauses.push(
            `lower(btrim(c.owner_first_name || ' ' || c.owner_last_name)) = $${params.length}`,
          )
        }

        const list = await rows(
          `SELECT c.id, c.registration, (c.make || ' ' || c.model) AS car_label, c.category, c.status,
                  c.daily_rate::float AS daily_rate,
                  COALESCE(c.ownership, 'owned') AS ownership,
                  c.owner_first_name, c.owner_last_name,
                  COALESCE(c.company_share_percent, 100)::float AS company_share_percent,
                  count(r.id)::int AS rentals,
                  COALESCE(sum(GREATEST(1, LEAST(
                    EXTRACT(EPOCH FROM (
                      least(coalesce(r.actual_return_at, r.expected_return_at), $3::timestamptz + interval '1 day')
                      - greatest(r.pickup_at, $2::timestamptz)
                    ))::numeric / 86400,
                    $4))) FILTER (WHERE r.id IS NOT NULL), 0)::float AS days_rented,
                  COALESCE(sum(r.total_amount
                    + COALESCE((SELECT SUM((x->>'amount')::numeric)
                                FROM jsonb_array_elements(r.additional_charges) AS x), 0)), 0)::float AS revenue
             FROM cars c
             LEFT JOIN rentals r ON r.car_id = c.id AND r.status <> 'cancelled'
               AND r.pickup_at >= $2::timestamptz
               AND r.pickup_at < $3::timestamptz + interval '1 day'
            WHERE ${clauses.join(' AND ')}
            GROUP BY c.id
            ORDER BY revenue DESC`,
          params,
        )

        const outstanding = await rows(
          `SELECT car_id, coalesce(sum(balance), 0)::float AS outstanding
             FROM rentals_with_balance
            WHERE company_id = $1 AND status <> 'cancelled'
              AND pickup_at >= $2::timestamptz AND pickup_at < $3::timestamptz + interval '1 day'
            GROUP BY car_id`,
          [companyId, start.toISOString(), end.toISOString()],
        )
        const outstandingByCar = new Map(outstanding.map((row) => [row.car_id, num(row.outstanding)]))

        return list.map((row) => {
          const daysRented = Math.round(num(row.days_rented))
          const split = splitRevenue(num(row.revenue), row)
          return {
            id: row.id,
            registration: row.registration,
            label: row.car_label,
            category: row.category,
            status: row.status,
            daily_rate: num(row.daily_rate),
            ownership: row.ownership || 'owned',
            owner: ownerFullName(row),
            company_share_percent: split.company_percent,
            owner_share_percent: split.owner_percent,
            rentals: num(row.rentals),
            days_rented: daysRented,
            utilization: Math.min(100, Math.round((daysRented / windowDays) * 100)),
            revenue: num(row.revenue),
            company_revenue: split.company_amount,
            owner_revenue: split.owner_amount,
            outstanding: outstandingByCar.get(row.id) ?? 0,
          }
        })
      },

      async memberActivity(companyId, { from, to } = {}) {
        const start = from ? startOfDay(new Date(from)) : startOfDay(addDays(new Date(), -29))
        const end = to ? startOfDay(new Date(to)) : startOfDay(new Date())
        const list = await rows(
          `SELECT u.id, u.full_name, u.email, u.role, u.status,
             (SELECT count(*)::int FROM rentals r
               WHERE r.created_by = u.id AND r.company_id = $1
                 AND r.pickup_at >= $2::timestamptz AND r.pickup_at < $3::timestamptz + interval '1 day') AS rentals_captured,
             (SELECT count(*)::int FROM rentals r
               WHERE r.created_by = u.id AND r.company_id = $1 AND r.status = 'active'
                 AND r.pickup_at >= $2::timestamptz AND r.pickup_at < $3::timestamptz + interval '1 day') AS active,
             (SELECT count(*)::int FROM rentals r
               WHERE r.created_by = u.id AND r.company_id = $1 AND r.status = 'completed'
                 AND r.pickup_at >= $2::timestamptz AND r.pickup_at < $3::timestamptz + interval '1 day') AS completed,
             (SELECT coalesce(sum(r.total_amount
                 + COALESCE((SELECT SUM((x->>'amount')::numeric)
                             FROM jsonb_array_elements(r.additional_charges) AS x), 0)), 0)::float
              FROM rentals r
              WHERE r.created_by = u.id AND r.company_id = $1
                AND r.pickup_at >= $2::timestamptz AND r.pickup_at < $3::timestamptz + interval '1 day') AS billed,
             (SELECT coalesce(sum(p.amount), 0)::float FROM payments p
               WHERE p.received_by = u.id AND p.company_id = $1
                 AND p.received_at >= $2::timestamptz AND p.received_at < $3::timestamptz + interval '1 day') AS collected,
             (SELECT count(*)::int FROM activity_log a WHERE a.user_id = u.id) AS actions
           FROM users u
           WHERE u.company_id = $1
           ORDER BY rentals_captured DESC`,
          [companyId, start.toISOString(), end.toISOString()],
        )
        return list.map((row) => ({
          ...row,
          rentals_captured: num(row.rentals_captured),
          active: num(row.active),
          completed: num(row.completed),
          billed: num(row.billed),
          collected: num(row.collected),
          actions: num(row.actions),
        }))
      },
    },
  }
}