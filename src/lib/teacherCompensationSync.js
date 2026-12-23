// Nova is the only authority for teacher payouts.
// Aggregate Nova's existing computed rows before sending the snapshot:
// no student names or personal payment details are sent to the teacher app.
const moneyCents = value => Math.round((Number(value) || 0) * 100)

export function buildNovaTeacherPayoutSync(payouts = []) {
  return payouts.map(payout => {
    const grouped = new Map()
    for (const row of payout.rows || []) {
      const name = String(row.course_name || 'Corso')
      const level = String(row.course_level || '')
      const key = JSON.stringify([name, level])
      if (!grouped.has(key)) {
        grouped.set(key, { corso_nome: name, corso_livello: level, rawCompenso: 0,
          rawIncasso: 0, students: new Set(), countKnown: true, aliquota: null, method: null, mixed: false })
      }
      const target = grouped.get(key)
      target.rawCompenso += Number(row.teacher_quota || 0)
      target.rawIncasso += Math.max(0, Number(row.student_quota || 0))
      if (['fisso', 'orario'].includes(row.source)) target.countKnown = false
      else if (row.student_name) target.students.add(row.student_name)
      const rate = Number.isFinite(Number(row.percentuale_insegnante))
        && row.percentuale_insegnante !== null && row.percentuale_insegnante !== undefined
        ? Number(row.percentuale_insegnante) : null
      const method = String(row.method || row.source || 'percentuale')
      if (target.method !== null && (target.method !== method || target.aliquota !== rate)) {
        target.mixed = true
      }
      target.method = method
      target.aliquota = rate
    }
    const items = [...grouped.values()]
    const totalCents = moneyCents(payout.total)
    // Allocate integer cents without changing Nova's total. Independent rounding
    // can otherwise make the sum of several courses differ by a cent or two.
    const parts = items.map((row, i) => {
      const exact = Math.max(0, row.rawCompenso) * 100
      const floor = Math.floor(exact + 1e-8)
      return { row, i, cents: floor, remainder: exact - floor }
    })
    let centsLeft = totalCents - parts.reduce((sum, p) => sum + p.cents, 0)
    if (centsLeft < 0 || centsLeft > parts.length) {
      throw new Error('I dettagli Nova non corrispondono al totale.')
    }
    for (const p of [...parts].sort((a, b) => b.remainder - a.remainder).slice(0, centsLeft)) {
      p.cents++
    }
    const breakdown = parts.map(({ row, cents }) => ({
      corso_nome: row.corso_nome,
      corso_livello: row.corso_livello,
      compenso: cents / 100,
      incasso_attribuito: moneyCents(row.rawIncasso) / 100,
      aliquota: row.mixed ? null : row.aliquota,
      metodo_compenso: row.mixed ? 'misto' : row.method,
      corsisti_paganti: row.countKnown ? row.students.size : null,
    }))
    if (breakdown.some(row => row.compenso < 0)) {
      throw new Error('Errore arrotondamento compensi Nova.')
    }
    return {
      teacher_id: payout.teacher_id,
      total: totalCents / 100,
      breakdown,
    }
  })
}

export async function loadTeacherMonth({ supabase, month, sync = false }) {
  const { data, error } = await supabase.auth.getSession()
  if (error || !data?.session?.access_token) throw new Error('Sessione Nova non disponibile.')
  const response = await fetch('/api/orchidea-teacher-compensations', {
    method: 'POST', cache: 'no-store',
    headers: { Authorization: 'Bearer ' + data.session.access_token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ month, action: sync ? 'sync' : 'read' }),
  })
  const body = await response.json().catch(() => null)
  if (!response.ok || !body?.ok || body.month !== month || !Array.isArray(body.payouts)) {
    throw new Error(body?.error || 'Riepilogo non disponibile.')
  }
  return body
}

export async function allocatePaidTeacherCourses({ supabase, month, paymentId, courseIds }) {
  const { data, error } = await supabase.auth.getSession()
  if (error || !data?.session?.access_token) throw new Error('Sessione Nova non disponibile.')
  const response = await fetch('/api/orchidea-teacher-compensations', {
    method: 'POST', cache: 'no-store',
    headers: { Authorization: 'Bearer ' + data.session.access_token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ month, action: 'allocate', paymentId, courseIds }),
  })
  const body = await response.json().catch(() => null)
  if (!response.ok || !body?.ok || body.month !== month) throw new Error(body?.error || 'Attribuzione non riuscita.')
  return body
}


export async function managePaidTeacherQuote({ supabase, month, paymentId, action }) {
  if (!['exclude', 'restore'].includes(action)) throw new Error('Azione non valida.')
  const { data, error } = await supabase.auth.getSession()
  if (error || !data?.session?.access_token) throw new Error('Sessione Nova non disponibile.')
  const response = await fetch('/api/orchidea-teacher-compensations', {
    method: 'POST', cache: 'no-store',
    headers: { Authorization: 'Bearer ' + data.session.access_token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ month, action, paymentId }),
  })
  const body = await response.json().catch(() => null)
  if (!response.ok || !body?.ok || body.month !== month || !Array.isArray(body.payouts)) {
    throw new Error(body?.error || 'Modifica della quota non riuscita.')
  }
  return body
}
